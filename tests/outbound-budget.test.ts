import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { BroadcastComposer } from '../src/agent/broadcast-composer';
import { BroadcastOrchestrator } from '../src/agent/broadcast-orchestrator';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { CATALOG_EVENT_NAMES, mapOutboundBudgetEvent } from '../src/domain/event-catalog';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import { isRecord } from '../src/domain/sqlite-values';
import { settingsTools } from '../src/mcp/tools/settings';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import {
  OutboundBudgetStore,
  OutboundGate,
  classifySendClass,
  warmupFraction,
  DEFAULT_OUTBOUND_POLICY,
  type OutboundPolicy,
} from '../src/domain/outbound-budget';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = 1_700_000_000_000;

const policy = (overrides: Partial<OutboundPolicy> = {}): OutboundPolicy => ({
  ...DEFAULT_OUTBOUND_POLICY,
  enabled: true,
  perMinute: 100,
  perHour: 100,
  perDay: 3,
  warmupEnabled: false,
  allowColdOutreach: true,
  autoPauseEnabled: true,
  optOutSpikeThreshold: 3,
  optOutSpikeWindowMs: HOUR,
  disconnectThreshold: 3,
  disconnectWindowMs: HOUR,
  lowReplyMinSample: 4,
  lowReplyRateThreshold: 0.25,
  lowReplyWindowMs: DAY,
  ...overrides,
});

const makeGate = (overrides: Partial<OutboundPolicy> = {}, extra: {
  hasPriorInbound?: (chatId: string) => boolean;
  hasOptIn?: (chatId: string) => boolean;
  emit?: (event: string, data: Record<string, unknown>) => void;
} = {}) => {
  const db = new Database(':memory:');
  const store = new OutboundBudgetStore(db);
  const gate = new OutboundGate({
    store,
    policy: () => policy(overrides),
    hasPriorInbound: extra.hasPriorInbound ?? (() => true),
    hasOptIn: extra.hasOptIn ?? (() => false),
    emitCatalog: extra.emit,
  });
  return { db, store, gate };
};

const initiatedInput = (n: number): SendIntentInput => ({
  sourceKind: 'mcp', sourceId: `init-${n}`, sourceRevision: 1, actionKind: 'text',
  chatId: '201111111111@s.whatsapp.net', text: `Offer ${n}`, policyRevision: 1, sendClass: 'initiated',
});

const outboundOf = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value) || !isRecord(value.outbound)) throw new Error('Expected outbound health');
  return value.outbound;
};

const admitInput = (overrides: Record<string, unknown> = {}) => ({
  accountKey: 'baileys:default',
  intentKey: `intent-${Math.random()}`,
  chatId: '201111111111@s.whatsapp.net',
  sendClass: 'initiated' as const,
  now: T0,
  ...overrides,
});

