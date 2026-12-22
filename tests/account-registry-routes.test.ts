import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { AccountRegistry } from '../src/accounts/account-registry';
import { AccountBindingError, openAccountRegistry, resolveAccountBinding } from '../src/accounts/account-binding';
import { registerAccountRoutes } from '../src/accounts/routes';
import { accountTools } from '../src/mcp/tools/accounts';
import type { McpToolContext } from '../src/mcp/tool-registry';

/** #217: owner routes, the startup binding and MCP read parity for the account registry. */

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const tempRoot = () => { const root = mkdtempSync(join(tmpdir(), 'wa-acct-routes-')); roots.push(root); return root; };
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
async function read(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('expected a JSON object');
  return value;
}
const rows = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter(isRecord) : []);
const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const toolContext = (value: Partial<McpToolContext>): McpToolContext => Object.assign(Object.create(null), value);

function app(owner = true, registry: AccountRegistry | null = new AccountRegistry(new Database(':memory:')), currentAccountId?: string) {
  const hono = new Hono();
  registerAccountRoutes(hono, { registry: () => registry ?? undefined, currentAccountId, now: () => 9_000 }, () => owner);
  return { hono, registry };
}

async function createVia(hono: Hono, root: string, name: string): Promise<string> {
  const response = await hono.request('/api/accounts', json({ label: name, transport: 'baileys', brandId: 'default', numberAttribute: '201000000001@s.whatsapp.net', dataDir: join(root, name), sessionDir: join(root, name, 'session') }));
  expect(response.status).toBe(201);
  const id = field((await read(response)).account, 'id');
  if (typeof id !== 'string') throw new Error('missing id');
  return id;
}

describe('account registry routes (#217)', () => {
  it('refuses anyone but the owner, and answers 503 while no registry is configured', async () => {
    expect((await app(false).hono.request('/api/accounts')).status).toBe(401);
    const off = await app(true, null).hono.request('/api/accounts');
    expect(off.status).toBe(503);
    expect(await off.json()).toEqual({ error: 'ACCOUNT_REGISTRY_DISABLED' });
  });

  it('creates, lists, suspends, resumes and reads the audit of an account', async () => {
    const root = tempRoot();
    const { hono } = app();
    const id = await createVia(hono, root, 'sales');
    const list = await read(await hono.request('/api/accounts'));
    expect(rows(list.items).map(item => item.id)).toEqual([id]);
    expect(list.currentAccountId).toBeNull();
    expect((await hono.request(`/api/accounts/${id}/suspend`, json({}))).status).toBe(400);
    expect((await hono.request(`/api/accounts/${id}/suspend`, json({ reason: 'Paused by owner' }))).status).toBe(200);
    expect((await hono.request(`/api/accounts/${id}/resume`, { method: 'POST' })).status).toBe(200);
    const detail = await read(await hono.request(`/api/accounts/${id}`));
    expect(rows(detail.audit).map(entry => entry.action)).toEqual(['created', 'default_set', 'suspended', 'resumed']);
  });

  it('names a refusal: a directory already in use, a wrong state, an unknown or malformed id', async () => {
    const root = tempRoot();
    const { hono } = app();
    const id = await createVia(hono, root, 'sales');
    const again = await hono.request('/api/accounts', json({ label: 'copy', transport: 'baileys', brandId: 'default', dataDir: join(root, 'sales'), sessionDir: join(root, 'other') }));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'DIRECTORY_IN_USE' });
    expect(await (await hono.request(`/api/accounts/${id}/delete`, { method: 'POST' })).json()).toEqual({ error: 'NOT_SUSPENDED' });
    expect((await hono.request('/api/accounts/acct_00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await hono.request('/api/accounts/..%2Fsecrets')).status).toBe(400);
    expect((await hono.request('/api/accounts', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await hono.request('/api/accounts?includeDeleted=yes')).status).toBe(400);
  });

  it('records a deletion only after the operator purged that account\'s own directories', async () => {
    const root = tempRoot();
    const { hono } = app();
    const id = await createVia(hono, root, 'sales');
    mkdirSync(join(root, 'sales', 'session'), { recursive: true });
    await hono.request(`/api/accounts/${id}/suspend`, json({ reason: 'closing' }));
    expect((await hono.request(`/api/accounts/${id}/delete`, { method: 'POST' })).status).toBe(200);
    const early = await hono.request(`/api/accounts/${id}/confirm-delete`, { method: 'POST' });
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'DIRECTORIES_PRESENT' });
    rmSync(join(root, 'sales'), { recursive: true });
    const done = await read(await hono.request(`/api/accounts/${id}/confirm-delete`, { method: 'POST' }));
    expect(field(done.account, 'status')).toBe('deleted');
  });

  it('a bound process cannot suspend or delete its own account', async () => {
    const root = tempRoot();
    const registry = new AccountRegistry(new Database(':memory:'));
    const seed = app(true, registry);
    const id = await createVia(seed.hono, root, 'sales');
    const { hono } = app(true, registry, id);
    expect(await (await hono.request(`/api/accounts/${id}/suspend`, json({ reason: 'x' }))).json()).toEqual({ error: 'CURRENT_ACCOUNT' });
    expect(await (await hono.request(`/api/accounts/${id}/delete`, { method: 'POST' })).json()).toEqual({ error: 'CURRENT_ACCOUNT' });
    expect((await read(await hono.request('/api/accounts'))).currentAccountId).toBe(id);
  });
});

