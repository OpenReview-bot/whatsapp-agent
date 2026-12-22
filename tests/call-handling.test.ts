import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { normalizeCallEvent, type NormalizedCallEvent } from '../src/transport/call-events';
import { CallLogStore } from '../src/domain/call-log-store';
import { CallHandler, callTimelineText } from '../src/agent/call-handler';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { isPersonaPatch, decodeAssistantSettings } from '../src/domain/assistant-settings';
import { transportCapabilities, supportsFeature } from '../src/transport/capabilities';
import { WEBHOOK_EVENTS } from '../src/crm/types';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { settingsTools } from '../src/mcp/tools/settings';
import { callsTools } from '../src/mcp/tools/calls';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { isRecord } from '../src/domain/sqlite-values';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #500: incoming calls used to ring unanswered and leave no trace. These tests pin the
// whole surface: normalization, the durable call log lifecycle, auto-reject, the
// ledger-deduped fallback text, settings parity, the API, MCP, and capabilities.

const CHAT = '201000000001@s.whatsapp.net';
const GROUP = '120207000000000000@g.us';
const T0 = 1_700_000_000_000;

function callEvent(partial: Partial<NormalizedCallEvent> = {}): NormalizedCallEvent {
  return {
    callId: 'call-1',
    chatId: CHAT,
    callFrom: CHAT,
    isVideo: false,
    isGroup: false,
    status: 'offer',
    timestamp: T0,
    offline: false,
    ...partial,
  };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a defined value');
  return value;
}

function mcpContext(memoryStore: MemoryStore, moderatorAgent: ModeratorAgent): McpToolContext {
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async () => ({ messageId: 'mcp-test' }),
  });
  return {
    memoryStore,
    moderatorAgent,
    whatsappClient: new WhatsAppSocketClient(),
    getDelivery: () => sendIntents,
  };
}

async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('Expected a JSON object response');
  return body;
}

describe('call event normalization (#500)', () => {
  it('normalizes a Baileys offer with callerPn and video flags', () => {
    const event = normalizeCallEvent({
      id: 'ABC123', from: '88481234567890@lid', callerPn: '201000000001',
      chatId: '88481234567890@lid', isVideo: true, isGroup: false,
      status: 'offer', date: new Date(T0), offline: false,
    });
    expect(event).toMatchObject({
      callId: 'ABC123', callFrom: '88481234567890@lid', callerPn: '201000000001',
      isVideo: true, isGroup: false, status: 'offer', timestamp: T0,
    });
  });

  it('rejects malformed events instead of crashing the socket loop', () => {
    expect(normalizeCallEvent(null)).toBeNull();
    expect(normalizeCallEvent({})).toBeNull();
    expect(normalizeCallEvent({ id: 'x' })).toBeNull(); // no from
    expect(normalizeCallEvent({ id: 'x', from: CHAT, status: 'bogus' })).toBeNull();
    expect(normalizeCallEvent({ id: '', from: CHAT, status: 'offer' })).toBeNull();
    expect(normalizeCallEvent({ id: 'x'.repeat(500), from: CHAT, status: 'offer' })).toBeNull();
  });

  it('treats a group chat id as a group call even without the flag', () => {
    const event = normalizeCallEvent({ id: 'g1', from: CHAT, chatId: GROUP, status: 'offer', date: T0 });
    expect(event?.isGroup).toBe(true);
  });
});

function callStore() {
  return new CallLogStore(new Database(':memory:'));
}

function storeEvent(status: NormalizedCallEvent['status'], timestamp: number, callId = 'call-1') {
  return {
    callId, chatId: CHAT, callerJid: CHAT, isVideo: false, isGroup: false, status, timestamp,
  };
}