describe('#257 outbound budget core', () => {
  it('classifies replies vs initiated sends', () => {
    const base: SendIntentInput = {
      sourceKind: 'autopilot', sourceId: 'x', sourceRevision: 1, actionKind: 'text',
      chatId: '201111111111@s.whatsapp.net', text: 'hi', policyRevision: 1,
    };
    expect(classifySendClass({ ...base, replyToMessageId: 'm1' })).toBe('reply');
    expect(classifySendClass({ ...base, answeredIngress: 7 })).toBe('reply');
    expect(classifySendClass({ ...base, batchId: 'b1' })).toBe('reply');
    expect(classifySendClass({ ...base })).toBe('initiated');
    expect(classifySendClass({ ...base, sourceKind: 'draft' })).toBe('reply');
    expect(classifySendClass({ ...base, sourceKind: 'ui' })).toBe('reply');
    expect(classifySendClass({ ...base, sourceKind: 'mcp' })).toBe('initiated');
    expect(classifySendClass({ ...base, actionKind: 'template' })).toBe('initiated');
    expect(classifySendClass({ ...base, sendClass: 'initiated', replyToMessageId: 'm1' })).toBe('initiated');
    expect(classifySendClass({ ...base, actionKind: 'reaction', replyToMessageId: 'm1' })).toBe('reply');
  });

  it('warm-up fraction ramps from the start fraction to 1 across the warm-up days', () => {
    const p = policy({ warmupEnabled: true, warmupDays: 14, warmupStartFraction: 0.1 });
    expect(warmupFraction(p, 0)).toBeCloseTo(0.1);
    expect(warmupFraction(p, 7)).toBeCloseTo(0.55);
    expect(warmupFraction(p, 14)).toBe(1);
    expect(warmupFraction(p, 30)).toBe(1);
    expect(warmupFraction(policy({ warmupEnabled: false }), 0)).toBe(1);
  });

  it('counts initiated sends per rolling window and frees aged-out sends on rollover', () => {
    const { store, gate } = makeGate({ perDay: 100, perHour: 2 });
    for (let i = 0; i < 2; i++) {
      const input = admitInput({ intentKey: `i${i}` });
      expect(gate.admit(input).decision).toBe('allow');
      gate.recordDispatch(input);
    }
    const held = gate.admit(admitInput({ intentKey: 'i3' }));
    expect(held.decision).toBe('hold');
    if (held.decision === 'hold') {
      expect(held.reason).toBe('outbound_budget_exceeded');
      expect(held.window).toBe('hour');
      expect(held.retryAt).toBe(T0 + HOUR);
    }
    // One minute past the hour boundary the aged-out sends free exactly their slots.
    expect(gate.admit(admitInput({ intentKey: 'i4', now: T0 + HOUR + MIN })).decision).toBe('allow');
    expect(store.windowCounts('baileys:default', T0 + HOUR + MIN).initiatedHour).toBe(0);
  });

  it('records each intent exactly once, even when dispatch is retried', () => {
    const { store, gate } = makeGate();
    const input = admitInput({ intentKey: 'same-intent' });
    gate.recordDispatch(input);
    gate.recordDispatch(input);
    gate.recordDispatch({ ...input, now: T0 + MIN });
    expect(store.windowCounts('baileys:default', T0 + MIN).initiatedDay).toBe(1);
  });

  it('never gates reply sends, but counts them separately', () => {
    const { store, gate } = makeGate({ perDay: 1 });
    const first = admitInput({ intentKey: 'a' });
    gate.recordDispatch(first);
    expect(gate.admit(admitInput({ intentKey: 'b' })).decision).toBe('hold');
    const reply = admitInput({ intentKey: 'r1', sendClass: 'reply' as const });
    expect(gate.admit(reply).decision).toBe('allow');
    gate.recordDispatch(reply);
    const counts = store.windowCounts('baileys:default', T0);
    expect(counts.initiatedDay).toBe(1);
    expect(counts.replyDay).toBe(1);
  });

  it('is inert when the gate is disabled', () => {
    const { gate } = makeGate({ enabled: false, perDay: 0 });
    expect(gate.admit(admitInput()).decision).toBe('allow');
  });

  it('applies the warm-up curve to the effective daily budget for a new number', () => {
    const { store, gate } = makeGate({ perDay: 100, warmupEnabled: true, warmupDays: 10, warmupStartFraction: 0.1 });
    store.noteAccountSeen('baileys:default', T0);
    // Day 0: effective budget floor(100 * 0.1) = 10.
    for (let i = 0; i < 10; i++) gate.recordDispatch(admitInput({ intentKey: `w${i}` }));
    expect(gate.admit(admitInput({ intentKey: 'w10' })).decision).toBe('hold');
    const health = gate.health('baileys:default', T0);
    expect(health.warmupDay).toBe(0);
    expect(health.effectivePerDay).toBe(10);
    // Day 10: full budget.
    expect(gate.health('baileys:default', T0 + 10 * DAY).effectivePerDay).toBe(100);
  });

  it('refuses cold outreach without prior inbound or opt-in, with a recorded reason', () => {
    const { gate } = makeGate({ allowColdOutreach: false }, { hasPriorInbound: () => false, hasOptIn: () => false });
    const refused = gate.admit(admitInput());
    expect(refused.decision).toBe('refuse');
    if (refused.decision === 'refuse') expect(refused.reason).toBe('outbound_ineligible_cold');
  });

  it('allows initiated sends to contacts with prior inbound or explicit opt-in', () => {
    const byInbound = makeGate({ allowColdOutreach: false }, { hasPriorInbound: () => true });
    expect(byInbound.gate.admit(admitInput()).decision).toBe('allow');
    const byOptIn = makeGate({ allowColdOutreach: false }, { hasPriorInbound: () => false, hasOptIn: () => true });
    expect(byOptIn.gate.admit(admitInput()).decision).toBe('allow');
    const coldAllowed = makeGate({ allowColdOutreach: true }, { hasPriorInbound: () => false });
    expect(coldAllowed.gate.admit(admitInput()).decision).toBe('allow');
  });

  it('auto-pauses proactive sends on an opt-out spike and resumes manually', () => {
    const emitted: string[] = [];
    const { gate } = makeGate({}, { emit: (event) => emitted.push(event) });
    gate.recordSignal({ accountKey: 'baileys:default', kind: 'opt_out', chatId: '201111111111@s.whatsapp.net', now: T0 });
    gate.recordSignal({ accountKey: 'baileys:default', kind: 'opt_out', chatId: '201222222222@s.whatsapp.net', now: T0 + MIN });
    expect(gate.health('baileys:default', T0 + MIN).paused).toBe(false);
    gate.recordSignal({ accountKey: 'baileys:default', kind: 'opt_out', chatId: '201333333333@s.whatsapp.net', now: T0 + 2 * MIN });
    const health = gate.health('baileys:default', T0 + 2 * MIN);
    expect(health.paused).toBe(true);
    expect(health.pauseReason).toBe('opt_out_spike');
    const held = gate.admit(admitInput({ now: T0 + 3 * MIN }));
    expect(held.decision).toBe('hold');
    if (held.decision === 'hold') expect(held.reason).toBe('outbound_paused');
    // Replies still flow while proactive sends are paused.
    expect(gate.admit(admitInput({ sendClass: 'reply' as const, now: T0 + 3 * MIN })).decision).toBe('allow');
    expect(emitted).toContain('outbound.paused');
    gate.resume('baileys:default', 'owner', T0 + 4 * MIN);
    expect(gate.health('baileys:default', T0 + 4 * MIN).paused).toBe(false);
    expect(gate.admit(admitInput({ now: T0 + 4 * MIN })).decision).toBe('allow');
    expect(emitted).toContain('outbound.resumed');
  });

  it('auto-pauses on repeated unexpected disconnects', () => {
    const { gate } = makeGate();
    for (let i = 0; i < 3; i++) {
      gate.recordSignal({ accountKey: 'baileys:default', kind: 'disconnect', now: T0 + i * MIN });
    }
    expect(gate.health('baileys:default', T0 + 3 * MIN).pauseReason).toBe('disconnect_spike');
  });

  it('auto-pauses when initiated chats stop replying (low reply rate)', () => {
    const { gate } = makeGate({ perDay: 100 });
    for (let i = 0; i < 4; i++) {
      gate.recordDispatch(admitInput({ intentKey: `lr${i}`, chatId: `20100000000${i}@s.whatsapp.net` }));
    }
    // No replies recorded: evaluating signals pauses proactive sends.
    gate.evaluateSignals('baileys:default', T0 + HOUR);
    expect(gate.health('baileys:default', T0 + HOUR).pauseReason).toBe('low_reply_rate');
  });

  it('does not pause on low reply rate when replies keep up', () => {
    const { gate } = makeGate({ perDay: 100 });
    for (let i = 0; i < 4; i++) {
      gate.recordDispatch(admitInput({ intentKey: `lr${i}`, chatId: `20100000000${i}@s.whatsapp.net` }));
    }
    gate.recordInboundReply('201000000000@s.whatsapp.net', T0 + MIN);
    gate.recordInboundReply('201000000001@s.whatsapp.net', T0 + MIN);
    gate.evaluateSignals('baileys:default', T0 + HOUR);
    expect(gate.health('baileys:default', T0 + HOUR).paused).toBe(false);
  });

  it('survives a store reopen without resetting windows or pause state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'outbound-budget-'));
    const path = join(dir, 'budget.db');
    try {
      const db1 = new Database(path);
      const store1 = new OutboundBudgetStore(db1);
      const gate1 = new OutboundGate({ store: store1, policy: () => policy() });
      gate1.recordDispatch(admitInput({ intentKey: 'persist-1' }));
      gate1.pause('baileys:default', 'manual', 'owner', T0);
      db1.close();
      const db2 = new Database(path);
      const store2 = new OutboundBudgetStore(db2);
      expect(store2.windowCounts('baileys:default', T0 + MIN).initiatedDay).toBe(1);
      expect(store2.pauseState('baileys:default')?.reason).toBe('manual');
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports remaining budget in the health read model', () => {
    const { gate } = makeGate({ perDay: 5, perHour: 4, perMinute: 2 });
    gate.recordDispatch(admitInput({ intentKey: 'h1' }));
    const health = gate.health('baileys:default', T0);
    expect(health.remainingDay).toBe(4);
    expect(health.remainingHour).toBe(3);
    expect(health.remainingMinute).toBe(1);
    expect(health.paused).toBe(false);
    expect(health.metaTierManagedExternally).toBe(false);
    expect(gate.health('meta:123', T0).metaTierManagedExternally).toBe(true);
  });

  it('records Meta sends without budget-gating them (Meta tiers govern)', () => {
    const { store, gate } = makeGate({ perDay: 0 });
    const meta = admitInput({ accountKey: 'meta:123', intentKey: 'm1' });
    expect(gate.admit(meta).decision).toBe('allow');
    gate.recordDispatch(meta);
    expect(store.windowCounts('meta:123', T0).initiatedDay).toBe(1);
  });
});