function refusal(run: () => unknown): string | undefined {
  try { run(); } catch (error) { return error instanceof AccountBindingError ? error.refusal : 'other'; }
  return undefined;
}

describe('account binding at startup (#217)', () => {
  it('changes nothing without a registry, and refuses an account id without one', () => {
    const root = tempRoot();
    expect(resolveAccountBinding({ dataDir: join(root, 'data'), sessionDir: join(root, 'data', 'session'), transport: 'baileys' })).toEqual({});
    expect(refusal(() => resolveAccountBinding({ accountId: 'acct_x', dataDir: root, sessionDir: join(root, 's'), transport: 'baileys' }))).toBe('account_without_registry');
  });

  it('binds an active account that owns exactly these directories, and refuses everything else', () => {
    const root = tempRoot();
    const registryDir = join(root, 'registry');
    const registry = openAccountRegistry(registryDir);
    const created = registry.create({ label: 'Sales', transport: 'baileys', brandId: 'default', dataDir: join(root, 'sales'), sessionDir: join(root, 'sales', 'session') }, 'owner', 1);
    if (!created.ok) throw new Error(created.refusal);
    const id = created.value.id;
    const bind = (overrides: Partial<Parameters<typeof resolveAccountBinding>[0]> = {}) => resolveAccountBinding({
      registryDir, accountId: id, dataDir: join(root, 'sales'), sessionDir: join(root, 'sales', 'session'), transport: 'baileys', open: () => registry, ...overrides,
    });
    expect(bind().account?.id).toBe(id);
    expect(refusal(() => bind({ dataDir: join(root, 'support') }))).toBe('data_dir_mismatch');
    expect(refusal(() => bind({ sessionDir: join(root, 'sales', 'other') }))).toBe('session_dir_mismatch');
    expect(refusal(() => bind({ transport: 'meta-cloud' }))).toBe('transport_mismatch');
    expect(refusal(() => bind({ accountId: 'not-an-id' }))).toBe('invalid_account_id');
    expect(refusal(() => bind({ accountId: 'acct_00000000-0000-4000-8000-000000000000' }))).toBe('unknown_account');
    registry.suspend(id, 'owner', 'paused', 2);
    expect(refusal(() => bind())).toBe('suspended');
  });

  it('opens the registry in its own owner-only directory', () => {
    const root = tempRoot();
    const registry = openAccountRegistry(join(root, 'registry'));
    expect(registry.list()).toEqual([]);
    expect(Bun.file(join(root, 'registry', 'accounts.sqlite')).size).toBeGreaterThan(0);
  });
});

describe('whatsapp_list_accounts (#217)', () => {
  const tool = accountTools.find(entry => entry.name === 'whatsapp_list_accounts');

  it('reports enabled false without a registry and lists accounts with the bound id when there is one', async () => {
    if (!tool) throw new Error('tool missing');
    expect(tool.readOnly).toBe(true);
    expect(await tool.handler({}, toolContext({}))).toEqual({ enabled: false, items: [], currentAccountId: null });
    const root = tempRoot();
    const registry = new AccountRegistry(new Database(':memory:'));
    const created = registry.create({ label: 'Sales', transport: 'meta-cloud', brandId: 'acme', numberAttribute: '109876543210', dataDir: join(root, 'a'), sessionDir: join(root, 'a', 's') }, 'owner', 1);
    if (!created.ok) throw new Error(created.refusal);
    const result: unknown = await tool.handler({}, toolContext({ accountRegistry: registry, accountId: created.value.id }));
    expect(field(result, 'enabled')).toBe(true);
    expect(rows(field(result, 'items')).map(item => item.id)).toEqual([created.value.id]);
    expect(field(result, 'currentAccountId')).toBe(created.value.id);
  });
});