describe('call log store lifecycle (#500)', () => {
  const store = callStore;
  const ev = storeEvent;

  it('collapses an offer→terminate sequence into one record', () => {
    const log = store();
    const first = log.recordEvent(ev('offer', T0));
    expect(first.created).toBe(true);
    expect(first.record.status).toBe('offered');
    const dup = log.recordEvent(ev('offer', T0 + 1));
    expect(dup.created).toBe(false);
    const end = log.recordEvent(ev('terminate', T0 + 30_000));
    expect(end.record.status).toBe('terminated');
    expect(end.record.endedAt).toBe(T0 + 30_000);
    expect(log.list({}).total).toBe(1);
  });

  it('keeps rejected sticky when terminate follows, and records owner-device rejects', () => {
    const log = store();
    log.recordEvent(ev('offer', T0));
    const rejected = log.recordEvent(ev('reject', T0 + 5_000));
    expect(rejected.record.status).toBe('rejected');
    expect(rejected.record.rejectOutcome).toBe('rejected_by_owner_device');
    const after = log.recordEvent(ev('terminate', T0 + 6_000));
    expect(after.record.status).toBe('rejected');
    expect(after.record.endedAt).toBe(T0 + 5_000);
  });

  it('records accept then terminate as an answered call with duration facts', () => {
    const log = store();
    log.recordEvent(ev('offer', T0));
    const accepted = log.recordEvent(ev('accept', T0 + 4_000));
    expect(accepted.record.status).toBe('accepted');
    expect(accepted.record.acceptedAt).toBe(T0 + 4_000);
    const ended = log.recordEvent(ev('terminate', T0 + 64_000));
    expect(ended.record.status).toBe('terminated');
    expect(ended.record.acceptedAt).toBe(T0 + 4_000);
  });

  it('paginates and filters by chat and status', () => {
    const log = store();
    for (let i = 0; i < 5; i++) log.recordEvent(ev('timeout', T0 + i * 1000, `c-${i}`));
    log.recordEvent({ ...ev('offer', T0 + 9_000, 'c-other'), chatId: '201000000002@s.whatsapp.net' });
    const page = log.list({ limit: 2, offset: 2 });
    expect(page.total).toBe(6);
    expect(page.calls).toHaveLength(2);
    expect(log.list({ status: 'timeout' }).total).toBe(5);
    expect(log.list({ chatId: '201000000002@s.whatsapp.net' }).total).toBe(1);
    expect(log.get('c-3')?.status).toBe('timeout');
    expect(log.get('missing')).toBeUndefined();
  });

  it('prunes only terminal records past the retention window, in bounded batches', () => {
    const log = store();
    log.recordEvent(ev('timeout', T0, 'old-terminal'));
    log.recordEvent(ev('offer', T0, 'old-offered'));
    const removed = log.prune(T0 + 181 * 24 * 60 * 60 * 1000);
    expect(removed).toBe(1);
    expect(log.get('old-terminal')).toBeUndefined();
    expect(log.get('old-offered')).toBeDefined();
  });
});

interface Harness {
  memoryStore: MemoryStore;
  handler: CallHandler;
  rejected: Array<{ callId: string; callFrom: string }>;
  sentTexts: Array<{ chatId: string; text: string }>;
  published: Array<{ event: string; data: unknown }>;
  webhooks: Array<{ event: string; payload: Record<string, unknown> }>;
  setNow: (value: number) => void;
  setFallbackText: (value: string) => void;
}

function harness(options: {
  autoReject?: boolean;
  fallbackText?: string;
  cooldownMinutes?: number;
  rejectFails?: boolean;
  memoryStore?: MemoryStore;
} = {}): Harness {
  const memoryStore = options.memoryStore ?? new MemoryStore({ dataDir: ':memory:' });
  const rejected: Harness['rejected'] = [];
  const sentTexts: Harness['sentTexts'] = [];
  const published: Harness['published'] = [];
  const webhooks: Harness['webhooks'] = [];
  let now = T0;
  let fallbackText = options.fallbackText ?? 'بنرد على الرسايل هنا، ابعتلنا رسالتك';
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async (chatId, text) => {
      sentTexts.push({ chatId, text });
      return { messageId: `sent-${sentTexts.length}` };
    },
  });
  const handler = new CallHandler({
    callLog: memoryStore.getCallLogStore(),
    settings: () => ({
      autoReject: options.autoReject ?? true,
      fallbackText,
      fallbackCooldownMinutes: options.cooldownMinutes ?? 60,
    }),
    policyRevision: () => 1,
    rejectCall: async (callId, callFrom) => {
      if (options.rejectFails) throw new Error('socket closed');
      rejected.push({ callId, callFrom });
    },
    sendFallbackText: (input) => sendIntents.sendText(input),
    timeline: {
      save: (message: ChatMessage) => memoryStore.addCallTimelineMessage(message),
      updateText: (chatId, messageId, text) => memoryStore.updateCallTimelineText(chatId, messageId, text),
    },
    publish: (event, data) => { published.push({ event, data }); },
    onCallReceived: (record) => { webhooks.push({ event: 'call.received', payload: { callId: record.callId, chatId: record.chatId, isVideo: record.isVideo, status: record.status } }); },
    now: () => now,
  });
  return { memoryStore, handler, rejected, sentTexts, published, webhooks, setNow: (v) => { now = v; }, setFallbackText: (v) => { fallbackText = v; } };
}

