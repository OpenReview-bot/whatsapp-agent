import { afterEach, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];
const CHAT_A = '201000000001@s.whatsapp.net';
const CHAT_B = '201000000002@s.whatsapp.net';
const BASE = 1_760_000_000_000;

function createTestApp() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const app = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
  });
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
  if (!Array.isArray(value)) throw new Error('Expected an array');
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('Expected record items');
    return item;
  });
}

function must<T>(value: T | null | undefined, label = 'value'): NonNullable<T> {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function hitsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return records(body.hits);
}

function contextMessages(hit: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!isRecord(hit.context)) throw new Error('Expected hit context');
  return records(hit.context.messages);
}

function seed(memoryStore: MemoryStore): ChatMessage[] {
  const seeded: ChatMessage[] = [
    { id: 'a-1', chatId: CHAT_A, sender: CHAT_A, senderName: 'Ahmed', text: 'سعر المنتج كام؟', timestamp: BASE + 1000, isFromMe: false, type: 'text' },
    { id: 'a-2', chatId: CHAT_B, sender: CHAT_B, senderName: 'Sara', text: 'المنتج وصل', timestamp: BASE + 2000, isFromMe: false, type: 'text' },
    { id: 'a-3', chatId: CHAT_A, sender: 'me', text: 'المنتج هيوصل بكره', timestamp: BASE + 3000, isFromMe: true, type: 'text' },
    { id: 'a-4', chatId: CHAT_A, sender: CHAT_A, text: 'صورة المنتج', timestamp: BASE + 4000, isFromMe: false, type: 'image' },
  ];
  for (const m of seeded) memoryStore.addMessage(m);
  return seeded;
}

test('#578 GET /api/messages/search returns cross-chat hits with raw owner text', async () => {
  const { app, memoryStore } = createTestApp();
  seed(memoryStore);
  const res = await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}`);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toContain('no-store');
  const body = await json(res);
  const hits = hitsOf(body);
  expect(hits.map((h) => h.messageId)).toEqual(['a-4', 'a-3', 'a-2', 'a-1']);
  // The dashboard is the owner's own surface: text is verbatim, provenance still tagged.
  expect(must(hits.find((h) => h.messageId === 'a-1')).text).toBe('سعر المنتج كام؟');
  expect(must(hits.find((h) => h.messageId === 'a-1')).provenance).toEqual({ origin: 'customer', chatId: CHAT_A, messageId: 'a-1' });
  expect(body.hasMore).toBe(false);
});

test('#578 search endpoint composes filters and pages by cursor', async () => {
  const { app, memoryStore } = createTestApp();
  seed(memoryStore);
  const media = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&hasMedia=1`));
  expect(hitsOf(media).map((h) => h.messageId)).toEqual(['a-4']);
  const outgoing = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&direction=outgoing`));
  expect(hitsOf(outgoing).map((h) => h.messageId)).toEqual(['a-3']);
  const ranged = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&after=${BASE + 2000}&before=${BASE + 3000}`));
  expect(hitsOf(ranged).map((h) => h.messageId)).toEqual(['a-3', 'a-2']);
  const iso = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&after=${encodeURIComponent(new Date(BASE + 2000).toISOString())}`));
  expect(hitsOf(iso).map((h) => h.messageId)).toEqual(['a-4', 'a-3', 'a-2']);
  const first = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&limit=3`));
  expect(first.hasMore).toBe(true);
  const second = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&limit=3&cursor=${encodeURIComponent(String(first.nextCursor))}`));
  expect(hitsOf(second).map((h) => h.messageId)).toEqual(['a-1']);
  const withContext = await json(await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}&chatId=${encodeURIComponent(CHAT_A)}&includeContext=1&contextBefore=1&contextAfter=0`));
  const a3 = must(hitsOf(withContext).find((h) => h.messageId === 'a-3'));
  expect(contextMessages(a3).map((m) => m.messageId)).toEqual(['a-1', 'a-3']);
});

test('#578 search endpoint rejects bad input with typed 400s and never marks read', async () => {
  const { app, memoryStore } = createTestApp();
  seed(memoryStore);
  const unreadBefore = memoryStore.getChat(CHAT_B)?.unreadCount;
  expect(unreadBefore).toBe(1);
  const badType = await app.request('/api/messages/search?type=sticker');
  expect(badType.status).toBe(400);
  expect((await json(badType)).code).toBe('invalid_filter');
  const badCursor = await app.request('/api/messages/search?cursor=junk');
  expect(badCursor.status).toBe(400);
  expect((await json(badCursor)).code).toBe('invalid_cursor');
  const badRange = await app.request('/api/messages/search?after=2000&before=1000');
  expect(badRange.status).toBe(400);
  const badDirection = await app.request('/api/messages/search?direction=sideways');
  expect(badDirection.status).toBe(400);
  await app.request(`/api/messages/search?q=${encodeURIComponent('المنتج')}`);
  expect(memoryStore.getChat(CHAT_B)?.unreadCount).toBe(must(unreadBefore));
});

test('#578 GET /api/messages/:id/context returns the anchored window and 404s unknown ids', async () => {
  const { app, memoryStore } = createTestApp();
  seed(memoryStore);
  const res = await app.request('/api/messages/a-3/context?before=1&after=1');
  expect(res.status).toBe(200);
  const body = await json(res);
  const messages = records(body.messages);
  expect(messages.map((m) => m.messageId)).toEqual(['a-1', 'a-3', 'a-4']);
  expect(must(messages.find((m) => m.messageId === 'a-3')).isAnchor).toBe(true);
  expect(body.hasMoreBefore).toBe(false);
  expect(body.hasMoreAfter).toBe(false);
  const hinted = await app.request(`/api/messages/a-3/context?chatId=${encodeURIComponent(CHAT_B)}`);
  expect(hinted.status).toBe(404);
  expect((await json(hinted)).code).toBe('message_not_found');
  const missing = await app.request('/api/messages/nope/context');
  expect(missing.status).toBe(404);
});
