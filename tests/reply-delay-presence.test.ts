import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { planPacing, sampleReplyDelayMs } from '../src/domain/pacing-plan';
import { replyDelayOrigin } from '../src/domain/reply-delay-origin';
import { PresenceTracker } from '../src/domain/presence-tracker';
import { BurstAccumulator } from '../src/domain/burst-accumulator';
import { decodeAssistantSettings, isPersonaPatch, replyDelayRangeError } from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { PacingRecord, SendIntentInput } from '../src/domain/send-ledger';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #508 (owner-set randomized reply delay) + #496 (presence-aware turn taking),
// composing the #331 remainder: admission-time read receipts, a durable pacing
// timeline, and the presenceMode owner setting.

const CHAT = '201111111111@s.whatsapp.net';
const T0 = 1_700_000_000_000;

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the condition holds; parallel-suite load stretches timers, so fixed sleeps flake. */
async function waitFor(condition: () => boolean, deadlineMs = 5_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!condition() && Date.now() < deadline) await sleep(10);
}

/** A pacing record for a two-bubble reply whose sampled delay is 60s from T0. */
const pacing = (overrides: Partial<PacingRecord> = {}): PacingRecord => ({
  v: 1,
  sampledDelayMs: 60_000,
  burstCloseAt: T0,
  deadlineAt: T0 + 60_000,
  thinkMs: 55_000,
  bubbles: [{ typingMs: 5_000, gapMs: 250 }, { typingMs: 1_000, gapMs: 0 }],
  presenceCapMs: 10_000,
  deferralUsedMs: 0,
  ...overrides
});

function autopilotBatch(memory: MemoryStore, extra: Partial<SendIntentInput> = {}) {
  memory.setChatMode(CHAT, 'autopilot');
  memory.saveInboundMessageWithJob({
    id: 'burst-a', chatId: CHAT, sender: CHAT, text: 'hello', timestamp: T0, isFromMe: false, type: 'text'
  }, { createJob: true });
  const answeredIngress = memory.getInboundJobLedger().answeredIngress(CHAT, ['burst-a']);
  const inputs: SendIntentInput[] = ['first', 'second'].map((text, index) => {
    const part: SendIntentInput = {
      sourceKind: 'autopilot',
      sourceId: `turn:part-${index + 1}-of-2`,
      sourceRevision: 1,
      actionKind: 'text',
      chatId: CHAT,
      text,
      replyToMessageId: index === 0 ? 'burst-a' : undefined,
      simulatedDelayMs: index === 0 ? 5_000 : 1_000,
      answeredIngress,
      policyRevision: 1
    };
    Object.assign(part, extra);
    if (index === 0) {
      part.notBeforeAt = T0 + 55_000;
      part.pacing = pacing();
    }
    return part;
  });
  return { inputs, answeredIngress };
}