describe('call handler (#500)', () => {
  it('auto-rejects an offer, logs it, sends one fallback, and writes the timeline entry', async () => {
    const h = harness();
    await h.handler.handle(callEvent());
    expect(h.rejected).toEqual([{ callId: 'call-1', callFrom: CHAT }]);
    expect(h.sentTexts).toHaveLength(1);
    expect(h.sentTexts[0]?.chatId).toBe(CHAT);
    const record = h.memoryStore.getCallLogStore().get('call-1');
    expect(record?.status).toBe('rejected');
    expect(record?.rejectOutcome).toBe('rejected_by_agent');
    expect(record?.fallbackOutcome).toBe('sent');
    const timeline = h.memoryStore.getMessages(CHAT, 10);
    const entry = timeline.find((m) => m.id === 'call:call-1');
    expect(entry?.type).toBe('call');
    expect(entry?.text).toContain('مرفوضة');
    expect(h.published.map((p) => p.event)).toContain('new_message');
    expect(h.webhooks).toEqual([{ event: 'call.received', payload: expect.objectContaining({ callId: 'call-1', chatId: CHAT }) }]);
  });

  it('with auto-reject off, logs only and sends the fallback when the call times out unanswered', async () => {
    const h = harness({ autoReject: false });
    await h.handler.handle(callEvent());
    expect(h.rejected).toHaveLength(0);
    expect(h.sentTexts).toHaveLength(0);
    await h.handler.handle(callEvent({ status: 'timeout', timestamp: T0 + 40_000 }));
    expect(h.sentTexts).toHaveLength(1);
    const record = h.memoryStore.getCallLogStore().get('call-1');
    expect(record?.status).toBe('timeout');
    expect(record?.fallbackOutcome).toBe('sent');
    expect(h.memoryStore.getMessages(CHAT, 10).find((m) => m.id === 'call:call-1')?.text).toContain('فائتة');
  });

  it('duplicate events produce one record, one reject, and one fallback', async () => {
    const h = harness();
    await h.handler.handle(callEvent());
    await h.handler.handle(callEvent({ timestamp: T0 + 1 }));
    await h.handler.handle(callEvent({ status: 'reject', timestamp: T0 + 2_000 }));
    await h.handler.handle(callEvent({ status: 'terminate', timestamp: T0 + 3_000 }));
    expect(h.rejected).toHaveLength(1);
    expect(h.sentTexts).toHaveLength(1);
    expect(h.memoryStore.getCallLogStore().list({}).total).toBe(1);
    expect(h.webhooks).toHaveLength(1);
  });

  it('fallback dedupe survives a restart through the send ledger key', async () => {
    const h = harness();
    await h.handler.handle(callEvent());
    expect(h.sentTexts).toHaveLength(1);
    // A fresh handler + send service over the same store simulates a process restart.
    const restarted = harness({ memoryStore: h.memoryStore });
    await restarted.handler.handle(callEvent({ status: 'terminate', timestamp: T0 + 5_000 }));
    await restarted.handler.handle(callEvent());
    expect(restarted.sentTexts).toHaveLength(0);
    expect(restarted.rejected).toHaveLength(0);
  });

  it('logs group calls, rejects them when enabled, but never sends group fallback text', async () => {
    const h = harness();
    await h.handler.handle(callEvent({ callId: 'g-1', chatId: GROUP, isGroup: true, groupJid: GROUP }));
    expect(h.rejected).toHaveLength(1);
    expect(h.sentTexts).toHaveLength(0);
    const record = h.memoryStore.getCallLogStore().get('g-1');
    expect(record?.fallbackOutcome).toBe('suppressed');
    expect(record?.fallbackReason).toBe('group_call');
  });

  it('suppresses the fallback with a recorded reason in a human-owned conversation', async () => {
    const h = harness();
    h.memoryStore.saveChat({
      id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'human',
    });
    await h.handler.handle(callEvent());
    expect(h.rejected).toHaveLength(1); // rejecting the ring is transport, not a reply
    expect(h.sentTexts).toHaveLength(0);
    const record = h.memoryStore.getCallLogStore().get('call-1');
    expect(record?.fallbackOutcome).toBe('suppressed');
    expect(record?.fallbackReason).toBe('conversation_not_autopilot');
  });

  it('sends no fallback when the owner answered on their own device', async () => {
    const h = harness({ autoReject: false });
    await h.handler.handle(callEvent());
    await h.handler.handle(callEvent({ status: 'accept', timestamp: T0 + 4_000 }));
    await h.handler.handle(callEvent({ status: 'terminate', timestamp: T0 + 64_000 }));
    expect(h.sentTexts).toHaveLength(0);
    const record = h.memoryStore.getCallLogStore().get('call-1');
    expect(record?.fallbackOutcome).toBe('suppressed');
    expect(record?.fallbackReason).toBe('answered_by_owner');
    expect(callTimelineText(must(record))).toContain('1:00');
  });

  it('sends no fallback when the owner rejected on their own device', async () => {
    const h = harness({ autoReject: false });
    await h.handler.handle(callEvent());
    await h.handler.handle(callEvent({ status: 'reject', timestamp: T0 + 3_000 }));
    expect(h.sentTexts).toHaveLength(0);
    expect(h.memoryStore.getCallLogStore().get('call-1')?.fallbackReason).toBe('owner_rejected');
  });

  it('a failed reject is logged, the handler survives, and the missed call still gets its fallback', async () => {
    const h = harness({ rejectFails: true });
    await h.handler.handle(callEvent());
    let record = h.memoryStore.getCallLogStore().get('call-1');
    expect(record?.rejectOutcome).toBe('failed');
    expect(record?.status).toBe('offered');
    await h.handler.handle(callEvent({ status: 'terminate', timestamp: T0 + 20_000 }));
    record = h.memoryStore.getCallLogStore().get('call-1');
    expect(record?.status).toBe('terminated');
    expect(record?.fallbackOutcome).toBe('sent');
    expect(h.sentTexts).toHaveLength(1);
  });

  it('rate-limits fallback text per contact with the owner cooldown window', async () => {
    const h = harness({ cooldownMinutes: 60 });
    await h.handler.handle(callEvent({ callId: 'c-a', timestamp: T0 }));
    expect(h.sentTexts).toHaveLength(1);
    h.setNow(T0 + 10 * 60_000);
    await h.handler.handle(callEvent({ callId: 'c-b', timestamp: T0 + 10 * 60_000 }));
    expect(h.sentTexts).toHaveLength(1);
    expect(h.memoryStore.getCallLogStore().get('c-b')?.fallbackReason).toBe('cooldown');
    h.setNow(T0 + 61 * 60_000);
    // Distinct text: the ledger's own 30s same-text duplicate window runs on
    // the real clock and is not what this test measures.
    h.setFallbackText('أهلاً بيك من جديد، ابعتلنا رسالتك هنا');
    await h.handler.handle(callEvent({ callId: 'c-c', timestamp: T0 + 61 * 60_000 }));
    expect(h.sentTexts).toHaveLength(2);
  });

  it('empty fallback text disables the fallback but keeps reject and log', async () => {
    const h = harness({ fallbackText: '   ' });
    await h.handler.handle(callEvent());
    expect(h.rejected).toHaveLength(1);
    expect(h.sentTexts).toHaveLength(0);
    expect(h.memoryStore.getCallLogStore().get('call-1')?.fallbackReason).toBe('no_fallback_text');
  });
});

