import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_BUSINESS_HOURS_CONFIG,
  evaluateBusinessHours,
  greetingButtonRoute,
  isBusinessHoursConfig,
  isSessionStart,
  planBusinessHours,
  resolveBusinessHoursConfig,
  type BusinessHoursConfig,
} from '../src/domain/business-hours';
import { runBusinessHoursLane } from '../src/agent/business-hours-lane';
import { planStandDown, summarizeAutomationDispatches } from '../src/agent/automation-standdown';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { ChatMessage } from '../src/domain/types';

// #906: business-hours customer lane. Hours are evaluated in the owner's
// zone, the out-of-hours notice goes out at most once per session window
// through the send ledger, greeting buttons route deterministically, and
// the #415 stand-down keeps the customer from being double-texted.

const CHAT = '201000000001@s.whatsapp.net';

function config(partial: Partial<BusinessHoursConfig> = {}): BusinessHoursConfig {
  return {
    ...DEFAULT_BUSINESS_HOURS_CONFIG,
    enabled: true,
    timeZone: 'Africa/Cairo',
    startHour: 9,
    endHour: 17,
    days: [0, 1, 2, 3, 4],
    ...partial,
  };
}

describe('business hours evaluation (#906)', () => {
  it('is open inside owner hours and closed outside, in the owner zone not UTC', () => {
    // 2026-12-28 is a Monday. Cairo is UTC+2 in winter.
    const monday10Cairo = Date.UTC(2026, 11, 28, 8, 0); // 10:00 Cairo
    const monday03Cairo = Date.UTC(2026, 11, 28, 1, 0); // 03:00 Cairo
    expect(evaluateBusinessHours(config(), monday10Cairo).open).toBe(true);
    expect(evaluateBusinessHours(config(), monday03Cairo).open).toBe(false);
    expect(evaluateBusinessHours(config(), monday10Cairo)).toMatchObject({ weekday: 1, hhmm: '10:00' });
  });

  it('closes on days the owner did not list', () => {
    // 2026-12-26 is a Saturday; 10:00 Cairo.
    const saturday10Cairo = Date.UTC(2026, 11, 26, 8, 0);
    expect(evaluateBusinessHours(config(), saturday10Cairo).open).toBe(false);
    expect(evaluateBusinessHours(config({ days: [6] }), saturday10Cairo).open).toBe(true);
  });

  it('evaluates across a DST spring-forward boundary in the owner zone', () => {
    // America/New_York springs forward 2026-03-08 02:00 -> 03:00 (EST -> EDT).
    const ny = config({ timeZone: 'America/New_York', days: [0, 1, 2, 3, 4, 5, 6] });
    // 2026-03-08T06:30Z = 01:30 EST (before the jump): closed.
    expect(evaluateBusinessHours(ny, Date.UTC(2026, 2, 8, 6, 30))).toMatchObject({ open: false, hhmm: '01:30' });
    // 2026-03-08T13:00Z = 09:00 EDT (after the jump): open at the start hour.
    expect(evaluateBusinessHours(ny, Date.UTC(2026, 2, 8, 13, 0))).toMatchObject({ open: true, hhmm: '09:00' });
    // The day before, 13:00Z was 08:00 EST: still closed. Same UTC instant,
    // different verdict — the zone offset, not the host clock, decides.
    expect(evaluateBusinessHours(ny, Date.UTC(2026, 2, 7, 13, 0))).toMatchObject({ open: false, hhmm: '08:00' });
  });

  it('evaluates across a DST fall-back boundary in the owner zone', () => {
    // America/New_York falls back 2026-11-01 02:00 EDT -> 01:00 EST.
    const ny = config({ timeZone: 'America/New_York', days: [0, 1, 2, 3, 4, 5, 6] });
    // 2026-11-01T14:00Z = 09:00 EST: open. The day before 14:00Z was 10:00 EDT: also open,
    // but 13:00Z flips from 09:00 EDT (open) to 08:00 EST (closed).
    expect(evaluateBusinessHours(ny, Date.UTC(2026, 9, 31, 13, 0))).toMatchObject({ open: true, hhmm: '09:00' });
    expect(evaluateBusinessHours(ny, Date.UTC(2026, 10, 1, 13, 0))).toMatchObject({ open: false, hhmm: '08:00' });
  });

  it('supports overnight hours wrapping past midnight, owned by the start day', () => {
    const night = config({ startHour: 22, endHour: 6, days: [5] }); // Friday nights
    // Friday 2026-12-25 23:00 Cairo = 21:00Z.
    expect(evaluateBusinessHours(night, Date.UTC(2026, 11, 25, 21, 0)).open).toBe(true);
    // Saturday 03:00 Cairo = Saturday 01:00Z: still Friday's shift.
    expect(evaluateBusinessHours(night, Date.UTC(2026, 11, 26, 1, 0)).open).toBe(true);
    // Saturday 23:00 Cairo: Saturday is not a listed start day.
    expect(evaluateBusinessHours(night, Date.UTC(2026, 11, 26, 21, 0)).open).toBe(false);
    // Friday 12:00 Cairo: between shifts.
    expect(evaluateBusinessHours(night, Date.UTC(2026, 11, 25, 10, 0)).open).toBe(false);
  });

  it('treats equal start and end hours as open all day on listed days', () => {
    const allDay = config({ startHour: 9, endHour: 9 });
    expect(evaluateBusinessHours(allDay, Date.UTC(2026, 11, 28, 1, 0)).open).toBe(true); // Mon 03:00 Cairo
    expect(evaluateBusinessHours(allDay, Date.UTC(2026, 11, 26, 8, 0)).open).toBe(false); // Saturday
  });
});

