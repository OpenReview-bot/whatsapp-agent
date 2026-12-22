import { Database } from 'bun:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountRegistry } from '../src/accounts/account-registry';
import { decideAccountScope } from '../src/accounts/request-scope';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { ownerSessionCookieName } from '../src/server/dashboard-auth';
import { readRuntimeAttachConfig } from '../src/server/runtime-attach';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #219 (AC-24): cross-account reads, writes, exports and events are denied with a typed error. */

const roots: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function twoAccounts() {
  const root = mkdtempSync(join(tmpdir(), 'wa-acct-219-'));
  roots.push(root);
  const registry = new AccountRegistry(new Database(':memory:'));
  const make = (name: string) => {
    const result = registry.create({ label: name, alias: name, transport: 'baileys', brandId: 'default', dataDir: join(root, name), sessionDir: join(root, name, 'session') }, 'owner', 1);
    if (!result.ok) throw new Error(result.refusal);
    return result.value;
  };
  return { registry, sales: make('sales'), support: make('support') };
}

function api(account?: { accountRegistry: AccountRegistry; accountId: string }) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  let disconnects = 0;
  const root = mkdtempSync(join(tmpdir(), 'wa-acct-219-session-'));
  roots.push(root);
  const whatsappClient = new WhatsAppSocketClient({ sessionDir: root });
  whatsappClient.disconnect = async () => { disconnects += 1; };
  whatsappClient.start = async () => {};
  const app = createApiServer({
    memoryStore,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore),
    sse: new SSEBroadcaster(),
    whatsappClient,
    ...account,
  });
  return { app, disconnects: () => disconnects };
}

function scoped(account: string, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set('X-WA-Account', account);
  return { ...init, headers };
}

describe('account scope on every API surface (#219 AC-24)', () => {
  it('denies a read, a write, an export and an event stream addressed to another account', async () => {
    const { registry, sales, support } = twoAccounts();
    const { app, disconnects } = api({ accountRegistry: registry, accountId: sales.id });
    for (const [path, init] of [
      ['/api/chats', {}],
      ['/api/diagnostics/export', {}],
      ['/api/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
    ] as const) {
      const response = await app.request(path, scoped(support.id, init));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ACCOUNT_SCOPE_MISMATCH', servedAccountId: sales.id });
    }
    expect(disconnects()).toBe(0);
    const events = await app.request(`/api/events?waAccount=${support.id}`);
    expect(events.status).toBe(403);
    const byAlias = await app.request('/api/chats', scoped('support'));
    expect(byAlias.status).toBe(403);
  });

  it('lets a request through when it names this process\'s own account, by id or alias', async () => {
    const { registry, sales } = twoAccounts();
    const { app } = api({ accountRegistry: registry, accountId: sales.id });
    expect((await app.request('/api/chats', scoped(sales.id))).status).toBe(200);
    const byAlias = await app.request('/api/chats', scoped('SALES'));
    expect(byAlias.status).toBe(200);
    expect(byAlias.headers.get('X-WA-Account')).toBe(sales.id);
  });

  it('answers an unknown account with a selection prompt and an unbound runtime with unavailable', async () => {
    const { registry, sales } = twoAccounts();
    const bound = api({ accountRegistry: registry, accountId: sales.id });
    const unknown = await bound.app.request('/api/chats', scoped('ghost'));
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toEqual({ error: 'ACCOUNT_SELECTION_REQUIRED', reason: 'unknown_selector', servedAccountId: sales.id });
    const unbound = api();
    const response = await unbound.app.request('/api/chats', scoped(sales.id));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'ACCOUNT_SCOPE_UNAVAILABLE', servedAccountId: null });
    expect((await unbound.app.request('/api/chats')).status).toBe(200);
  });

  it('names the served account, and leaves the registry routes to manage every account', async () => {
    const { registry, sales, support } = twoAccounts();
    const { app } = api({ accountRegistry: registry, accountId: sales.id });
    expect(await (await app.request('/api/account/current')).json()).toEqual({ account: { id: sales.id, alias: 'sales', label: 'sales', transport: 'baileys' } });
    expect(await (await api().app.request('/api/account/current')).json()).toEqual({ account: null });
    expect(decideAccountScope(support.id, registry, sales.id)).toEqual({ ok: false, status: 403, error: 'ACCOUNT_SCOPE_MISMATCH' });
  });
});

describe('account-bound principals (#219)', () => {
  it('names the owner session cookie after the account so two account processes never share it', () => {
    expect(ownerSessionCookieName()).toBe('wa_owner_session');
    const a = ownerSessionCookieName('acct_11111111-1111-4111-8111-111111111111');
    const b = ownerSessionCookieName('acct_22222222-2222-4222-8222-222222222222');
    expect(a).toBe('wa_owner_session_1111111111114111');
    expect(a).not.toBe(b);
  });

  it('carries the account into the runtime attach configuration', () => {
    const base = { RUNTIME_ATTACH_TOKEN: randomBytes(32).toString('base64url'), RUNTIME_ATTACH_ID: randomUUID(), RUNTIME_ATTACH_PORT: '9876' };
    expect(readRuntimeAttachConfig(base)?.accountId).toBeUndefined();
    expect(readRuntimeAttachConfig({ ...base, WA_ACCOUNT_ID: 'acct_11111111-1111-4111-8111-111111111111' })?.accountId).toBe('acct_11111111-1111-4111-8111-111111111111');
  });
});