describe('#508 sampled reply delay', () => {
  it('samples uniformly inside the owner range with an injected rng', () => {
    let seed = 42;
    const rng = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const samples = Array.from({ length: 500 }, () => sampleReplyDelayMs(10, 60, rng));
    for (const sample of samples) {
      expect(sample).toBeGreaterThanOrEqual(10_000);
      expect(sample).toBeLessThanOrEqual(60_000);
    }
    expect(new Set(samples).size).toBeGreaterThan(100);
    expect(sampleReplyDelayMs(10, 60, () => 0)).toBe(10_000);
    expect(sampleReplyDelayMs(10, 60, () => 0.999999)).toBeLessThanOrEqual(60_000);
  });

  it('treats min == max as a fixed delay and 0/0 as off', () => {
    expect(sampleReplyDelayMs(30, 30, () => 0.7)).toBe(30_000);
    expect(sampleReplyDelayMs(0, 0, () => 0.7)).toBe(0);
    expect(sampleReplyDelayMs(0, 5, () => 0)).toBe(0);
  });

  it('makes the sampled delay the plan budget, with model time counted toward it', () => {
    const plan = planPacing({
      inboundChars: 40, bubbles: [{ chars: 140 }], elapsedSinceBurstMs: 30_000, replyDelayMs: 45_000
    });
    expect(plan.replyDelayMs).toBe(45_000);
    expect(plan.bubbles[0]?.typingMs).toBe(5_000);
    expect(plan.thinkMs).toBe(10_000);
    expect(30_000 + plan.totalMs).toBe(45_000);
  });

  it('shrinks typing first when the sampled budget binds, and sends at once when the model overran it', () => {
    const bound = planPacing({
      inboundChars: 40, bubbles: [{ chars: 500 }, { chars: 500 }], elapsedSinceBurstMs: 0, replyDelayMs: 3_000
    });
    expect(bound.thinkMs).toBe(0);
    expect(bound.totalMs).toBeLessThanOrEqual(3_000);
    const overran = planPacing({
      inboundChars: 40, bubbles: [{ chars: 140 }], elapsedSinceBurstMs: 60_000, replyDelayMs: 45_000
    });
    expect(overran.thinkMs).toBe(0);
    expect(overran.totalMs).toBe(0);
  });

  it('reproduces the legacy plan exactly when the delay is off', () => {
    const legacy = planPacing({ inboundChars: 100, bubbles: [{ chars: 80 }, { chars: 40 }], elapsedSinceBurstMs: 400 });
    const off = planPacing({ inboundChars: 100, bubbles: [{ chars: 80 }, { chars: 40 }], elapsedSinceBurstMs: 400, replyDelayMs: 0 });
    expect(off).toEqual({ ...legacy, replyDelayMs: 0 });
  });
});

describe('#508/#496/#331 settings validation', () => {
  it('accepts the new persona keys inside their bounds', () => {
    expect(isPersonaPatch({ replyDelayMinSeconds: 10, replyDelayMaxSeconds: 60 })).toBe(true);
    expect(isPersonaPatch({ replyDelayMinSeconds: 0, replyDelayMaxSeconds: 600 })).toBe(true);
    expect(isPersonaPatch({ presenceAwareTurnTaking: false })).toBe(true);
    expect(isPersonaPatch({ presenceMode: 'online_when_replying' })).toBe(true);
    expect(isPersonaPatch({ presenceMode: 'always_online' })).toBe(true);
    expect(decodeAssistantSettings({ persona: { replyDelayMinSeconds: 10, replyDelayMaxSeconds: 60 } })).not.toBeNull();
  });

  it('rejects out-of-bound and non-integer delay values and unknown presence modes', () => {
    expect(isPersonaPatch({ replyDelayMaxSeconds: 601 })).toBe(false);
    expect(isPersonaPatch({ replyDelayMinSeconds: -1 })).toBe(false);
    expect(isPersonaPatch({ replyDelayMinSeconds: 10.5 })).toBe(false);
    expect(isPersonaPatch({ presenceMode: 'sometimes' })).toBe(false);
    expect(isPersonaPatch({ presenceAwareTurnTaking: 'yes' })).toBe(false);
  });

  it('rejects a merged range whose minimum exceeds its maximum', () => {
    expect(replyDelayRangeError(60, 10)).toBeDefined();
    expect(replyDelayRangeError(10, 60)).toBeUndefined();
    expect(replyDelayRangeError(0, 0)).toBeUndefined();
    expect(replyDelayRangeError(30, 30)).toBeUndefined();
  });

  it('round-trips the delay range through the settings API and rejects min > max there', async () => {
    const memory = makeStore();
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub({
      generateContent: async () => ({ text: '{}' })
    }), memory);
    const app = createApiServer({ memoryStore: memory, moderatorAgent, sse: new SSEBroadcaster() });
    const put = (persona: Record<string, unknown>) => app.request('/api/persona', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ persona })
    });

    const saved = await put({ replyDelayMinSeconds: 10, replyDelayMaxSeconds: 60, presenceMode: 'online_when_replying' });
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body.persona.replyDelayMinSeconds).toBe(10);
    expect(body.persona.replyDelayMaxSeconds).toBe(60);
    expect(body.persona.presenceMode).toBe('online_when_replying');

    const rejected = await put({ replyDelayMinSeconds: 90 });
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toContain('Minimum reply delay');
    expect(moderatorAgent.getPersona().replyDelayMinSeconds).toBe(10);

    const outOfBounds = await put({ replyDelayMaxSeconds: 601 });
    expect(outOfBounds.status).toBe(400);
  });
});

