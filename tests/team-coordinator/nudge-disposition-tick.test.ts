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
    const threadId = f.store.getFollowUpThread(EMPLOYEE)?.id ?? '';
    f.store.updateFollowUpThreadState(EMPLOYEE, { status: 'completed', state: 'completed' }, NOW - 60_000);
    await f.autopilot.tick();

    expect(f.sent).toEqual([]);
    expect(f.store.getFollowUpThread(EMPLOYEE)?.nextNudgeAt ?? null).toBeNull();
    const [decision] = f.store.listFollowUpDispositions(threadId);
    expect(decision?.kind).toBe('withdraw');
    expect(decision?.reason).toContain('no longer active');
  });

  it('checks the nudge limit before recording send/revise and deduplicates (thread_id, due_at)', async () => {
    const f = setup();
    const threadId = f.store.getFollowUpThread(EMPLOYEE)?.id ?? '';
    f.store.updateFollowUpThreadState(EMPLOYEE, { nudgeCount: 2 }, NOW - 3 * 3_600_000);

    const result = await f.autopilot.tick();
    expect(result.escalated).toBe(1);
    expect(result.nudged).toBe(0);
    const decisions = f.store.listFollowUpDispositions(threadId);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.kind).toBe('withdraw');

    // Recording the exact same (thread_id, due_at) again is idempotent.
    f.store.recordFollowUpDisposition({
      threadId,
      dueAt: decisions[0]?.dueAt ?? NOW,
      kind: 'send',
      reason: 'duplicate',
    }, NOW + 1000);
    expect(f.store.listFollowUpDispositions(threadId)).toHaveLength(1);
  });

  it('includes blocker context in grouped nudges, honors custom nudgeBlocker templates, and blocks roster leaks', async () => {
    const f = setup({ state: 'blocked', blockerReason: 'مستني موافقة المدير' });
    f.store.upsertFollowUpThread({
      chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Budget review', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 500,
    }, NOW - 2 * 3_600_000);

    await f.autopilot.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.text).toContain('مستني موافقة المدير');

    // Custom nudgeBlocker override on a single revised thread.
    const fCustom = setup({ state: 'blocked', blockerReason: 'waiting on design' });
    fCustom.store.updateSettings({
      messageLocale: 'en',
      messageTemplates: { nudgeBlocker: 'Custom {name}: "{task}" blocked by {blocker}' },
    });
    await fCustom.autopilot.tick();
    expect(fCustom.sent[0]?.text).toBe('Custom Sara: "Q1 deck" blocked by waiting on design');

    // Roster leakage in blocker falls back to a standard nudge without leaking peer details.
    const fLeak = setup({ state: 'blocked', blockerReason: 'Call Khalid at +201112223334 who handles payroll secrets' });
    fLeak.store.upsertRosterMember({
      id: 'm-khalid', name: 'Khalid', role: 'Finance', phone: '201112223334',
      context: 'handles payroll secrets and bank tokens',
    });
    await fLeak.autopilot.tick();
    expect(fLeak.sent).toHaveLength(1);
    expect(fLeak.sent[0]?.text).not.toContain('201112223334');
    expect(fLeak.sent[0]?.text).not.toContain('payroll secrets');
  });

  it('preserves a concurrent reply ETA written while deliverToEmployee is awaiting send', async () => {
    const f = setup();
    const threadId = f.store.getFollowUpThread(EMPLOYEE)?.id ?? '';
    const committedEta = NOW + 2 * 3_600_000;
    const committedNextNudge = committedEta + 30 * 60_000;
    const autopilot = new FollowUpAutopilot({
      store: f.store,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const, getMessages: () => [] },
      sendDirectMessage: async () => {
        f.store.updateFollowUpThreadState(threadId, {
          state: 'eta_committed',
          etaAt: committedEta,
          nextNudgeAt: committedNextNudge,
        }, NOW + 500);
      },
      publishSse: () => {},
      now: () => NOW,
    });

    await autopilot.tick();
    const after = f.store.getFollowUpThread(threadId);
    expect(after?.etaAt).toBe(committedEta);
    expect(after?.nextNudgeAt).toBe(committedNextNudge);
  });
});

it('does not send a queued nudge after the task completed during another chat delivery', async () => {
  const f = setup();
  const second = '201000010289@s.whatsapp.net';
  const task = f.store.upsertFollowUpThread({
    chatId: second, employeeName: 'Rami', taskSummary: 'Review deck', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 500,
  }, NOW - 2 * 3_600_000);
  const sent: string[] = [];
  const autopilot = new FollowUpAutopilot({
    store: f.store,
    memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting', getMessages: () => [] },
    sendDirectMessage: async (chatId) => {
      sent.push(chatId);
      if (chatId === EMPLOYEE) {
        f.store.updateFollowUpThreadState(task.id, { status: 'completed', state: 'completed' }, NOW + 1);
      }
    },
    publishSse: () => {},
    now: () => NOW,
  });
  await autopilot.tick();
  expect(sent).toEqual([EMPLOYEE]);
  expect(f.store.getFollowUpThread(task.id)?.nextNudgeAt).toBeNull();
  expect(f.store.listFollowUpDispositions(task.id).map((row) => row.kind)).toEqual(['withdraw']);
});

it('does not overwrite a fresh ETA when an in-flight nudge fails', async () => {
  const f = setup();
  const etaAt = NOW + 2 * 3_600_000;
  const nextNudgeAt = etaAt + 30 * 60_000;
  const autopilot = new FollowUpAutopilot({
    store: f.store,
    memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting', getMessages: () => [] },
    sendDirectMessage: async () => {
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt, nextNudgeAt }, NOW + 1);
      throw new Error('synthetic send failure');
    },
    publishSse: () => {},
    now: () => NOW,
  });
  await autopilot.tick();
  expect(f.store.getFollowUpThread(EMPLOYEE)?.nextNudgeAt).toBe(nextNudgeAt);
});
