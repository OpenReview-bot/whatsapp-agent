import { afterEach, describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { CHECK_IN_WINDOW_MINUTES, FollowUpAutopilot, MAX_PRIVATE_CHECK_INS, NUDGE_RETRY_BACKOFF_MINUTES } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { EXECUTIVE_LOCALES, executiveMessages } from '../../src/agent/team-coordinator/executive/message-templates';
import type { ChatMessage } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #303: what the CEO hears comes from the thread record, and a missed commitment gets a private check-in first.
const EMPLOYEE = '201000000001@s.whatsapp.net';
const CEO_CHAT = '201000000009@s.whatsapp.net';
const TIME_ZONE = 'Africa/Cairo';
// 11:00 in Cairo on a weekday, inside working hours and away from quiet hours.
const ASSIGNED = Date.UTC(2026, 11, 7, 9, 0);
const minutes = (count: number) => count * 60_000;

const stores: CeoExecutiveSettingsStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(options: { executionMode?: 'direct' | 'approval'; workHours?: [number, number]; employeeTransportDown?: boolean } = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  stores.push(store);
  if (options.workHours) {
    store.upsertRosterMember({ name: 'Sara', role: 'design', phone: '+201000000001', workStartHour: options.workHours[0], workEndHour: options.workHours[1] });
  }
  store.updateSettings({
    executionMode: options.executionMode ?? 'direct', autoFollowUpEnabled: true, quietStartHour: 23, quietEndHour: 7,
    nudgeIntervalsMinutes: [60, 60, 60], digestTimes: [], timeZone: TIME_ZONE, messageLocale: 'en',
  });
  store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT }, ASSIGNED);
  let nowMs = ASSIGNED;
  let attempts = 0;
  const sent: Array<{ chatId: string; text: string }> = [];
  const autopilot = new FollowUpAutopilot({
    store,
    memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
    sendDirectMessage: async (chatId, text) => {
      if (options.employeeTransportDown && chatId === EMPLOYEE) { attempts++; throw new Error('socket down'); }
      sent.push({ chatId, text });
    },
    publishSse: () => {},
    now: () => nowMs,
  });
  const at = (offsetMinutes: number) => { nowMs = ASSIGNED + minutes(offsetMinutes); return nowMs; };
  const toCeo = () => sent.filter((m) => m.chatId === CEO_CHAT).map((m) => m.text);
  const toEmployee = () => sent.filter((m) => m.chatId === EMPLOYEE).map((m) => m.text);
  return { store, autopilot, at, toCeo, toEmployee, employeeAttempts: () => attempts };
}

/** Three nudges an hour apart, none answered. */
async function nudgeThreeTimes(f: ReturnType<typeof setup>) {
  for (const offset of [60, 120, 180]) {
    f.at(offset);
    await f.autopilot.tick();
  }
}

function employeeReply(text: string, at: number): ChatMessage {
  return { id: `m-${at}`, chatId: EMPLOYEE, sender: EMPLOYEE, text, timestamp: at, isFromMe: false, type: 'text' };
}

/** The reply path the CEO handler takes, with the model classifying the reply as given. */
async function reply(f: ReturnType<typeof setup>, at: number, classified: Record<string, unknown>) {
  const handler = new CeoCommandHandler({
    store: f.store,
    memoryStore: { getMessages: () => [], saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const, getChat: () => undefined, saveChat: () => {} },
    provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify(classified) }) }),
    sendDirectMessage: async () => {},
    publishSse: () => {},
  });
  const realNow = Date.now;
  Date.now = () => at;
  try {
    await handler.tryHandle(employeeReply('working on it', at));
  } finally {
    Date.now = realNow;
  }
}