describe('#508 durable delayed delivery', () => {
  it('holds the batch until the composing start, then sends each bubble once', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_target, text) => { sent.push(text); return { messageId: `n-${sent.length}` }; }
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const [first, second] = batch.map((item) => item.intent);
    if (!first || !second) throw new Error('Expected two bubbles');

    expect((await service.dispatch(first.id, T0)).intent.state).toBe('queued');
    // The scanner attempts the successor too, but the predecessor gate holds
    // it: nothing reaches the transport before the composing start.
    const early = await service.dispatchDue(T0 + 54_999);
    expect(early.every((r) => r.intent.state === 'queued')).toBe(true);
    expect(sent).toEqual([]);

    const due = await service.dispatchDue(T0 + 55_000);
    expect(due.map((r) => r.intent.state)).toContain('accepted');
    expect(sent).toEqual(['first']);

    // The successor is durably scheduled at acceptance + the persisted gap.
    const scheduled = memory.getSendLedger().getIntent(second.id);
    const successorAt = scheduled?.nextAttemptAt ?? 0;
    expect(successorAt).toBeGreaterThanOrEqual(T0 + 55_250);
    expect(successorAt).toBeLessThan(T0 + 56_000);
    const beforeGap = await service.dispatchDue(successorAt - 1);
    expect(beforeGap.every((r) => r.intent.state === 'queued')).toBe(true);
    expect(sent).toEqual(['first']);
    await service.dispatchDue(successorAt);
    expect(sent).toEqual(['first', 'second']);
    await service.dispatchDue(T0 + 120_000);
    expect(sent).toEqual(['first', 'second']);
  });

  it('records the sampled delay and the actual receipt-to-send latency', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'n-1' })
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const first = batch[0]?.intent;
    if (!first) throw new Error('Expected first bubble');
    await service.dispatchDue(T0 + 55_000);
    const after = memory.getSendLedger().getIntent(first.id);
    expect(after?.pacing?.sampledDelayMs).toBe(60_000);
    // Actual = acceptance on the dispatch clock: the 55s composing start
    // plus the real milliseconds the dispatch itself spent.
    expect(after?.pacing?.actualLatencyMs).toBeGreaterThanOrEqual(55_000);
    expect(after?.pacing?.actualLatencyMs).toBeLessThan(56_000);
    const summary = memory.getSendLedger().getDiagnosticsSummary(T0 + 56_000);
    expect(summary.replyDelay.samples).toBe(1);
    expect(summary.replyDelay.avgSampledMs).toBe(60_000);
    expect(summary.replyDelay.avgActualMs).toBeGreaterThanOrEqual(55_000);
    expect(summary.replyDelay.avgActualMs).toBeLessThan(56_000);
  });

  it('survives a restart during the wait without losing or duplicating the reply', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wa-reply-delay-'));
    const dbPath = join(directory, 'messages.sqlite');
    let first: MemoryStore | undefined;
    let reopened: MemoryStore | undefined;
    try {
      first = new MemoryStore({ dataDir: ':memory:', dbPath });
      const sent: string[] = [];
      const sender = async (_target: string, text: string) => { sent.push(text); return { messageId: `n-${sent.length}` }; };
      const initial = new SendIntentService({ memoryStore: first, sendText: sender });
      const { inputs } = autopilotBatch(first);
      await initial.createTextBatch(inputs, T0);
      first.close();
      first = undefined;

      reopened = new MemoryStore({ dataDir: ':memory:', dbPath });
      const restored = new SendIntentService({ memoryStore: reopened, sendText: sender });
      const early = await restored.dispatchDue(T0 + 54_000);
      expect(early.every((r) => r.intent.state === 'queued')).toBe(true);
      expect(sent).toEqual([]);
      await restored.dispatchDue(T0 + 55_000);
      await restored.dispatchDue(T0 + 56_000);
      expect(sent).toEqual(['first', 'second']);
      await restored.dispatchDue(T0 + 90_000);
      expect(sent).toEqual(['first', 'second']);
    } finally {
      first?.close();
      reopened?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the sampled delay across an idempotent batch re-create (tap-turn replay)', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'n-1' })
    });
    const { inputs } = autopilotBatch(memory);
    const first = await service.createTextBatch(inputs, T0);
    const replay = await service.createTextBatch(inputs, T0 + 1_000);
    expect(replay.map((item) => item.intent.id)).toEqual(first.map((item) => item.intent.id));
    expect(replay[0]?.intent.pacing?.sampledDelayMs).toBe(60_000);
    expect(replay[0]?.intent.nextAttemptAt).toBe(T0 + 55_000);
  });
});