describe('business hours config validation (#906)', () => {
  it('accepts the default and rejects malformed configs fail-closed', () => {
    expect(isBusinessHoursConfig(DEFAULT_BUSINESS_HOURS_CONFIG)).toBe(true);
    expect(DEFAULT_BUSINESS_HOURS_CONFIG.enabled).toBe(false);
    expect(isBusinessHoursConfig({ ...config(), timeZone: 'Not/AZone' })).toBe(false);
    expect(isBusinessHoursConfig({ ...config(), startHour: 24 })).toBe(false);
    expect(isBusinessHoursConfig({ ...config(), days: [] })).toBe(false);
    expect(isBusinessHoursConfig({ ...config(), days: [1, 1] })).toBe(false);
    expect(isBusinessHoursConfig({ ...config(), sessionWindowMinutes: 5 })).toBe(false);
    expect(isBusinessHoursConfig({ ...config(), surprise: true })).toBe(false);
    expect(isBusinessHoursConfig({
      ...config(),
      greetingButtons: [
        { id: 'a', title: 'A', intent: 'general_faq' },
        { id: 'a', title: 'B', intent: 'general_faq' },
      ],
    })).toBe(false);
    expect(isBusinessHoursConfig({
      ...config(),
      greetingButtons: [{ id: 'a', title: 'A title longer than twenty', intent: 'general_faq' }],
    })).toBe(false);
    expect(isBusinessHoursConfig({
      ...config(),
      greetingButtons: [{ id: 'a', title: 'A', intent: 'make_coffee' }],
    })).toBe(false);
  });

  it('is a persona patch field, defaulting off when absent', () => {
    expect(isPersonaPatch({ businessHours: config() })).toBe(true);
    expect(isPersonaPatch({ businessHours: { enabled: true } })).toBe(false);
    expect(resolveBusinessHoursConfig({}).enabled).toBe(false);
    expect(resolveBusinessHoursConfig({ businessHours: config() }).enabled).toBe(true);
  });
});