describe('escalation facts and private check-in (#303)', () => {
  it('sends a private check-in, not an escalation, when a committed time passes after an earlier silence', async () => {
    const f = setup();
    await nudgeThreeTimes(f);
    await reply(f, f.at(190), { intent: 'eta_committed', etaMinutesFromNow: 60 });

    f.at(190 + 60 + 31);
    await f.autopilot.tick();
    expect(f.toCeo()).toEqual([]);
    expect(f.toEmployee()).toHaveLength(4);
    expect(f.toEmployee()[3]).toContain('Q1 deck');
  });

  it('escalates a missed commitment only after the check-in window, with the facts and no claim of silence', async () => {
    const f = setup();
    await nudgeThreeTimes(f);
    await reply(f, f.at(190), { intent: 'eta_committed', etaMinutesFromNow: 60 });
    f.at(281);
    await f.autopilot.tick();

    f.at(281 + CHECK_IN_WINDOW_MINUTES - 1);
    await f.autopilot.tick();
    expect(f.toCeo()).toEqual([]);

    f.at(281 + CHECK_IN_WINDOW_MINUTES);
    await f.autopilot.tick();
    const [brief] = f.toCeo();
    expect(brief).toContain('Q1 deck');
    expect(brief).toContain('15:10');
    expect(brief).toContain('15:41');
    expect(brief).toContain('Last reply: 14:10');
    expect(brief).not.toMatch(/not replied|did not reply|didn't answer/iu);
    expect(f.store.getFollowUpThread(EMPLOYEE)?.state).toBe('escalated');
  });

  it('holds the escalation when the employee answers the check-in', async () => {
    const f = setup();
    await reply(f, f.at(10), { intent: 'eta_committed', etaMinutesFromNow: 60 });
    f.at(101);
    await f.autopilot.tick();
    await reply(f, f.at(110), { intent: 'eta_committed', etaMinutesFromNow: 120 });

    f.at(110 + CHECK_IN_WINDOW_MINUTES + 5);
    await f.autopilot.tick();
    expect(f.toCeo()).toEqual([]);
    expect(f.store.getFollowUpThread(EMPLOYEE)?.state).toBe('eta_committed');
  });

  it('does not carry a reply to an earlier task into the brief for a new one', async () => {
    const f = setup();
    await reply(f, f.at(10), { intent: 'blocked', blockerReason: 'waiting on design' });
    f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q2 plan', ceoChatId: CEO_CHAT }, f.at(60));
    for (const offset of [120, 180, 240, 300]) {
      f.at(offset);
      await f.autopilot.tick();
    }
    // #289: the earlier blocked task is followed up again instead of going silent, so the CEO may get
    // more than one brief here; the new task's brief is the one that must not carry the old reply.
    const briefs = f.toCeo();
    const brief = briefs.find((message) => message.includes('Q2 plan'));
    expect(brief).toBeDefined();
    expect(brief).toContain('No reply since the task was sent at 12:00');
    expect(brief).not.toMatch(/Last reply|waiting on design/u);
  });

  it('says the employee never replied only when no reply is on record', async () => {
    const f = setup();
    await nudgeThreeTimes(f);
    f.at(240);
    await f.autopilot.tick();
    const [brief] = f.toCeo();
    expect(brief).toContain('3 reminders');
    expect(brief).toContain('No reply since the task was sent at 11:00');
    expect(brief).not.toContain('Last reply');
  });

  it('escalates when agreed times keep slipping, instead of checking in forever', async () => {
    const f = setup();
    let replyAt = 10;
    for (let miss = 1; miss <= MAX_PRIVATE_CHECK_INS + 1; miss++) {
      await reply(f, f.at(replyAt), { intent: 'eta_committed', etaMinutesFromNow: 30 });
      f.at(replyAt + 30 + 31);
      await f.autopilot.tick();
      replyAt += 70;
    }
    const [brief] = f.toCeo();
    expect(f.toEmployee()).toHaveLength(MAX_PRIVATE_CHECK_INS);
    expect(brief).toContain(`${MAX_PRIVATE_CHECK_INS + 1} times`);
    expect(brief).toContain('Q1 deck');
  });

  it('counts the check-in window in the employee\'s working hours only', async () => {
    const f = setup({ workHours: [9, 17] });
    // 16:00 Cairo: agreed 16:20, so the check-in goes out at 16:50.
    await reply(f, f.at(300), { intent: 'eta_committed', etaMinutesFromNow: 20 });
    f.at(350);
    await f.autopilot.tick();
    expect(f.toEmployee()).toHaveLength(1);

    // 09:05 next day: only 15 working minutes have passed.
    f.at(24 * 60 - 115);
    await f.autopilot.tick();
    expect(f.toCeo()).toEqual([]);

    // 09:55 next day: 10 minutes on day one plus 55 on day two.
    f.at(24 * 60 - 65);
    await f.autopilot.tick();
    expect(f.toCeo()).toHaveLength(1);
  });

  it('dates times in the brief that are not from today', async () => {
    const f = setup({ workHours: [9, 17] });
    await reply(f, f.at(300), { intent: 'eta_committed', etaMinutesFromNow: 20 });
    f.at(350);
    await f.autopilot.tick();
    f.at(24 * 60 - 65);
    await f.autopilot.tick();
    expect(f.toCeo()[0]).toContain('2026-12-07 16:20');
  });

  it('retries a failed check-in after the backoff, not on every round', async () => {
    const f = setup({ employeeTransportDown: true });
    await reply(f, f.at(10), { intent: 'eta_committed', etaMinutesFromNow: 30 });
    f.at(71);
    await f.autopilot.tick();
    f.at(76);
    await f.autopilot.tick();
    expect(f.employeeAttempts()).toBe(1);
    f.at(71 + NUDGE_RETRY_BACKOFF_MINUTES);
    await f.autopilot.tick();
    expect(f.employeeAttempts()).toBe(2);
  });

  it('keeps following up when the check-in answer gives no new time', async () => {
    const f = setup();
    await reply(f, f.at(10), { intent: 'eta_committed', etaMinutesFromNow: 30 });
    f.at(71);
    await f.autopilot.tick();
    await reply(f, f.at(80), { intent: 'general_update' });
    expect(f.store.getFollowUpThread(EMPLOYEE)?.nextNudgeAt).not.toBeNull();
  });

  it('tells the CEO when messages to the employee only waited as drafts', async () => {
    const f = setup({ executionMode: 'approval' });
    await nudgeThreeTimes(f);
    f.at(240);
    await f.autopilot.tick();
    expect(f.toCeo()[0]).toContain('waiting for approval');
  });

  it('asks about blockers in the last reminder instead of threatening to tell the CEO', () => {
    for (const locale of EXECUTIVE_LOCALES) {
      const text = executiveMessages(locale).nudge({ nudgeNumber: 3, employeeName: 'Sara', task: 'Q1 deck' });
      expect(text).not.toMatch(/CEO|المدير التنفيذي|أرفع|نرفع|سنرفع|بنرفع/u);
    }
  });
});