describe('#508 cancellation races', () => {
  it('withdraws the pending reply when a newer inbound arrives during the wait', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_target, text) => { sent.push(text); return { messageId: 'n-1' }; }
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const [first, second] = batch.map((item) => item.intent);
    if (!first || !second) throw new Error('Expected two bubbles');
    memory.saveInboundMessageWithJob({
      id: 'burst-b', chatId: CHAT, sender: CHAT, text: 'one more thing', timestamp: T0 + 5_000, isFromMe: false, type: 'text'
    }, { createJob: true });
    expect((await service.dispatch(first.id, T0 + 6_000)).intent.state).toBe('superseded');
    expect((await service.dispatch(second.id, T0 + 6_000)).intent.state).toBe('superseded');
    await service.dispatchDue(T0 + 90_000);
    expect(sent).toEqual([]);
  });

  it('gives the next turn the withdrawn reply clock, so the wait counts from the first message (#1040)', async () => {
    const memory = makeStore();
    const service = new SendIntentService({ memoryStore: memory, sendText: async () => ({ messageId: 'n-1' }) });
    const { inputs } = autopilotBatch(memory);
    const [first] = (await service.createTextBatch(inputs, T0)).map((item) => item.intent);
    if (!first) throw new Error('Expected a bubble');
    memory.saveInboundMessageWithJob({
      id: 'burst-b', chatId: CHAT, sender: CHAT, text: 'one more thing', timestamp: T0 + 5_000, isFromMe: false, type: 'text'
    }, { createJob: true });
    expect((await service.dispatch(first.id, T0 + 6_000)).intent.state).toBe('superseded');
    const withdrawn = memory.getSendLedger().recentSuperseded(CHAT, T0 + 5_000 - 120_000, 20);
    expect(replyDelayOrigin(T0 + 5_000, withdrawn, 120_000)).toBe(T0);
  });

  it('keeps the pending reply when the owner set cancelOnNewMessage to never', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      cancelOnNewMessage: () => 'never',
      sendText: async (_target, text) => { sent.push(text); return { messageId: `n-${sent.length}` }; }
    });
    const { inputs } = autopilotBatch(memory);
    await service.createTextBatch(inputs, T0);
    memory.saveInboundMessageWithJob({
      id: 'burst-b', chatId: CHAT, sender: CHAT, text: 'one more thing', timestamp: T0 + 5_000, isFromMe: false, type: 'text'
    }, { createJob: true });
    await service.dispatchDue(T0 + 55_000);
    await service.dispatchDue(T0 + 56_000);
    expect(sent).toEqual(['first', 'second']);
  });

  it('cancels queued bubbles on an owner manual send but never one already claimed', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_target, text) => { sent.push(text); return { messageId: 'n-1' }; }
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const [first, second] = batch.map((item) => item.intent);
    if (!first || !second) throw new Error('Expected two bubbles');
    const ledger = memory.getSendLedger();
    const claimed = ledger.claim(first.id, 'worker-1', T0 + 55_000, 30_000);
    if (!claimed) throw new Error('Expected claim');
    const cancelled = service.cancelPendingAutopilot(CHAT, 'owner_manual_send', T0 + 56_000);
    expect(cancelled.map((intent) => intent.id)).toEqual([second.id]);
    expect(ledger.getIntent(first.id)?.state).toBe('attempting');
    expect(ledger.getIntent(second.id)?.state).toBe('superseded');
    expect(ledger.getEvents(second.id).at(-1)?.reason).toBe('owner_manual_send');
    expect(sent).toEqual([]);
  });

  it('fails the pending reply when the chat leaves autopilot during the wait', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'n-1' })
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const first = batch[0]?.intent;
    if (!first) throw new Error('Expected first bubble');
    memory.setChatMode(CHAT, 'human');
    const result = await service.dispatch(first.id, T0 + 55_000);
    expect(result.intent.state).toBe('failed');
    expect(memory.getSendLedger().getEvents(first.id).at(-1)?.reason).toBe('chat_mode_revoked');
  });
});

