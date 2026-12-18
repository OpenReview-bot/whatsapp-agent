import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { isValidAction, isValidTrigger } from '../../src/crm/crm-routes';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #262: the validation that stands between an owner's automation and a rule that fires on the wrong
// thing, plus the small routes that had no test at all (overview, export, tag list, key list, the
// webhook test endpoint).

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function app() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster()
  });
  return { server, store: memoryStore };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${what} array`);
  return value;
}

describe('what counts as a valid automation trigger (#262)', () => {
  test('accepts each trigger the engine can evaluate', () => {
    expect(isValidTrigger({ type: 'keyword_contains', keywords: ['price'] })).toBe(true);
    expect(isValidTrigger({ type: 'keyword_exact', keywords: ['hi'] })).toBe(true);
    expect(isValidTrigger({ type: 'regex', pattern: '^price' })).toBe(true);
    expect(isValidTrigger({ type: 'new_contact' })).toBe(true);
    expect(isValidTrigger({ type: 'stage_changed' })).toBe(true);
    expect(isValidTrigger({ type: 'stage_changed', toStage: 'customer' })).toBe(true);
  });

  test('refuses a trigger it cannot evaluate', () => {
    expect(isValidTrigger(null)).toBe(false);
    expect(isValidTrigger('new_contact')).toBe(false);
    expect(isValidTrigger({})).toBe(false);
    expect(isValidTrigger({ type: 'keyword_contains' })).toBe(false);
    expect(isValidTrigger({ type: 'keyword_contains', keywords: ['  '] })).toBe(false);
    expect(isValidTrigger({ type: 'regex', pattern: '' })).toBe(false);
    expect(isValidTrigger({ type: 'regex', pattern: 'x'.repeat(129) })).toBe(false);
    expect(isValidTrigger({ type: 'stage_changed', toStage: 'nowhere' })).toBe(false);
    expect(isValidTrigger({ type: 'unknown_kind' })).toBe(false);
  });
});

describe('what counts as a valid automation action (#262)', () => {
  test('accepts each action the engine can run', () => {
    expect(isValidAction({ type: 'send_text', text: 'hello' })).toBe(true);
    expect(isValidAction({ type: 'send_quick_reply', quickReplyId: 'qr-1' })).toBe(true);
    expect(isValidAction({ type: 'add_tag', tagName: 'vip' })).toBe(true);
    expect(isValidAction({ type: 'set_stage', stage: 'customer' })).toBe(true);
    expect(isValidAction({ type: 'set_agent_mode', mode: 'human' })).toBe(true);
    expect(isValidAction({ type: 'fire_webhook', event: 'contact.tagged' })).toBe(true);
  });

  test('refuses an action the engine cannot run', () => {
    expect(isValidAction(null)).toBe(false);
    expect(isValidAction({})).toBe(false);
    expect(isValidAction({ type: 'send_text', text: '   ' })).toBe(false);
    expect(isValidAction({ type: 'send_quick_reply' })).toBe(false);
    expect(isValidAction({ type: 'add_tag', tagName: '' })).toBe(false);
    expect(isValidAction({ type: 'set_stage', stage: 'nowhere' })).toBe(false);
    expect(isValidAction({ type: 'set_agent_mode', mode: 'robot' })).toBe(false);
    expect(isValidAction({ type: 'fire_webhook', event: ' ' })).toBe(false);
    expect(isValidAction({ type: 'not_an_action' })).toBe(false);
  });
});

describe('the small CRM routes (#262)', () => {
  test('overview counts what the store holds', async () => {
    const { server, store } = app();
    store.saveDossier({ chatId: '201000000010@s.whatsapp.net', name: 'Sara', stage: 'customer', facts: [], commitments: [], updatedAt: Date.now() });
    const res = await server.request('/api/crm/overview');
    expect(res.status).toBe(200);
    const overview = await json(res);
    expect(overview.overview).toBeDefined();
    expect(JSON.stringify(overview.overview)).toContain('customer');
  });

  test('export answers a CSV attachment that the parser can read back', async () => {
    const { server, store } = app();
    store.saveDossier({ chatId: '201000000011@s.whatsapp.net', name: 'Omar', phone: '+201000000011', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
    const res = await server.request('/api/crm/contacts/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain('whatsapp-contacts.csv');
    const csv = await res.text();
    expect(csv).toContain('Omar');
  });

  test('an import with no csv text is refused', async () => {
    const { server } = app();
    const res = await server.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ csv: '   ' })
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: 'csv text is required' });
  });

  test('lists the tags that exist', async () => {
    const { server } = app();
    await server.request('/api/crm/tags', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'cairo' })
    });
    const listed = await json(await server.request('/api/crm/tags'));
    expect(asArray(listed.tags, 'tags').length).toBe(1);
  });

  test('lists and revokes API keys', async () => {
    const { server } = app();
    const created = await server.request('/api/crm/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'sync', scopes: ['contacts:read'] })
    });
    expect(created.status).toBe(201);
    const key = (await json(created)).apiKey;
    if (typeof key !== 'object' || key === null) throw new Error('Expected a key record');
    const keyId = String(Object.fromEntries(Object.entries(key)).id);

    const listed = await json(await server.request('/api/crm/api-keys'));
    expect(asArray(listed.apiKeys, 'apiKeys').length).toBe(1);
    expect((await server.request('/api/crm/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bad', scopes: ['not:a:scope'] })
    })).status).toBe(400);

    expect((await server.request(`/api/crm/api-keys/${keyId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await server.request(`/api/crm/api-keys/${keyId}`, { method: 'DELETE' })).status).toBe(404);
  });

  test('the webhook test endpoint records a delivery for an endpoint that exists', async () => {
    const { server } = app();
    const created = await server.request('/api/crm/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:9/hook', events: ['contact.tagged'] })
    });
    expect(created.status).toBe(201);
    const endpoint = (await json(created)).webhook;
    if (typeof endpoint !== 'object' || endpoint === null) throw new Error('Expected an endpoint');
    const endpointId = String(Object.fromEntries(Object.entries(endpoint)).id);

    const tested = await server.request(`/api/crm/webhooks/${endpointId}/test`, { method: 'POST' });
    expect(tested.status).toBe(200);
    const delivery = (await json(tested)).delivery;
    if (typeof delivery !== 'object' || delivery === null) throw new Error('Expected a delivery record');
    expect(Object.fromEntries(Object.entries(delivery)).event).toBe('webhook.test');
  });
});
