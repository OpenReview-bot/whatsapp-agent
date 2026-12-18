import { afterEach, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];
const CHAT = '201000000001@s.whatsapp.net';
const CHAT2 = '201000000002@s.whatsapp.net';
const MEMBER = '123e4567-e89b-42d3-a456-426614174000';

function createTestApp() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const whatsappClient = new WhatsAppSocketClient();
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const sse = new SSEBroadcaster();
  const app = createApiServer({ memoryStore, whatsappClient, moderatorAgent, sse });
  return { app, memoryStore };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function json(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('Expected a JSON object response');
  return body;
}

function records(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('Expected a JSON array');
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('Expected JSON objects in array');
    return item;
  });
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Expected a JSON object');
  return value;
}

test('#419 chats list exposes lifecycle fields and filters by status/assignee/attention', async () => {
  const { app, memoryStore } = createTestApp();
  memoryStore.saveChat({ id: CHAT, name: 'One', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  memoryStore.saveChat({ id: CHAT2, name: 'Two', unreadCount: 0, isGroup: false, agentMode: 'copilot' });
  memoryStore.setConversationStatus(CHAT2, 'resolved');
  memoryStore.assignConversation(CHAT, 'owner');

  const all = await json(await app.request('/api/chats'));
  const chats = records(all.chats);
  expect(chats.length).toBe(2);
  expect(chats.find((c) => c.id === CHAT)?.conversationStatus).toBe('open');
  expect(chats.find((c) => c.id === CHAT)?.assignee).toBe('owner');
  expect(chats.find((c) => c.id === CHAT2)?.conversationStatus).toBe('resolved');

  const resolved = await json(await app.request('/api/chats?status=resolved'));
  expect(records(resolved.chats).length).toBe(1);

  const attention = await json(await app.request('/api/chats?needsAttention=1&unassigned=1'));
  expect(records(attention.chats).length).toBe(0);

  const mine = await json(await app.request('/api/chats?assignee=owner'));
  expect(records(mine.chats).length).toBe(1);

  const bad = await app.request('/api/chats?status=closed');
  expect(bad.status).toBe(400);
});

test('#419 status endpoint validates value, transition, and existence', async () => {
  const { app, memoryStore } = createTestApp();
  memoryStore.saveChat({ id: CHAT, name: 'One', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  const path = `/api/chats/${encodeURIComponent(CHAT)}/status`;
  const post = (body: unknown) => app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  expect((await post({ status: 'closed' })).status).toBe(400);
  const ok = await post({ status: 'pending' });
  expect(ok.status).toBe(200);
  expect((await json(ok)).status).toBe('pending');
  expect((await post({ status: 'resolved' })).status).toBe(200);

  const forbidden = await post({ status: 'pending' });
  expect(forbidden.status).toBe(409);
  expect((await json(forbidden)).from).toBe('resolved');

  const missing = await app.request(`/api/chats/${encodeURIComponent('nope@s.whatsapp.net')}/status`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'open' }),
  });
  expect(missing.status).toBe(404);
});

test('#419 assignee endpoint validates roster pattern and supports unassign', async () => {
  const { app, memoryStore } = createTestApp();
  memoryStore.saveChat({ id: CHAT, name: 'One', unreadCount: 0, isGroup: false, agentMode: 'human' });
  const path = `/api/chats/${encodeURIComponent(CHAT)}/assignee`;
  const post = (body: unknown) => app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  expect((await post({ assignee: 'random person' })).status).toBe(400);
  const member = await post({ assignee: MEMBER });
  expect(member.status).toBe(200);
  expect(memoryStore.getChat(CHAT)?.assignee).toBe(MEMBER);
  expect((await post({ assignee: null })).status).toBe(200);
  expect(memoryStore.getChat(CHAT)?.assignee).toBeUndefined();
});

test('#419 lifecycle endpoint returns the chat and its audit events; overview carries metrics', async () => {
  const { app, memoryStore } = createTestApp();
  memoryStore.saveInboundMessageWithJob({
    id: 'm1', chatId: CHAT, sender: CHAT, text: 'hi', timestamp: 1000, isFromMe: false, type: 'text',
  }, { createJob: false, trackLifecycle: true });
  memoryStore.recordFirstResponse(CHAT, 3000, 'human');
  memoryStore.setConversationStatus(CHAT, 'resolved');

  const lifecycle = await json(await app.request(`/api/chats/${encodeURIComponent(CHAT)}/lifecycle`));
  const events = records(lifecycle.events);
  expect(events.some((e) => e.kind === 'first_inbound')).toBe(true);
  expect(events.some((e) => e.kind === 'first_response')).toBe(true);
  expect(events.some((e) => e.kind === 'status_changed')).toBe(true);

  const missing = await app.request(`/api/chats/${encodeURIComponent('nope@s.whatsapp.net')}/lifecycle`);
  expect(missing.status).toBe(404);

  const overview = await json(await app.request('/api/crm/overview'));
  const conversations = record(record(overview.overview).conversations);
  expect(record(conversations.statusCounts).resolved).toBe(1);
  expect(record(conversations.firstResponse).averageMs).toBe(2000);
});

test('clearing a chat with pending inbound work returns 409 without removing the message', async () => {
  const { app, memoryStore } = createTestApp();
  memoryStore.saveInboundMessageWithJob({
    id: 'pending', chatId: CHAT, sender: CHAT, text: 'hi', timestamp: 1000, isFromMe: false, type: 'text',
  }, { createJob: true, trackLifecycle: true });
  const response = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/messages`, { method: 'DELETE' });
  expect(response.status).toBe(409);
  expect(memoryStore.getMessage(CHAT, 'pending')?.text).toBe('hi');
});