describe('#496 presence-aware deferral', () => {
  it('holds composition while the customer types, bounded by the cap past the deadline', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      customerTyping: () => true,
      sendText: async (_target, text) => { sent.push(text); return { messageId: `n-${sent.length}` }; }
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const first = batch[0]?.intent;
    if (!first) throw new Error('Expected first bubble');
    const deferred = await service.dispatch(first.id, T0 + 55_000);
    expect(deferred.intent.state).toBe('queued');
    expect(deferred.intent.nextAttemptAt).toBe(T0 + 56_000);
    expect(deferred.intent.pacing?.deferralUsedMs).toBe(1_000);
    expect(sent).toEqual([]);
    for (let at = T0 + 56_000; at < T0 + 70_000; at += 1_000) {
      await service.dispatch(first.id, at);
    }
    expect(sent).toEqual([]);
    const released = await service.dispatch(first.id, T0 + 70_000);
    expect(released.intent.state).toBe('accepted');
    expect(sent).toEqual(['first']);
  });

  it('sends as soon as typing clears inside the budget', async () => {
    const memory = makeStore();
    let typing = true;
    const service = new SendIntentService({
      memoryStore: memory,
      customerTyping: () => typing,
      sendText: async () => ({ messageId: 'n-1' })
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const first = batch[0]?.intent;
    if (!first) throw new Error('Expected first bubble');
    await service.dispatch(first.id, T0 + 55_000);
    typing = false;
    expect((await service.dispatch(first.id, T0 + 56_000)).intent.state).toBe('accepted');
  });

  it('does not defer when the presence cap is zero (feature off or Meta transport)', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      customerTyping: () => true,
      sendText: async () => ({ messageId: 'n-1' })
    });
    const { inputs } = autopilotBatch(memory);
    const off = inputs.map((input, index) => {
      if (index !== 0) return input;
      const copy: SendIntentInput = Object.assign({}, input);
      copy.pacing = pacing({ presenceCapMs: 0 });
      return copy;
    });
    const batch = await service.createTextBatch(off, T0);
    const first = batch[0]?.intent;
    if (!first) throw new Error('Expected first bubble');
    expect((await service.dispatch(first.id, T0 + 55_000)).intent.state).toBe('accepted');
  });
});

describe('presence tracker (#496)', () => {
  it('reads composing and recording as typing, everything else as not', () => {
    const tracker = new PresenceTracker();
    tracker.record(CHAT, 'composing', T0);
    expect(tracker.isTyping(CHAT, T0)).toBe(true);
    tracker.record(CHAT, 'paused', T0 + 100);
    expect(tracker.isTyping(CHAT, T0 + 100)).toBe(false);
    tracker.record(CHAT, 'recording', T0 + 200);
    expect(tracker.isTyping(CHAT, T0 + 200)).toBe(true);
    tracker.record(CHAT, 'available', T0 + 300);
    expect(tracker.isTyping(CHAT, T0 + 300)).toBe(false);
  });

  it('expires a stuck typing state after its TTL and reports changes once', () => {
    const tracker = new PresenceTracker();
    expect(tracker.record(CHAT, 'composing', T0)).toBe(true);
    expect(tracker.record(CHAT, 'composing', T0 + 1_000)).toBe(false);
    expect(tracker.isTyping(CHAT, T0 + 12_999)).toBe(true);
    expect(tracker.isTyping(CHAT, T0 + 13_001)).toBe(false);
  });

  it('keeps memory bounded across many chats', () => {
    const tracker = new PresenceTracker(3);
    for (let i = 0; i < 10; i++) tracker.record(`20100000000${i}@s.whatsapp.net`, 'composing', T0 + i);
    expect(tracker.size).toBeLessThanOrEqual(3);
  });
});