describe('#257 outbound gate in the send-intent layer', () => {
  const stores: MemoryStore[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  it('holds the (N+1)th initiated send with a recorded reason, then sends it after the window refills', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    memory.saveChat({ id: '201111111111@s.whatsapp.net', name: 'Lead', isGroup: false, unreadCount: 0, agentMode: 'autopilot' });
    memory.addMessage({
      id: 'in-1', chatId: '201111111111@s.whatsapp.net', sender: '201111111111@s.whatsapp.net',
      text: 'Hi', timestamp: T0 - MIN, isFromMe: false, type: 'text',
    });
    let calls = 0;
    const gate = new OutboundGate({
      store: memory.getOutboundBudgetStore(),
      policy: () => policy({ perDay: 2, perHour: 100, perMinute: 100, allowColdOutreach: false }),
      hasPriorInbound: (chatId) => memory.getMessages(chatId, 50).some((m) => !m.isFromMe),
    });
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: `native-${++calls}` }),
      outboundGate: gate,
    });
    expect((await service.sendText(initiatedInput(1))).intent.state).toBe('accepted');
    expect((await service.sendText(initiatedInput(2))).intent.state).toBe('accepted');
    const held = await service.sendText(initiatedInput(3));
    expect(held.intent.state).toBe('queued');
    expect(calls).toBe(2);
    const events = memory.getSendLedger().getEvents(held.intent.id);
    expect(events.some((e) => e.reason === 'outbound_budget_exceeded')).toBe(true);
    // The held send goes out once the rolling day window refills.
    const due = await service.dispatchDue(held.intent.nextAttemptAt + MIN);
    expect(due.some((r) => r.intent.id === held.intent.id && r.intent.state === 'accepted')).toBe(true);
    expect(calls).toBe(3);
  });

  it('fails a cold initiated send with the eligibility reason recorded', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const gate = new OutboundGate({
      store: memory.getOutboundBudgetStore(),
      policy: () => policy({ allowColdOutreach: false }),
      hasPriorInbound: () => false,
      now: () => T0,
    });
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'native-x' }),
      outboundGate: gate,
    });
    const refused = await service.sendText(initiatedInput(9));
    expect(refused.intent.state).toBe('failed');
    const events = memory.getSendLedger().getEvents(refused.intent.id);
    expect(events.some((e) => e.reason === 'outbound_ineligible_cold')).toBe(true);
  });

  it('pauses a Baileys campaign with recipients intact when the budget runs out', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    stores.push(memory);
    const now = Date.now();
    for (const [chatId, name] of [['201001112233@s.whatsapp.net', 'Ahmed'], ['201004445566@s.whatsapp.net', 'Mona']] as const) {
      memory.saveChat({ id: chatId, name, phoneNumber: chatId.replace(/@.*/, ''), unreadCount: 0, lastMessage: 'Interested', lastTimestamp: now - 1000, isGroup: false, agentMode: 'autopilot' });
      memory.addMessage({ id: `msg-${chatId}`, chatId, sender: chatId, senderName: name, text: 'Interested', timestamp: now - 1000, isFromMe: false, type: 'text' });
    }
    const gate = new OutboundGate({
      store: memory.getOutboundBudgetStore(),
      policy: () => policy({ perDay: 1, perHour: 100, perMinute: 100 }),
      hasPriorInbound: () => true,
    });
    const sent: string[] = [];
    const orchestrator = new BroadcastOrchestrator({
      store: memory.getBroadcastStore(),
      memoryStore: memory,
      composer: new BroadcastComposer({ brandName: 'Fable' }),
      whatsappClient: {
        getState: () => ({ state: 'connected', updatedAt: Date.now() }),
        sendMessage: async (chatId: string) => { sent.push(chatId); return { messageId: `wa-${sent.length}` }; },
        sendVoiceNote: async () => ({ messageId: 'wa-voice' }),
        sendRichMedia: async () => ({ messageId: 'wa-media' }),
      },
      defaultTransport: 'baileys',
      outboundGate: gate,
      sleep: async () => {},
    });
    const created = await orchestrator.createCampaign({
      name: 'Budget Promo', goal: 'Offer', approvalMode: 'autonomous',
      richContent: { kind: 'text', messageGoal: 'Offer' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);
    expect(sent).toHaveLength(1);
    expect(memory.getBroadcastStore().getCampaign(created.campaign.id)?.status).toBe('paused');
    const recipients = memory.getBroadcastStore().listRecipients(created.campaign.id);
    expect(recipients.filter((r) => r.status === 'approved')).toHaveLength(1);
    expect(memory.getOutboundBudgetStore().windowCounts('baileys:default', Date.now()).initiatedDay).toBe(1);
    // Opt-outs through the broadcast inbound path feed the auto-pause rule.
    orchestrator.onInboundMessage('201001112233@s.whatsapp.net', 'stop');
    orchestrator.onInboundMessage('201004445566@s.whatsapp.net', 'stop');
    orchestrator.onInboundMessage('201007778899@s.whatsapp.net', 'stop');
    expect(gate.health('baileys:default').pauseReason).toBe('opt_out_spike');
  });

  it('leaves dispatch byte-identical when no gate is configured', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'native-plain' }),
    });
    const sent = await service.sendText(initiatedInput(1));
    expect(sent.intent.state).toBe('accepted');
  });
});

