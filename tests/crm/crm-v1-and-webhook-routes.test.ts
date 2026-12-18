import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #262: the public v1 API and the CRM webhook routes were untested. These assert the contract a
// caller depends on: which scope each route needs, what it refuses, and what it returns.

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

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Expected ${what} object`);
  return Object.fromEntries(Object.entries(value));
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${what} array`);
  return value;
}

async function mintKey(server: ReturnType<typeof app>['server'], scopes: string[]): Promise<string> {
  const res = await server.request('/api/crm/api-keys', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'sync', scopes })
  });
  const body = await json(res);
  const key = body.plaintextKey;
  if (typeof key !== 'string' || !key) throw new Error('Expected a minted key');
  return key;
}

describe('the v1 API asks for a key and the right scope (#262)', () => {
  test('refuses a missing or malformed key, and answers with the key record', async () => {
    const { server } = app();
    expect((await server.request('/api/v1/me')).status).toBe(401);
    expect((await server.request('/api/v1/me', { headers: { authorization: 'Bearer not-a-key' } })).status).toBe(401);

    const key = await mintKey(server, ['contacts:read']);
    const me = await server.request('/api/v1/me', { headers: { authorization: `Bearer ${key}` } });
    expect(me.status).toBe(200);
    const meBody = await json(me);
    expect(asObject(asObject(meBody.data, 'me').key, 'key').scopes).toEqual(['contacts:read']);
  });

  test('refuses a key without the scope the route needs', async () => {
    const { server } = app();
    const readOnly = await mintKey(server, ['contacts:read']);
    const denied = await server.request('/api/v1/contacts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${readOnly}` },
      body: JSON.stringify({ phone: '+201001112223' })
    });
    expect(denied.status).toBe(403);
    const body = await json(denied);
    expect(asObject(body.error, 'error').code).toBe('forbidden');
  });
});

describe('reading conversations over v1 (#262)', () => {
  test('lists chats and reads messages with the limit clamped to what the route allows', async () => {
    const { server, store } = app();
    const chatId = '201001112223@s.whatsapp.net';
    store.saveChat({ id: chatId, name: 'Sara', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    for (let i = 0; i < 5; i += 1) {
      store.addMessage({ id: `m${i}`, chatId, sender: chatId, text: `hello ${i}`, timestamp: 1000 + i, isFromMe: false, type: 'text' });
    }
    const key = await mintKey(server, ['conversations:read', 'messages:read']);
    const auth = { authorization: `Bearer ${key}` };

    const conversations = await server.request('/api/v1/conversations', { headers: auth });
    expect(conversations.status).toBe(200);
    expect(asArray((await json(conversations)).data, 'conversations').length).toBe(1);

    const limited = await server.request(`/api/v1/conversations/${encodeURIComponent(chatId)}/messages?limit=2`, { headers: auth });
    expect(limited.status).toBe(200);
    expect(asArray((await json(limited)).data, 'messages').length).toBe(2);

    const clamped = await server.request(`/api/v1/conversations/${encodeURIComponent(chatId)}/messages?limit=100000`, { headers: auth });
    expect(asArray((await json(clamped)).data, 'messages').length).toBe(5);

    const nonsense = await server.request(`/api/v1/conversations/${encodeURIComponent(chatId)}/messages?limit=abc`, { headers: auth });
    expect(nonsense.status).toBe(200);
  });
});

describe('sending over v1 (#262)', () => {
  test('refuses a request with no usable destination or no text', async () => {
    const { server } = app();
    const key = await mintKey(server, ['messages:send']);
    const auth = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
    const noDestination = await server.request('/api/v1/messages', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'hello' })
    });
    expect(noDestination.status).toBe(400);
    expect(asObject((await json(noDestination)).error, 'error').code).toBe('bad_request');

    const noText = await server.request('/api/v1/messages', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ to: '+201001112223', text: '   ' })
    });
    expect(noText.status).toBe(400);
  });

  test('answers with the send intent for a valid request', async () => {
    const { server } = app();
    const key = await mintKey(server, ['messages:send']);
    const res = await server.request('/api/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': 'test-key-1' },
      body: JSON.stringify({ to: '+201001112223', text: 'hello' })
    });
    expect(res.status).toBe(200);
    const data = asObject((await json(res)).data, 'send result');
    expect(asObject(data.intent, 'intent').chatId).toBe('201001112223@s.whatsapp.net');
  });
});

describe('webhooks (#262)', () => {
  test('refuses a missing URL and an empty event list', async () => {
    const { server } = app();
    const post = (body: unknown) => server.request('/api/crm/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    expect((await post({})).status).toBe(400);
    expect((await post({ url: 'http://127.0.0.1:9/hook', events: [] })).status).toBe(400);
  });

  test('creates an endpoint, lists it, reads its deliveries and deletes it', async () => {
    const { server } = app();
    const created = await server.request('/api/crm/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:9/hook', events: ['contact.tagged'] })
    });
    expect(created.status).toBe(201);
    const body = await json(created);
    const endpoint = asObject(body.webhook, 'webhook');
    expect(endpoint.url).toBe('http://127.0.0.1:9/hook');
    expect(typeof body.secret).toBe('string');
    const endpointId = String(endpoint.id);

    const listed = await json(await server.request('/api/crm/webhooks'));
    expect(asArray(listed.webhooks, 'webhooks').length).toBe(1);

    const deliveries = await server.request(`/api/crm/webhooks/${endpointId}/deliveries`);
    expect(deliveries.status).toBe(200);
    expect(asArray((await json(deliveries)).deliveries, 'deliveries')).toEqual([]);

    expect((await server.request('/api/crm/webhooks/missing/test', { method: 'POST' })).status).toBe(404);
    expect((await server.request(`/api/crm/webhooks/${endpointId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await server.request(`/api/crm/webhooks/${endpointId}`, { method: 'DELETE' })).status).toBe(404);
  });
});