describe('burst deferral while the customer types (#496)', () => {
  it('defers the flush while typing, then flushes intact when it clears', async () => {
    let typingChecks = 0;
    const bursts: string[] = [];
    const accumulator = new BurstAccumulator({
      windowMs: 20,
      maxTypingDeferMs: 500,
      typingProbe: () => { typingChecks++; return typingChecks <= 2; },
      onBurst: (burst) => { bursts.push(burst.fusedText); }
    });
    accumulator.push({
      id: 'm-1', chatId: CHAT, sender: CHAT, text: 'hello', timestamp: T0, isFromMe: false, type: 'text'
    });
    await waitFor(() => bursts.length > 0);
    expect(bursts).toEqual(['hello']);
    accumulator.destroy();
  });

  it('flushes by the deferral cap even when typing never clears', async () => {
    const bursts: string[] = [];
    const accumulator = new BurstAccumulator({
      windowMs: 20,
      maxTypingDeferMs: 60,
      typingProbe: () => true,
      onBurst: (burst) => { bursts.push(burst.fusedText); }
    });
    accumulator.push({
      id: 'm-1', chatId: CHAT, sender: CHAT, text: 'still typing', timestamp: T0, isFromMe: false, type: 'text'
    });
    await waitFor(() => bursts.length > 0);
    expect(bursts).toEqual(['still typing']);
    accumulator.destroy();
  });
});

describe('#331 durable timeline remainder', () => {
  it('persists the read-marked instant once, so a resume never re-marks', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'n-1' })
    });
    const { inputs } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const first = batch[0]?.intent;
    if (!first) throw new Error('Expected first bubble');
    const ledger = memory.getSendLedger();
    ledger.markPacingRead(first.id, T0 + 100);
    ledger.markPacingRead(first.id, T0 + 200);
    expect(ledger.getIntent(first.id)?.pacing?.readMarkedAt).toBe(T0 + 100);
  });

  it('records admission-time read marking on the inbound job, idempotently', () => {
    const memory = makeStore();
    memory.saveInboundMessageWithJob({
      id: 'burst-a', chatId: CHAT, sender: CHAT, text: 'hello', timestamp: T0, isFromMe: false, type: 'text'
    }, { createJob: true });
    const jobs = memory.getInboundJobLedger();
    const jobId = jobs.getJob(jobs.due(T0)[0]?.id ?? '')?.id;
    if (!jobId) throw new Error('Expected inbound job');
    expect(jobs.readMarkedAt(jobId)).toBeUndefined();
    jobs.markReadMarked(jobId, T0 + 50);
    jobs.markReadMarked(jobId, T0 + 60);
    expect(jobs.readMarkedAt(jobId)).toBe(T0 + 50);
  });

  it('chains product media after the text batch and withdraws it with the batch', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_target, text) => { sent.push(text); return { messageId: `n-${sent.length}` }; },
      prepareImage: async () => ({ bytes: new Uint8Array([1]), mimetype: 'image/jpeg' }),
      sendImage: async () => { sent.push('image'); return { messageId: 'n-img' }; }
    });
    const { inputs, answeredIngress } = autopilotBatch(memory);
    const batch = await service.createTextBatch(inputs, T0);
    const last = batch[1]?.intent;
    if (!last) throw new Error('Expected last bubble');
    const image = await service.sendImage({
      sourceKind: 'autopilot', sourceId: 'turn:product-image-item', sourceRevision: 1,
      actionKind: 'image', chatId: CHAT, text: 'caption',
      mediaUrl: 'https://example.com/item.jpg', replyToMessageId: 'burst-a',
      answeredIngress, afterIntentId: last.id, notBeforeAt: T0 + 55_000, pacing: pacing(),
      policyRevision: 1
    });
    expect(image.intent.state).toBe('queued');
    expect(sent).toEqual([]);
    await service.dispatchDue(T0 + 55_000);
    expect(sent).toEqual(['first']);
    // One scanner pass at the successor's due instant sends the second
    // bubble and then the chained image, in order.
    await service.dispatchDue(T0 + 56_000);
    expect(sent).toEqual(['first', 'second', 'image']);
    expect(memory.getSendLedger().getIntent(image.intent.id)?.state).toBe('accepted');
  });
});

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'] = { creds: { registered: true } };
  readonly presenceCalls: Array<{ presence: string; jid?: string }> = [];
  readonly subscriptions: string[] = [];
  readonly sentTexts: string[] = [];
  async sendMessage(_jid: string, content: unknown): Promise<WAMessage> {
    const rawText = typeof content === 'object' && content !== null && 'text' in content
      ? (content as { text?: unknown }).text : undefined;
    const text = typeof rawText === 'string' ? rawText : '';
    this.sentTexts.push(text);
    return { key: { id: 'out-1' } };
  }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate(presence: string, jid?: string) { this.presenceCalls.push({ presence, jid }); }
  async presenceSubscribe(jid: string) { this.subscriptions.push(jid); }
  async readMessages() {}
  async end() {}
}