describe('#257 outbound surfaces (settings, catalog, API, MCP)', () => {
  const stores: MemoryStore[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  it('validates outbound persona settings with bounded ranges', () => {
    expect(decodeAssistantSettings({ persona: { outboundGateEnabled: true, outboundPerDay: 500 } })).not.toBeNull();
    expect(decodeAssistantSettings({ persona: { outboundPerDay: -1 } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { outboundWarmupDays: 0 } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { outboundLowReplyRatePercent: 101 } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { outboundGateEnabled: 'yes' } })).toBeNull();
  });

  it('declares the outbound budget supported on Baileys and honestly tier-governed on Meta Cloud', async () => {
    const { supportsFeature, transportCapabilities } = await import('../src/transport/capabilities');
    expect(supportsFeature(transportCapabilities('baileys'), 'outbound-budget')).toBe(true);
    const meta = transportCapabilities('meta-cloud');
    expect(supportsFeature(meta, 'outbound-budget')).toBe(false);
    expect(meta.find((row) => row.feature === 'outbound-budget')?.reason).toContain('Meta');
  });

  it('registers the outbound lifecycle events in the catalog', () => {
    expect(CATALOG_EVENT_NAMES).toContain('budget.exhausted');
    expect(CATALOG_EVENT_NAMES).toContain('outbound.paused');
    expect(CATALOG_EVENT_NAMES).toContain('outbound.resumed');
    const emission = mapOutboundBudgetEvent('outbound.paused', { accountKey: 'baileys:default', reason: 'manual' });
    expect(emission.event).toBe('outbound.paused');
    expect(emission.data.accountKey).toBe('baileys:default');
  });

  it('serves number health and pause/resume over the API, and rides /api/status', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const server = createApiServer({
      memoryStore: memory,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      sse: new SSEBroadcaster(),
    });
    const health = await server.request('/api/outbound/health');
    expect(health.status).toBe(200);
    const outbound = outboundOf(await health.json());
    expect(outbound.enabled).toBe(false);
    expect(outbound.paused).toBe(false);
    expect(outbound.remainingDay).toBe(outbound.effectivePerDay);

    const paused = await server.request('/api/outbound/pause', { method: 'POST' });
    expect(paused.status).toBe(200);
    const pausedOutbound = outboundOf(await paused.json());
    expect(pausedOutbound.paused).toBe(true);
    expect(pausedOutbound.pauseReason).toBe('manual');

    const status = await server.request('/api/status');
    const statusOutbound = outboundOf(await status.json());
    expect(statusOutbound.paused).toBe(true);

    const resumed = await server.request('/api/outbound/resume', { method: 'POST' });
    expect(outboundOf(await resumed.json()).paused).toBe(false);
  });

  it('exposes health, pause and resume as MCP tools over the same durable state', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory);
    const sendIntents = new SendIntentService({ memoryStore: memory, sendText: async () => ({ messageId: 'mcp-test' }) });
    const ctx: McpToolContext = {
      memoryStore: memory,
      moderatorAgent,
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => sendIntents,
    };
    const healthTool = settingsTools.find((t) => t.name === 'whatsapp_get_outbound_health');
    const pauseTool = settingsTools.find((t) => t.name === 'whatsapp_pause_outbound');
    const resumeTool = settingsTools.find((t) => t.name === 'whatsapp_resume_outbound');
    if (!healthTool || !pauseTool || !resumeTool) throw new Error('Expected outbound MCP tools');
    expect(outboundOf(await pauseTool.handler({}, ctx)).paused).toBe(true);
    expect(outboundOf(await healthTool.handler({}, ctx)).pauseReason).toBe('manual');
    expect(outboundOf(await resumeTool.handler({}, ctx)).paused).toBe(false);
  });
});
