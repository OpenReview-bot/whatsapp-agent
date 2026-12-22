import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const SECRET = ['cw', 'hook', 'secret'].join('-');
const OWNER = ['owner', 'token', 'chatwoot', 'routes'].join('-');
const auth = { authorization: `Bearer ${OWNER}` };
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeApp() {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const sent: string[] = [];
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: async (_chatId, text) => { sent.push(text); return { messageId: 'wamid.route1' }; },
  });
  const store = memory.getChatwootStore();
  const bridge = new ChatwootBridge({
    store,
    apiToken: 'x',
    webhookSecret: SECRET,
    fetchImpl: async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/inboxes')) return new Response(JSON.stringify({ payload: [{ id: 2, name: 'WA' }] }), { status: 200 });
      return new Response('{}', { status: 200 });
    },
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'N',
    getDelivery: () => delivery,
    setChatMode: (chatId, mode) => memory.setChatMode(chatId, mode),
    expireHeldDrafts: (chatId) => memory.expireHeldDraftsForChat(chatId),
  });
  const moderator = new ModeratorAgent(
    llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('Unexpected Gemini call in Chatwoot routes test'); } }),
    memory,
  );
  const app = createApiServer({ memoryStore: memory, moderatorAgent: moderator, sse: new SSEBroadcaster(), chatwootBridge: bridge, dashboardToken: OWNER });
  return { app, store, sent, bridge };
}

async function jsonRecord(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected JSON object');
  return Object.fromEntries(Object.entries(value));
}

function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`expected object field ${key}`);
  return Object.fromEntries(Object.entries(value));
}

describe('chatwoot routes', () => {
  test('settings round-trip through the owner surface; secrets in settings are refused', async () => {
    const { app } = makeApp();
    const put = await app.request('/api/integrations/chatwoot/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ enabled: true, baseUrl: 'https://chatwoot.example.com/', accountId: 1, inboxId: 2 }),
    });
    expect(put.status).toBe(200);
    const putStatus = recordField(await jsonRecord(put), 'status');
    expect(putStatus.enabled).toBe(true);
    expect(recordField(putStatus, 'settings').baseUrl).toBe('https://chatwoot.example.com');
    expect(putStatus.tokenPresent).toBe(true);

    const secretAttempt = await app.request('/api/integrations/chatwoot/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2, apiToken: 'nope' }),
    });
    expect(secretAttempt.status).toBe(400);

    const badUrl = await app.request('/api/integrations/chatwoot/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ enabled: true, baseUrl: 'http://chatwoot.example.com', accountId: 1, inboxId: 2 }),
    });
    expect(badUrl.status).toBe(400);
  });

  test('connection test probes the configured inbox', async () => {
    const { app, store } = makeApp();
    store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 });
    const res = await app.request('/api/integrations/chatwoot/test', { method: 'POST', headers: auth });
    expect(res.status).toBe(200);
    const body = await jsonRecord(res);
    expect(body.ok).toBe(true);
  });

  test('webhook route delivers an agent reply end-to-end and rejects bad signatures', async () => {
    const { app, store, sent } = makeApp();
    store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 });
    store.upsertMapping('201001234567@s.whatsapp.net', { contactId: 7, conversationId: 100 });
    const body = JSON.stringify({
      event: 'message_created', id: 7001, content: 'Route reply', message_type: 'outgoing', private: false,
      sender: { id: 42, type: 'user' }, conversation: { id: 100, inbox_id: 2 }, account: { id: 1 },
    });
    const ts = Math.floor(Date.now() / 1000);
    const signature = `sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`;
    const ok = await app.request('/api/webhooks/chatwoot', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-chatwoot-signature': signature, 'x-chatwoot-timestamp': String(ts), 'x-chatwoot-delivery': 'route-1' },
      body,
    });
    expect(ok.status).toBe(200);
    expect(sent).toEqual(['Route reply']);

    const bad = await app.request('/api/webhooks/chatwoot', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-chatwoot-signature': 'sha256=deadbeef', 'x-chatwoot-timestamp': String(ts), 'x-chatwoot-delivery': 'route-2' },
      body,
    });
    expect(bad.status).toBe(401);
    expect(sent).toHaveLength(1);
  });

  test('deliveries ledger and redrive work over HTTP', async () => {
    const { app, store } = makeApp();
    store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 });
    store.enqueueOutbox({ idempotencyKey: 'k1', event: 'message.received', chatId: '201001234567@s.whatsapp.net', payload: { kind: 'message', direction: 'incoming', text: 'hi' } });
    const claimed = store.claimDue(Date.now());
    store.settleFailed(claimed?.id ?? '', claimed?.claimToken ?? '', { state: 'dead', error: 'Chatwoot HTTP 422' });

    const list = await app.request('/api/integrations/chatwoot/deliveries', { headers: auth });
    expect(list.status).toBe(200);
    const listBody = await jsonRecord(list);
    const deliveries = listBody.deliveries;
    if (!Array.isArray(deliveries)) throw new Error('expected deliveries array');
    const first: unknown = deliveries[0];
    if (first === null || typeof first !== 'object') throw new Error('expected delivery object');
    expect(Object.fromEntries(Object.entries(first)).state).toBe('dead');

    const redrive = await app.request(`/api/integrations/chatwoot/deliveries/${claimed?.id}/redrive`, { method: 'POST', headers: auth });
    expect(redrive.status).toBe(200);
    const redriveBody = await jsonRecord(redrive);
    expect(recordField(redriveBody, 'delivery').state).toBe('pending');
  });
});