async function startedPresenceClient(presenceMode?: () => 'always_online' | 'online_when_replying') {
    const sockets: FakeSocket[] = [];
    const configs: Array<Record<string, unknown>> = [];
    const presences: Array<{ chatId: string; presence: string; lastSeenAt?: number }> = [];
    const sessionDir = mkdtempSync(join(tmpdir(), 'wa-presence-'));
    const client = new WhatsAppSocketClient({
      sessionDir,
      presenceMode,
      onPresence: (event) => { presences.push(event); },
      socketFactory: (config) => {
        configs.push(config);
        const sock = new FakeSocket();
        sockets.push(sock);
        return sock;
      },
      authStateFactory: async () => ({
        state: { creds: { registered: true }, keys: { get: async () => ({}) } },
        saveCreds: async () => {},
      }),
      versionProvider: async () => ({ version: [2, 3000, 0] }),
      reconnectDelays: { baseMs: 5, maxMs: 20 },
    });
    await client.start();
    const sock = sockets[0];
    if (!sock) throw new Error('Expected socket');
    await sock.ev.emit('connection.update', { connection: 'open' });
    return { client, sock, presences, configs, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

describe('Baileys presence wiring (#496, #331 presenceMode)', () => {
  it('subscribes to presence on inbound traffic and normalizes presence updates', async () => {
    const { client, sock, presences, cleanup } = await startedPresenceClient();
    try {
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'in-1', remoteJid: CHAT, fromMe: false },
          message: { conversation: 'hello' },
          messageTimestamp: 1_700_000_000
        }]
      });
      await sleep(10);
      expect(sock.subscriptions).toContain(CHAT);
      await sock.ev.emit('presence.update', {
        id: CHAT,
        presences: { [CHAT]: { lastKnownPresence: 'composing', lastSeen: 1_700_000_001 } }
      });
      expect(presences).toEqual([{ chatId: CHAT, presence: 'composing', lastSeenAt: 1_700_000_001_000 }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('online_when_replying connects offline and brackets the send with available/unavailable', async () => {
    const { client, sock, configs, cleanup } = await startedPresenceClient(() => 'online_when_replying');
    try {
      expect(configs[0]?.markOnlineOnConnect).toBe(false);
      await client.sendMessage(CHAT, 'hi there');
      expect(sock.presenceCalls.map((call) => call.presence)).toEqual(['available', 'composing', 'paused', 'unavailable']);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('always_online keeps today\'s connect behavior and adds no availability brackets', async () => {
    const { client, sock, configs, cleanup } = await startedPresenceClient(() => 'always_online');
    try {
      expect(configs[0]?.markOnlineOnConnect).toBe(true);
      await client.sendMessage(CHAT, 'hi there');
      expect(sock.presenceCalls.map((call) => call.presence)).toEqual(['composing', 'paused']);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
