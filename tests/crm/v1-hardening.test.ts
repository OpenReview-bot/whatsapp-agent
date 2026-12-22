import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { ApiKeyRateLimiter, V1_DEFAULT_REQUESTS_PER_MINUTE } from '../../src/crm/api-rate-limit';
import { scopeReplayedContactOutcome } from '../../src/crm/crm-routes';
import { API_SCOPES, type ScopedApiKeyRecord } from '../../src/crm/types';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #448 L2 (picks 1B + 2A + 3A): contacts:read is identity + tags, the
// dossier needs contacts:read:dossier, unwired manage scopes are gone, and
// every key is rate limited.

const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function app() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
  });
  return { server, store: memoryStore };
}

async function mintKey(server: ReturnType<typeof app>['server'], scopes: string[]): Promise<Response> {
  return server.request('/api/crm/api-keys', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'sync', scopes }),
  });
}

async function keyFor(server: ReturnType<typeof app>['server'], scopes: string[]): Promise<string> {
  const body: unknown = await (await mintKey(server, scopes)).json();
  const key = typeof body === 'object' && body !== null && 'plaintextKey' in body ? body.plaintextKey : undefined;
  if (typeof key !== 'string') throw new Error('Expected a minted key');
  return key;
}

const seedDossier = (store: MemoryStore) => store.saveDossier({
  chatId: '201001112223@s.whatsapp.net', name: 'Mona', phone: '+201001112223', stage: 'lead',
  facts: ['prefers evening calls'], commitments: ['quote by Sunday'], notes: 'VIP', preferredTone: 'formal', updatedAt: 1,
});

async function contacts(server: ReturnType<typeof app>['server'], key: string): Promise<Array<Record<string, unknown>>> {
  const res = await server.request('/api/v1/contacts', { headers: { authorization: `Bearer ${key}` } });
  expect(res.status).toBe(200);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || !('data' in body) || !Array.isArray(body.data)) throw new Error('Expected data');
  return body.data.map((row: unknown) => (typeof row === 'object' && row !== null ? Object.fromEntries(Object.entries(row)) : {}));
}

async function postContact(server: ReturnType<typeof app>['server'], key: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await server.request('/api/v1/contacts', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ phone: '+201001112223', name: 'Mona' }),
  });
  const body: unknown = await res.json();
  return { status: res.status, body: typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body)) : {} };
}

const keyRecord = (scopes: ScopedApiKeyRecord['scopes']): ScopedApiKeyRecord => ({ id: 'k', name: 'sync', keyPrefix: 'wa_', scopes, createdAt: 0 });

const privateFields = { facts: ['secret fact'], commitments: ['secret promise'], notes: 'private', preferredTone: 'formal', updatedAt: 1 } as const;

/** Field absence, not just value absence: an empty `facts: []` would still leak the field. */
function expectNoDossierFields(body: Record<string, unknown>): void {
  const data = body.data;
  if (typeof data !== 'object' || data === null) throw new Error('Expected a contact in data');
  for (const field of ['facts', 'commitments', 'notes', 'preferredTone']) expect(Object.hasOwn(data, field)).toBe(false);
  expect(JSON.stringify(body)).not.toMatch(/secret|private|formal/);
}

describe('#448 L2 dossier exposure is its own scope', () => {
  test('contacts:read returns identity and tags only', async () => {
    const { server, store } = app();
    seedDossier(store);
    const rows = await contacts(server, await keyFor(server, ['contacts:read']));
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {}).toSorted()).toEqual(['chatId', 'name', 'phone', 'stage', 'tags', 'updatedAt']);
  });

  test('contacts:read:dossier adds facts, commitments and notes', async () => {
    const { server, store } = app();
    seedDossier(store);
    const rows = await contacts(server, await keyFor(server, ['contacts:read', 'contacts:read:dossier']));
    expect(rows[0]?.facts).toEqual(['prefers evening calls']);
    expect(rows[0]?.notes).toBe('VIP');
  });

  test('a write-only key sees no dossier fields on a legacy-variant duplicate', async () => {
    const { server, store } = app();
    store.saveDossier({ chatId: '201001112223@c.us', name: 'Mona', phone: '+201001112223', stage: 'lead', ...privateFields, facts: [...privateFields.facts], commitments: [...privateFields.commitments] });
    const { status, body } = await postContact(server, await keyFor(server, ['contacts:write']));
    expect(status).toBe(200);
    expect(body.possibleDuplicate).toBe(true);
    expect(body.existingChatId).toBe('201001112223@c.us');
    expectNoDossierFields(body);
  });

  test('a write-only key sees no dossier fields on a phone-field duplicate', async () => {
    const { server, store } = app();
    store.saveDossier({ chatId: '99887766@lid', name: 'Mona', phone: '+201001112223', stage: 'lead', ...privateFields, facts: [...privateFields.facts], commitments: [...privateFields.commitments] });
    const { status, body } = await postContact(server, await keyFor(server, ['contacts:write']));
    expect(status).toBe(200);
    expect(body.possibleDuplicate).toBe(true);
    expect(body.ambiguous).toBe(true);
    expect(body.existingChatId).toBe('99887766@lid');
    expectNoDossierFields(body);
  });

  test('a replayed body stored before the scope split is narrowed for a key without the dossier scope', () => {
    const stored = JSON.stringify({ data: { chatId: 'c', name: 'Mona', stage: 'lead', updatedAt: 1, tags: [], facts: ['secret fact'], notes: 'private' }, possibleDuplicate: true });
    const replayed = { kind: 'replayed', status: 200, bodyText: stored } as const;
    const narrowed = scopeReplayedContactOutcome(keyRecord(['contacts:write']), replayed);
    expect(narrowed.kind === 'replayed' ? JSON.parse(narrowed.bodyText) : null).toEqual({ data: { chatId: 'c', name: 'Mona', stage: 'lead', updatedAt: 1, tags: [] }, possibleDuplicate: true });
    const full = scopeReplayedContactOutcome(keyRecord(['contacts:write', 'contacts:read:dossier']), replayed);
    expect(full).toBe(replayed);
  });
});

describe('#448 L2 scopes that grant nothing are not offered', () => {
  test('the manage scopes are refused at key creation', async () => {
    expect(API_SCOPES).not.toContain('webhooks:manage');
    const { server } = app();
    expect((await mintKey(server, ['webhooks:manage'])).status).toBe(400);
  });
});

describe('#448 L2 per-key rate limit', () => {
  test('the bucket refuses past the budget and refills with time', () => {
    let now = 0;
    const limiter = new ApiKeyRateLimiter(2, () => now);
    expect(limiter.take('k').ok).toBe(true);
    expect(limiter.take('k').ok).toBe(true);
    const refused = limiter.take('k');
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 30 });
    expect(limiter.take('other').ok).toBe(true);
    now += 30_000;
    expect(limiter.take('k').ok).toBe(true);
  });

  test('v1 answers 429 with Retry-After once a key spends its minute', async () => {
    const { server } = app();
    const key = await keyFor(server, ['contacts:read']);
    const headers = { authorization: `Bearer ${key}` };
    // Real time keeps refilling at 2/s while scrypt verifies each call, so
    // allow some headroom past the budget before the first refusal.
    let served = 0;
    let limited: Response | undefined;
    for (let i = 0; i < V1_DEFAULT_REQUESTS_PER_MINUTE * 2 && !limited; i++) {
      const res = await server.request('/api/v1/me', { headers });
      if (res.status === 429) limited = res;
      else served += 1;
    }
    expect(served).toBeGreaterThanOrEqual(V1_DEFAULT_REQUESTS_PER_MINUTE);
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });
});
