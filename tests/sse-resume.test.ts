import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster, type SSEMessage } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #213 / AC-18: reconnecting streams resume from Last-Event-ID; a gap that
// can no longer be filled yields resync_required, never a partial replay.

function collector() {
  const seen: SSEMessage[] = [];
  return { seen, writer: async (msg: SSEMessage) => { seen.push(msg); } };
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('#213 SSE resume', () => {
  test('broadcast events carry monotonic ids in one epoch', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    const { seen, writer } = collector();
    sse.subscribeStream(writer);
    sse.broadcast('chat_updated', { n: 1 });
    sse.broadcast('chat_updated', { n: 2 });
    await flush();
    expect(seen.map((msg) => msg.id)).toEqual(['e1:1', 'e1:2']);
    expect(sse.lastEventId).toBe('e1:2');
  });

  test('disconnect mid-stream: the gap is replayed in order, then live events follow', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    const first = collector();
    const stop = sse.subscribeStream(first.writer);
    sse.broadcast('chat_updated', { n: 1 });
    await flush();
    stop?.();
    sse.broadcast('chat_updated', { n: 2 });
    sse.broadcast('new_draft', { n: 3 });
    const second = collector();
    sse.subscribeStream(second.writer, { lastEventId: 'e1:1', prelude: [{ event: 'connected', data: {} }] });
    sse.broadcast('chat_updated', { n: 4 });
    await flush();
    expect(second.seen.map((msg) => [msg.event, msg.id])).toEqual([
      ['connected', undefined], ['chat_updated', 'e1:2'], ['new_draft', 'e1:3'], ['chat_updated', 'e1:4'],
    ]);
  });

  test('an event already seen is delivered once: nothing at or before the cursor is replayed', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    sse.broadcast('chat_updated', { n: 1 });
    sse.broadcast('chat_updated', { n: 2 });
    const { seen, writer } = collector();
    sse.subscribeStream(writer, { lastEventId: 'e1:2' });
    sse.broadcast('chat_updated', { n: 3 });
    await flush();
    expect(seen.map((msg) => msg.id)).toEqual(['e1:3']);
  });

  test('an expired cursor gets resync_required instead of a partial replay', async () => {
    let now = 0;
    const sse = new SSEBroadcaster({ epoch: 'e1', replayEvents: 2, now: () => now });
    for (let n = 1; n <= 5; n++) sse.broadcast('chat_updated', { n });
    const byCount = collector();
    sse.subscribeStream(byCount.writer, { lastEventId: 'e1:1' });
    now = 11 * 60_000;
    sse.broadcast('chat_updated', { n: 6 });
    const byAge = collector();
    sse.subscribeStream(byAge.writer, { lastEventId: 'e1:4' });
    const fresh = collector();
    sse.subscribeStream(fresh.writer, { lastEventId: 'e1:5' });
    await flush();
    expect(byCount.seen[0]).toEqual({ event: 'resync_required', data: { reason: 'expired', lastEventId: 'e1:5' } });
    expect(byCount.seen.filter((msg) => msg.event === 'chat_updated').map((msg) => msg.id)).toEqual(['e1:6']);
    // Event 5 aged out of the 10-minute window, so resuming after 4 resyncs;
    // resuming after 5 still replays the buffered event 6.
    expect(byAge.seen.map((msg) => msg.event)).toEqual(['resync_required']);
    expect(fresh.seen.map((msg) => msg.id)).toEqual(['e1:6']);
  });

  test('a gap larger than the client queue resyncs rather than overflowing', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    for (let n = 1; n <= 10; n++) sse.broadcast('chat_updated', { n });
    const { seen, writer } = collector();
    sse.subscribeStream(writer, { lastEventId: 'e1:0', maxQueueSize: 5 });
    await flush();
    expect(seen.map((msg) => msg.event)).toEqual(['resync_required']);
  });

  test('a cursor from another process, the future, or garbage is never honored', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    sse.broadcast('chat_updated', { n: 1 });
    const reasons: unknown[] = [];
    for (const lastEventId of ['old9:1', 'e1:99', 'not-a-cursor', 'e1:1;drop']) {
      const { seen, writer } = collector();
      sse.subscribeStream(writer, { lastEventId });
      await flush();
      reasons.push(seen[0]?.data);
    }
    expect(reasons).toEqual([
      { reason: 'unknown_cursor', lastEventId: 'e1:1' },
      { reason: 'unknown_cursor', lastEventId: 'e1:1' },
      { reason: 'malformed_cursor', lastEventId: 'e1:1' },
      { reason: 'malformed_cursor', lastEventId: 'e1:1' },
    ]);
  });

  test('internal subscribers keep the plain envelope', () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    const seen: SSEMessage[] = [];
    sse.subscribe((msg) => seen.push(msg));
    sse.broadcast('chat_updated', { n: 1 });
    expect(seen).toEqual([{ event: 'chat_updated', data: { n: 1 } }]);
  });
});

async function readUntil(res: Response, marker: string): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Expected a stream');
  const decoder = new TextDecoder();
  let text = '';
  for (let i = 0; i < 50 && !text.includes(marker); i++) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  await reader.cancel();
  return text;
}

describe('#213 /api/events resume over HTTP', () => {
  const DASHBOARD_TOKEN = 'test-owner-token-with-adequate-entropy-123456';
  const stores: MemoryStore[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });

  function server(sse: SSEBroadcaster, dashboardToken?: string) {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    return createApiServer({
      ...(dashboardToken ? { dashboardToken } : {}),
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse,
    });
  }

  test('an unauthenticated cursor gets nothing, not even a resync', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    sse.broadcast('chat_updated', { secret: 'owner-only' });
    const res = await server(sse, DASHBOARD_TOKEN).request('/api/events', { headers: { 'last-event-id': 'e1:0' } });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('owner-only');
  });

  test('a reconnect with Last-Event-ID replays the gap with ids on the wire', async () => {
    const sse = new SSEBroadcaster({ epoch: 'e1' });
    sse.broadcast('chat_updated', { n: 1 });
    sse.broadcast('new_draft', { n: 2 });
    const res = await server(sse).request('/api/events', { headers: { 'last-event-id': 'e1:1' } });
    expect(res.status).toBe(200);
    const text = await readUntil(res, 'id: e1:2');
    expect(text).toContain('event: connected');
    expect(text).toContain('event: new_draft');
    expect(text).toContain('id: e1:2');
    expect(text).not.toContain('id: e1:1');
  });
});