describe('session window + lane plan (#906)', () => {
  it('a session starts on first contact or after the window gap', () => {
    const now = Date.UTC(2026, 11, 28, 8, 0);
    expect(isSessionStart(undefined, now, 1440)).toBe(true);
    expect(isSessionStart(now - 60_000, now, 1440)).toBe(false);
    expect(isSessionStart(now - 1440 * 60_000, now, 1440)).toBe(true);
    expect(isSessionStart(now - 1439 * 60_000, now, 1440)).toBe(false);
  });

  it('flag off plans nothing: current behavior is unchanged', () => {
    const plan = planBusinessHours({
      config: config({ enabled: false }),
      nowMs: Date.UTC(2026, 11, 28, 1, 0),
      lastInboundAt: undefined,
    });
    expect(plan).toEqual({ kind: 'none', reason: 'disabled' });
  });

  it('out of hours at session start plans the notice; mid-session plans nothing', () => {
    const now = Date.UTC(2026, 11, 28, 1, 0); // Mon 03:00 Cairo
    const plan = planBusinessHours({ config: config(), nowMs: now, lastInboundAt: undefined });
    expect(plan.kind).toBe('out_of_hours_notice');
    if (plan.kind === 'out_of_hours_notice') expect(plan.text.length).toBeGreaterThan(0);
    expect(planBusinessHours({ config: config(), nowMs: now, lastInboundAt: now - 60_000 }))
      .toEqual({ kind: 'none', reason: 'not_session_start' });
  });

  it('in hours at session start plans the greeting with buttons when enabled', () => {
    const now = Date.UTC(2026, 11, 28, 8, 0); // Mon 10:00 Cairo
    const plan = planBusinessHours({ config: config(), nowMs: now, lastInboundAt: undefined });
    expect(plan.kind).toBe('greeting');
    if (plan.kind === 'greeting') {
      expect(plan.buttons.length).toBeGreaterThan(0);
      expect(plan.buttons.length).toBeLessThanOrEqual(3);
    }
    expect(planBusinessHours({
      config: config({ greetingEnabled: false }), nowMs: now, lastInboundAt: undefined,
    })).toEqual({ kind: 'none', reason: 'open_greeting_off' });
  });

  it('greeting buttons route deterministically by wire id, no model call', () => {
    const cfg = config();
    for (const button of cfg.greetingButtons) {
      expect(greetingButtonRoute(`greeting:${button.id}`, cfg)).toEqual(button);
    }
    expect(greetingButtonRoute('greeting:nope', cfg)).toBeUndefined();
    expect(greetingButtonRoute('slot:abc', cfg)).toBeUndefined();
    expect(greetingButtonRoute(undefined, cfg)).toBeUndefined();
  });
});

function laneHarness(cfg: BusinessHoursConfig) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  const sentTexts: Array<{ chatId: string; text: string }> = [];
  const sentInteractive: Array<{ chatId: string; text: string }> = [];
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async (chatId, text) => {
      sentTexts.push({ chatId, text });
      return { messageId: `sent-${sentTexts.length}` };
    },
  });
  const run = (partial: Partial<Parameters<typeof runBusinessHoursLane>[1]> = {}) =>
    runBusinessHoursLane(
      {
        config: () => cfg,
        sendText: (input) => sendIntents.sendText(input),
        sendInteractive: (input) => sendIntents.sendInteractive(input),
        policyRevision: () => 1,
      },
      {
        chatId: CHAT,
        messageId: 'msg-1',
        messageTimestamp: Date.UTC(2026, 11, 28, 1, 0),
        lastInboundAt: undefined,
        agentMode: 'autopilot',
        isGroup: false,
        hasInteractiveSelection: false,
        automationDisposition: 'none',
        ...partial,
      },
    );
  return { memoryStore, sentTexts, sentInteractive, run };
}