describe('call settings parity (#500)', () => {
  it('validates the three call keys in the shared settings decoder', () => {
    expect(isPersonaPatch({ callAutoReject: true })).toBe(true);
    expect(isPersonaPatch({ callAutoReject: 'yes' })).toBe(false);
    expect(isPersonaPatch({ callFallbackText: '' })).toBe(true);
    expect(isPersonaPatch({ callFallbackText: 'x'.repeat(500) })).toBe(true);
    expect(isPersonaPatch({ callFallbackText: 'x'.repeat(501) })).toBe(false);
    expect(isPersonaPatch({ callFallbackCooldownMinutes: 0 })).toBe(true);
    expect(isPersonaPatch({ callFallbackCooldownMinutes: 1440 })).toBe(true);
    expect(isPersonaPatch({ callFallbackCooldownMinutes: 1441 })).toBe(false);
    expect(isPersonaPatch({ callFallbackCooldownMinutes: -1 })).toBe(false);
    expect(isPersonaPatch({ callFallbackCooldownMinutes: 1.5 })).toBe(false);
    expect(decodeAssistantSettings({ persona: { callAutoReject: true, callFallbackText: 'hi' } })).not.toBeNull();
    expect(decodeAssistantSettings({ persona: { callFallbackText: 42 } })).toBeNull();
  });

  it('defaults auto-reject off so current ringing behavior is preserved until the owner opts in', () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const persona = agent.getPersona();
    expect(persona.callAutoReject).toBe(false);
    expect(persona.callFallbackCooldownMinutes).toBe(60);
    expect(typeof persona.callFallbackText).toBe('string');
    expect((persona.callFallbackText ?? '').length).toBeGreaterThan(0);
    memoryStore.close();
  });

  it('MCP settings update rejects invalid call settings and accepts valid ones', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const tool = must(settingsTools.find((t) => t.name === 'whatsapp_update_persona_settings'));
    const ctx = mcpContext(memoryStore, moderatorAgent);
    expect(tool.handler({ persona: { callFallbackText: 'x'.repeat(501) } }, ctx)).rejects.toThrow();
    const result: unknown = await tool.handler({ persona: { callAutoReject: true } }, ctx);
    if (!isRecord(result) || !isRecord(result.persona)) throw new Error('Expected persona in MCP result');
    expect(result.persona.callAutoReject).toBe(true);
    memoryStore.close();
  });

  it('MCP whatsapp_list_calls reads the call log with filters', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const log = memoryStore.getCallLogStore();
    log.recordEvent({ callId: 'm-1', chatId: CHAT, callerJid: CHAT, isVideo: true, isGroup: false, status: 'timeout', timestamp: T0 });
    const tool = must(callsTools.find((t) => t.name === 'whatsapp_list_calls'));
    const result: unknown = await tool.handler({ status: 'timeout' }, mcpContext(memoryStore, moderatorAgent));
    if (!isRecord(result) || !Array.isArray(result.calls)) throw new Error('Expected calls in MCP result');
    expect(result.total).toBe(1);
    const first: unknown = result.calls[0];
    if (!isRecord(first)) throw new Error('Expected a call record');
    expect(first.callId).toBe('m-1');
    memoryStore.close();
  });
});

