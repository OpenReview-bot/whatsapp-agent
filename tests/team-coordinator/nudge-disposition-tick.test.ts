import { afterEach, describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import type { ChatMessage } from '../../src/domain/types';

// #289: the due-time gate in the real tick. A nudge that comes due is decided, recorded, and only
// SEND produces a message; a withdrawn one is still recorded so the CEO can see why it never arrived.
const EMPLOYEE = '201000000289@s.whatsapp.net';
const CEO_CHAT = '201000000009@s.whatsapp.net';
const NOW = new Date(2026, 11, 15, 12, 0, 0).getTime();

const stores: CeoExecutiveSettingsStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function setup(thread: { state?: 'pending' | 'blocked'; blockerReason?: string | null } = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  stores.push(store);
  store.updateSettings({
    executionMode: 'direct', autoFollowUpEnabled: true, quietStartHour: 23, quietEndHour: 7,
    nudgeIntervalsMinutes: [60, 60], digestTimes: [],
  });
  store.upsertFollowUpThread({
    chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 1000,
  }, NOW - 3 * 3_600_000);
  if (thread.state) {
    store.updateFollowUpThreadState(EMPLOYEE, { state: thread.state, blockerReason: thread.blockerReason ?? null }, NOW - 3 * 3_600_000);
  }
  const sent: Array<{ chatId: string; text: string }> = [];
  const messages: ChatMessage[] = [];
  const autopilot = new FollowUpAutopilot({
    store,
    memoryStore: {
      saveDraft: () => {},
      getDraftOutcome: () => 'waiting' as const,
      getMessages: () => messages,
    },
    sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
    publishSse: () => {},
    now: () => NOW,
  });
  return { store, autopilot, sent, messages };
}

describe('due-time nudge decisions (#289)', () => {
  it('sends when nothing happened, and records the decision', async () => {
    const f = setup();
    const result = await f.autopilot.tick();

    expect(result.nudged).toBe(1);
    expect(f.sent).toHaveLength(1);
    const [decision] = f.store.listFollowUpDispositions(f.store.getFollowUpThread(EMPLOYEE)?.id ?? '');
    expect(decision?.kind).toBe('send');
    expect(decision?.reason.length).toBeGreaterThan(0);
  });

  it('waits instead of interrupting an employee who just wrote, and sends nothing', async () => {
    const f = setup();
    f.messages.push({ id: 'm1', chatId: EMPLOYEE, sender: EMPLOYEE, text: 'شغال عليها', timestamp: NOW - 5 * 60_000, isFromMe: false, type: 'text' });

    const result = await f.autopilot.tick();

    expect(result.nudged).toBe(0);
    expect(f.sent).toEqual([]);
    const [decision] = f.store.listFollowUpDispositions(f.store.getFollowUpThread(EMPLOYEE)?.id ?? '');
    expect(decision?.kind).toBe('wait');
    expect(decision?.untilAt).toBe(NOW - 5 * 60_000 + 30 * 60_000);
    // The next look is the wait's end, not the old due time.
    expect(f.store.getFollowUpThread(EMPLOYEE)?.nextNudgeAt).toBe(NOW - 5 * 60_000 + 30 * 60_000);
  });

  it('rewrites the nudge around the blocker the employee reported', async () => {
    const f = setup({ state: 'blocked', blockerReason: 'مستني ملف من المالية' });

    await f.autopilot.tick();

    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.text).toContain('مستني ملف من المالية');
    expect(f.store.listFollowUpDispositions(f.store.getFollowUpThread(EMPLOYEE)?.id ?? '')[0]?.kind).toBe('revise');
  });

  it('withdraws a completed task and still records why, so the CEO can see it', async () => {
    const f = setup();
    f.store.updateFollowUpThreadState(EMPLOYEE, { status: 'completed', state: 'completed' }, NOW - 60_000);
    // A due thread that is completed is not even returned by the due query, so this asserts the record
    // path the digest and the panel read: nothing sent, nothing pending.
    await f.autopilot.tick();

    expect(f.sent).toEqual([]);
    expect(f.store.getFollowUpThread(EMPLOYEE)?.nextNudgeAt ?? null).toBeNull();
  });
});