describe('business hours lane execution (#906)', () => {
  it('sends the out-of-hours notice at most once per session window (ledger dedup)', async () => {
    const h = laneHarness(config());
    const first = await h.run();
    expect(first?.disposition).toBe('dispatched');
    expect(h.sentTexts).toHaveLength(1);
    // Same session-start message re-driven (retry/restart): the ledger key
    // dedupes, so no second notice reaches the customer.
    const retry = await h.run();
    expect(retry?.disposition).toBe('dispatched');
    expect(h.sentTexts).toHaveLength(1);
    // A follow-up minutes later is mid-session: no notice at all.
    const followUp = await h.run({
      messageId: 'msg-2',
      messageTimestamp: Date.UTC(2026, 11, 28, 1, 5),
      lastInboundAt: Date.UTC(2026, 11, 28, 1, 0),
    });
    expect(followUp).toBeUndefined();
    expect(h.sentTexts).toHaveLength(1);
  });

  it('flag off sends nothing', async () => {
    const h = laneHarness(config({ enabled: false }));
    expect(await h.run()).toBeUndefined();
    expect(h.sentTexts).toHaveLength(0);
    expect(h.sentInteractive).toHaveLength(0);
  });

  it('stands down when an automation already replied: never double-texts', async () => {
    const h = laneHarness(config());
    expect(await h.run({ automationDisposition: 'dispatched' })).toBeUndefined();
    expect(await h.run({ automationDisposition: 'unknown' })).toBeUndefined();
    expect(h.sentTexts).toHaveLength(0);
  });

  it('skips groups, human/copilot chats, and interactive taps', async () => {
    const h = laneHarness(config());
    expect(await h.run({ isGroup: true })).toBeUndefined();
    expect(await h.run({ agentMode: 'human' })).toBeUndefined();
    expect(await h.run({ agentMode: 'copilot' })).toBeUndefined();
    expect(await h.run({ hasInteractiveSelection: true })).toBeUndefined();
    expect(h.sentTexts).toHaveLength(0);
  });

  it('sends the in-hours greeting with its buttons through the ledger', async () => {
    const h = laneHarness(config());
    const dispatch = await h.run({ messageTimestamp: Date.UTC(2026, 11, 28, 8, 0) });
    expect(dispatch?.disposition).toBe('dispatched');
    // No native interactive transport in this harness, so the ledger
    // delivers the numbered-text fallback carrying every button title.
    expect(h.sentTexts).toHaveLength(1);
    for (const button of config().greetingButtons) {
      expect(h.sentTexts[0]?.text).toContain(button.title);
    }
  });

  it('a dispatched notice stands the moderator down via the #415 signal', async () => {
    const h = laneHarness(config());
    const dispatch = await h.run();
    expect(dispatch).toBeDefined();
    const signal = summarizeAutomationDispatches(dispatch ? [dispatch] : []);
    expect(signal.disposition).toBe('dispatched');
    const message: ChatMessage = {
      id: 'msg-1', chatId: CHAT, sender: CHAT, text: 'السعر كام؟',
      timestamp: Date.UTC(2026, 11, 28, 1, 0), isFromMe: false, type: 'text',
    };
    const plan = planStandDown(message, {
      decision: {
        action: 'reply', intent: 'general_faq', replyText: 'السعر ١٠٠',
        reasoning: 'faq', confidence: 1, simulatedDelayMs: 0,
      },
      shouldSendImmediately: true,
    }, signal, Date.UTC(2026, 11, 28, 1, 0));
    // The autopilot answer is held as a draft, not sent after the notice.
    expect(plan.kind).toBe('draft');
  });
});

describe('greeting button tap routing in the moderator (#906)', () => {
  it('the team button hands off deterministically with no model call', async () => {
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { llmProviderFromGeminiStub } = await import('./helpers/fake-llm-provider');
    const memory = new MemoryStore({ dbPath: ':memory:' });
    let modelCalls = 0;
    const gemini = llmProviderFromGeminiStub({
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'x', reasoning: 'r', confidence: 0.9 }) };
      },
    });
    const agent = new ModeratorAgent(gemini, memory, {
      brandId: 'default',
      persona: { language: 'ar-EG', businessHours: config() },
    });
    memory.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const message: ChatMessage = {
      id: 'tap-1', chatId: CHAT, sender: CHAT, text: 'التحدث مع الفريق',
      timestamp: Date.UTC(2026, 11, 28, 8, 5), isFromMe: false, type: 'text',
      interactiveSelection: {
        status: 'matched', tapKind: 'button_reply', selectedId: 'greeting:human',
        selectedTitle: 'التحدث مع الفريق', promptMessageId: 'greet-1', promptIntentId: 'intent-1',
      },
    };
    memory.addMessage(message);
    const result = await agent.processInboundMessage(message);
    expect(result.decision.action).toBe('human');
    expect(result.decision.intent).toBe('interactive_selection');
    expect(result.shouldSendImmediately).toBe(false);
    expect(modelCalls).toBe(0);
    expect(memory.getChat(CHAT)?.agentMode).toBe('human');
    memory.close();
  });
});