describe('call capabilities and webhook catalog (#500)', () => {
  it('declares call handling supported on Baileys and honestly unsupported on Meta Cloud', () => {
    expect(supportsFeature(transportCapabilities('baileys'), 'call-handling')).toBe(true);
    const meta = transportCapabilities('meta-cloud');
    expect(supportsFeature(meta, 'call-handling')).toBe(false);
    expect(meta.find((row) => row.feature === 'call-handling')?.reason).toContain('Meta');
  });

  it('registers call.received in the webhook event catalog', () => {
    expect(WEBHOOK_EVENTS).toContain('call.received');
  });
});

function apiApp() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const log = memoryStore.getCallLogStore();
  for (let i = 0; i < 3; i++) {
    log.recordEvent({ callId: `api-${i}`, chatId: CHAT, callerJid: CHAT, isVideo: i === 2, isGroup: false, status: i === 1 ? 'offer' : 'timeout', timestamp: T0 + i * 1000 });
  }
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
  });
  return { server, memoryStore };
}

describe('calls API (#500)', () => {
  const app = apiApp;

  it('lists calls with pagination and status filter', async () => {
    const { server, memoryStore } = app();
    const all = await server.request('/api/calls');
    expect(all.status).toBe(200);
    const body = await jsonRecord(all);
    expect(body.total).toBe(3);
    const filtered = await server.request('/api/calls?status=timeout&limit=1&offset=1');
    const filteredBody = await jsonRecord(filtered);
    expect(filteredBody.total).toBe(2);
    if (!Array.isArray(filteredBody.calls)) throw new Error('Expected calls array');
    expect(filteredBody.calls).toHaveLength(1);
    memoryStore.close();
  });

  it('gets one call and 404s unknown ids and 400s invalid filters', async () => {
    const { server, memoryStore } = app();
    const one = await server.request('/api/calls/api-2');
    expect(one.status).toBe(200);
    const oneBody = await jsonRecord(one);
    if (!isRecord(oneBody.call)) throw new Error('Expected a call record');
    expect(oneBody.call.isVideo).toBe(true);
    expect((await server.request('/api/calls/nope')).status).toBe(404);
    expect((await server.request('/api/calls?status=bogus')).status).toBe(400);
    expect((await server.request('/api/calls?limit=0')).status).toBe(400);
    memoryStore.close();
  });
});
