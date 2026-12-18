import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { CeoExecutiveSettingsStore, type CeoFollowUpThread } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { ConflictMediator } from '../../src/agent/team-coordinator/executive/conflict-mediator';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { decideWhen } from '../../src/agent/team-coordinator/executive/mediation-timing';
import { readSchemaVersions } from '../../src/persistence/sqlite/migrations';
import { registerCeoExecutiveSettingsRoutes } from '../../src/server/team-coordinator-executive-routes';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #295 part 1: before any model call, rules decide whether a "waiting on a colleague" reply needs the
// mediator now, later, or not at all, and the decision is recorded.
const NOW = Date.UTC(2026, 11, 12, 10, 0);
const MINUTE = 60_000;
const at = (hour: number) => Date.UTC(2026, 11, 12, hour);

function peerThread(patch: Partial<CeoFollowUpThread> = {}): CeoFollowUpThread {
  return {
    id: patch.id ?? 'th-peer',
    chatId: 'peer@s.whatsapp.net', taskKey: 'k', employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: 'ceo@s.whatsapp.net',
    status: 'active', state: 'pending', etaAt: null, nudgeCount: 0, nextNudgeAt: null, snoozedUntil: null, blockerReason: null,
    waitingOnMemberId: null, lastEmployeeReplyAt: null, checkInSentAt: null, missedCommitments: 0, deliveryFailureCount: 0,
    lastDeliveryError: null, completedAt: null, ceoAckAt: null, createdAt: NOW - 60 * MINUTE, updatedAt: NOW - 60 * MINUTE, ...patch,
  };
}

describe('decideWhen (#295)', () => {
  const base = { now: NOW, waitingSince: NOW, taskStartedAt: NOW - 60 * MINUTE, minWaitMinutes: 0, circular: false };

  it('intervenes now when nothing says the colleague is on it', () => {
    expect(decideWhen({ ...base, peerThread: undefined })).toEqual({ kind: 'intervene_now', reason: 'no_peer_commitment' });
    expect(decideWhen({ ...base, peerThread: peerThread() })).toEqual({ kind: 'intervene_now', reason: 'no_peer_commitment' });
  });

  it('waits for a time the colleague committed to that has not passed', () => {
    expect(decideWhen({ ...base, peerThread: peerThread({ state: 'eta_committed', etaAt: NOW + 90 * MINUTE }) }))
      .toEqual({ kind: 'wait', until: NOW + 90 * MINUTE, reason: 'peer_eta' });
  });

  it('intervenes once that time has passed', () => {
    expect(decideWhen({ ...base, peerThread: peerThread({ state: 'eta_committed', etaAt: NOW - MINUTE }) }))
      .toEqual({ kind: 'intervene_now', reason: 'peer_eta_passed' });
  });

  it('waits while the colleague is away (sick or snoozed)', () => {
    expect(decideWhen({ ...base, peerThread: peerThread({ state: 'sick_snoozed', snoozedUntil: NOW + 3 * 60 * MINUTE }) }))
      .toEqual({ kind: 'wait', until: NOW + 3 * 60 * MINUTE, reason: 'peer_away' });
  });

  it('steps in when the colleague\'s own task is done, so their messages can show what they delivered', () => {
    expect(decideWhen({ ...base, minWaitMinutes: 60, peerThread: peerThread({ status: 'completed', state: 'completed', updatedAt: NOW - MINUTE }) }))
      .toEqual({ kind: 'intervene_now', reason: 'peer_done' });
  });

  it('ignores a colleague\'s task that was done before this one started', () => {
    expect(decideWhen({ ...base, minWaitMinutes: 60, peerThread: peerThread({ status: 'completed', state: 'completed', updatedAt: NOW - 7 * 24 * 60 * MINUTE }) }))
      .toEqual({ kind: 'wait', until: NOW + 60 * MINUTE, reason: 'too_recent' });
  });

  it('treats only a sick or away colleague as away, never a snoozed reminder', () => {
    expect(decideWhen({ ...base, peerThread: peerThread({ state: 'pending', snoozedUntil: NOW + 72 * 60 * MINUTE }) }))
      .toEqual({ kind: 'intervene_now', reason: 'no_peer_commitment' });
  });

  it('waits out the minimum wait the owner set', () => {
    expect(decideWhen({ ...base, waitingSince: NOW - 2 * MINUTE, minWaitMinutes: 10, peerThread: undefined }))
      .toEqual({ kind: 'wait', until: NOW + 8 * MINUTE, reason: 'too_recent' });
  });

  it('waits for the colleague\'s working hours to start', () => {
    // 22:30 with a 9 to 17 day: the next start is 10 h 30 min away.
    expect(decideWhen({ ...base, peerThread: undefined, peerClock: { hour: 22, minute: 30, workStartHour: 9, workEndHour: 17 } }))
      .toEqual({ kind: 'wait', until: NOW + (10 * 60 + 30) * MINUTE, reason: 'peer_off_hours' });
    expect(decideWhen({ ...base, peerThread: undefined, peerClock: { hour: 11, minute: 0, workStartHour: 9, workEndHour: 17 } }))
      .toEqual({ kind: 'intervene_now', reason: 'no_peer_commitment' });
  });

  it('intervenes at once on a circular wait, whatever else holds', () => {
    expect(decideWhen({ ...base, circular: true, minWaitMinutes: 60, peerThread: peerThread({ state: 'eta_committed', etaAt: NOW + 90 * MINUTE }) }))
      .toEqual({ kind: 'intervene_now', reason: 'circular_wait' });
  });
});

describe('ConflictMediator records when it steps in (#295)', () => {
  const EMPLOYEE = '201111104875@s.whatsapp.net';
  const PEER = '201222222222@s.whatsapp.net';
  const CEO = '201092677269@s.whatsapp.net';

  function fixture(peer: (store: CeoExecutiveSettingsStore) => void, now: () => number = () => NOW) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', timeZone: 'UTC' });
    store.upsertRosterMember({ name: 'قسورة', role: 'Backend', phone: '+201111104875' });
    store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222' });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'تنفيذ اللاندينج', ceoChatId: CEO }, NOW);
    peer(store);
    const sent: Array<{ chatId: string; text: string }> = [];
    let modelCalls = 0;
    const prompts: string[] = [];
    let release: (() => void) | undefined;
    let gate: Promise<void> = Promise.resolve();
    const hold = () => { gate = new Promise((resolve) => { release = resolve; }); };
    const mediator = new ConflictMediator({
      store,
      memoryStore: {
        getMessages: () => [],
        getMessage: (chatId: string, id: string) => chatId === EMPLOYEE && id === 'msg-1'
          ? { id: 'msg-1', chatId: EMPLOYEE, sender: EMPLOYEE, text: 'مستني التصميم من سارة', timestamp: NOW, isFromMe: false, type: 'text' as const }
          : undefined,
        saveDraft: () => {},
        getDraft: () => undefined,
      },
      provider: llmProviderFromGeminiStub({ generateContent: async (contents) => {
        modelCalls++;
        const part = contents[0]?.parts?.[0];
        prompts.push(part && 'text' in part && typeof part.text === 'string' ? part.text : '');
        await gate;
        return { text: JSON.stringify({ outcome: 'escalate_to_ceo', summary: 'قسورة مستني التصميم', optionA: 'متابعة', optionB: 'إسناد' }) };
      } }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
      now,
    });
    const run = () => mediator.mediate({ thread, employeeMessageText: 'مستني التصميم من سارة', peerNameOrRole: 'سارة', sourceMessageId: 'msg-1' });
    return { store, sent, run, mediator, thread, prompts, hold, release: () => release?.(), modelCalls: () => modelCalls };
  }

  it('records a wait and sends nothing while the colleague has a time that has not passed', async () => {
    const f = fixture((store) => {
      store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, NOW);
      store.updateFollowUpThreadState(PEER, { state: 'eta_committed', etaAt: NOW + 90 * MINUTE }, NOW);
    });
    try {
      expect(await f.run()).toBeNull();
      expect(f.sent).toEqual([]);
      expect(f.modelCalls()).toBe(0);
      expect(f.store.listMediationDecisions(EMPLOYEE)).toEqual([expect.objectContaining({
        peerChatId: PEER, sourceMessageId: 'msg-1', decision: 'wait', reason: 'peer_eta', waitUntil: NOW + 90 * MINUTE, conflictId: null,
      })]);
    } finally {
      f.store.close();
    }
  });

  it('asks the model when the colleague\'s task is done, rather than deciding there is no conflict', async () => {
    const f = fixture((store) => {
      store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, NOW);
      store.updateFollowUpThreadState(PEER, { status: 'completed', state: 'completed' }, NOW);
    });
    try {
      // #295: stepping in asks the colleague for their side first, so nothing escalates yet.
      expect(await f.run()).toBeNull();
      expect(f.modelCalls()).toBe(1);
      expect(f.store.listMediationDecisions(EMPLOYEE).map((d) => [d.decision, d.reason])).toEqual([
        ['intervene_now', 'peer_done'], ['wait', 'peer_asked'],
      ]);
    } finally {
      f.store.close();
    }
  });

  it('steps in once a recorded wait is over, and only once', async () => {
    let clock = NOW;
    const f = fixture((store) => {
      store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, NOW);
      store.updateFollowUpThreadState(PEER, { state: 'eta_committed', etaAt: NOW + 90 * MINUTE }, NOW);
      store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, NOW);
    }, () => clock);
    try {
      expect(await f.run()).toBeNull();
      clock = NOW + 60 * MINUTE;
      expect(await f.mediator.resumeDueWaits()).toBe(0);
      clock = NOW + 91 * MINUTE;
      // #295: stepping in asks the colleague first, so the CEO hears that it is checking with them.
      expect(await f.mediator.resumeDueWaits()).toBe(1);
      expect(f.sent.map((message) => message.chatId)).toEqual([PEER, CEO]);
      expect(f.store.listMediationDecisions(EMPLOYEE).map((d) => [d.decision, d.reason])).toEqual([
        ['wait', 'peer_eta'], ['intervene_now', 'peer_eta_passed'], ['wait', 'peer_asked'],
      ]);
      expect(await f.mediator.resumeDueWaits()).toBe(0);
      // The question's window closes with no answer: now the escalation goes out, once.
      clock = NOW + 140 * MINUTE;
      expect(await f.mediator.resumeDueWaits()).toBe(1);
      expect(f.sent.map((message) => message.chatId)).toEqual([PEER, CEO, CEO]);
      expect(f.store.listConflicts().map((conflict) => conflict.status)).toEqual(['escalated_to_ceo']);
      // Nothing further goes out: the escalation happened once and the wait is closed.
      expect(await f.mediator.resumeDueWaits()).toBe(0);
      expect(f.sent).toHaveLength(3);
    } finally {
      f.store.close();
    }
  });

  it('drops a recorded wait once the employee is no longer blocked', async () => {
    let clock = NOW;
    const f = fixture((store) => {
      store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, NOW);
      store.updateFollowUpThreadState(PEER, { state: 'eta_committed', etaAt: NOW + 90 * MINUTE }, NOW);
      store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, NOW);
    }, () => clock);
    try {
      await f.run();
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: NOW + 30 * MINUTE }, NOW + MINUTE);
      clock = NOW + 91 * MINUTE;
      expect(await f.mediator.resumeDueWaits()).toBe(0);
      expect(f.sent).toEqual([]);
      expect(await f.mediator.resumeDueWaits()).toBe(0);
    } finally {
      f.store.close();
    }
  });

  it('escalates once when a resumed wait and a new message run at the same time', async () => {
    let clock = NOW;
    const f = fixture((store) => {
      store.updateSettings({ mediationMinWaitMinutes: 30 });
      store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, NOW);
    }, () => clock);
    try {
      await f.run();
      clock = NOW + 31 * MINUTE;
      f.hold();
      const resumed = f.mediator.resumeDueWaits();
      const live = f.mediator.mediate({ thread: f.thread, employeeMessageText: 'لسه مستني', peerNameOrRole: 'سارة', sourceMessageId: 'msg-2' });
      await Promise.resolve();
      f.release();
      await Promise.all([resumed, live]);
      // #295: the run asks the colleague once, and tells the CEO it is checking with them once.
      expect(f.sent.filter((m) => m.chatId === PEER)).toHaveLength(1);
      expect(f.sent.filter((m) => m.chatId === CEO)).toHaveLength(1);
      expect(f.store.listConflicts()).toHaveLength(0);
      // The escalation itself still happens once, when the window closes.
      clock = NOW + 31 * MINUTE + 46 * MINUTE;
      expect(await f.mediator.resumeDueWaits()).toBe(1);
      expect(f.store.listConflicts()).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it('gives the model the employee\'s own words when it resumes a wait', async () => {
    let clock = NOW;
    const f = fixture((store) => {
      store.updateSettings({ mediationMinWaitMinutes: 30 });
      store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, NOW);
    }, () => clock);
    try {
      await f.run();
      clock = NOW + 31 * MINUTE;
      await f.mediator.resumeDueWaits();
      expect(f.prompts.at(-1)).toContain('مستني التصميم من سارة');
    } finally {
      f.store.close();
    }
  });

  it('gives the first decision again when the same employee message comes back', async () => {
    const f = fixture(() => {});
    try {
      // #295: the first decision is now "ask the colleague", and a repeat gets that same decision.
      expect(await f.run()).toBeNull();
      expect(await f.run()).toBeNull();
      expect(f.modelCalls()).toBe(1);
      expect(f.store.listMediationDecisions(EMPLOYEE).map((d) => d.reason)).toEqual(['no_peer_commitment', 'peer_asked']);
      expect(f.store.listConflicts()).toHaveLength(0);
    } finally {
      f.store.close();
    }
  });

  it('never treats the employee as the colleague they wait on', async () => {
    const f = fixture(() => {});
    try {
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني الباك اند', peerNameOrRole: 'Backend', sourceMessageId: 'msg-self' });
      expect(f.store.listMediationDecisions(EMPLOYEE)).toEqual([expect.objectContaining({ peerChatId: null, sourceMessageId: 'msg-self' })]);
    } finally {
      f.store.close();
    }
  });

  it('times a wait on a colleague outside the roster by the name the employee gave', async () => {
    const f = fixture(() => {});
    f.store.updateSettings({ mediationMinWaitMinutes: 60 });
    try {
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني المحاسب', peerNameOrRole: 'المحاسب', sourceMessageId: 'a' });
      expect(f.store.openMediationWait(EMPLOYEE, { chatId: null, name: 'العميل' }, NOW - MINUTE)).toBeUndefined();
      expect(f.store.openMediationWait(EMPLOYEE, { chatId: null, name: 'المحاسب' }, NOW - MINUTE)).toMatchObject({ clockStart: NOW });
    } finally {
      f.store.close();
    }
  });

  it('steps in at once on a circular wait and ties the decision to the conflict', async () => {
    const f = fixture((store) => {
      store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, NOW);
      const employee = store.resolveRosterMember('قسورة');
      store.updateFollowUpThreadState(PEER, { state: 'eta_committed', etaAt: NOW + 90 * MINUTE, waitingOnMemberId: employee?.id ?? null }, NOW);
    });
    try {
      const conflict = await f.run();
      expect(conflict?.status).toBe('escalated_to_ceo');
      expect(f.sent.map((message) => message.chatId)).toEqual([CEO]);
      expect(f.store.listMediationDecisions(EMPLOYEE)).toEqual([expect.objectContaining({
        decision: 'intervene_now', reason: 'circular_wait', conflictId: conflict?.id,
      })]);
    } finally {
      f.store.close();
    }
  });

  it('counts the minimum wait from the first time the employee reported this wait', async () => {
    const f = fixture(() => {});
    f.store.updateSettings({ mediationMinWaitMinutes: 30 });
    try {
      expect(await f.run()).toBeNull();
      const [first] = f.store.listMediationDecisions(EMPLOYEE);
      expect(first).toMatchObject({ decision: 'wait', reason: 'too_recent', waitUntil: NOW + 30 * MINUTE });
    } finally {
      f.store.close();
    }
  });
});

describe('resuming recorded waits safely (#295)', () => {
  const EMPLOYEE = '201111104875@s.whatsapp.net';
  const PEER = '201222222222@s.whatsapp.net';
  const OTHER = '201333333333@s.whatsapp.net';
  const CEO = '201092677269@s.whatsapp.net';

  function setup(clock: { now: number }, autoFollowUpEnabled = true) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', timeZone: 'UTC', autoFollowUpEnabled, quietStartHour: 23, quietEndHour: 6 });
    store.upsertRosterMember({ name: 'قسورة', role: 'Backend', phone: '+201111104875' });
    store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222' });
    store.upsertRosterMember({ name: 'عمر', role: 'Copy', phone: '+201333333333' });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'تنفيذ اللاندينج', ceoChatId: CEO }, NOW - 60 * MINUTE);
    store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, NOW - 60 * MINUTE);
    store.updateFollowUpThreadState(PEER, { state: 'eta_committed', etaAt: NOW + 90 * MINUTE }, NOW);
    store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, NOW);
    const sent: Array<{ chatId: string; text: string }> = [];
    let failNext = false;
    const mediator = new ConflictMediator({
      store,
      memoryStore: {
        getMessages: () => [],
        getMessage: () => {
          if (failNext) { failNext = false; throw new Error('database is locked'); }
          return undefined;
        },
        saveDraft: () => {},
        getDraft: () => undefined,
      },
      provider: llmProviderFromGeminiStub({ generateContent: async () => {
        return { text: JSON.stringify({ outcome: 'escalate_to_ceo', summary: 'منتظر', optionA: 'متابعة', optionB: 'إسناد' }) };
      } }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
      now: () => clock.now,
    });
    const autopilot = new FollowUpAutopilot({
      store,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
      sendDirectMessage: async () => {},
      publishSse: () => {},
      now: () => clock.now,
      resumeMediations: () => mediator.resumeDueWaits(),
    });
    return { store, sent, mediator, autopilot, thread, failNext: () => { failNext = true; } };
  }

  it('closes the waits of the previous task when a new task starts', async () => {
    const clock = { now: NOW };
    const f = setup(clock);
    try {
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'old' });
      f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'مهمة جديدة', ceoChatId: CEO }, NOW + MINUTE);
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, NOW + 2 * MINUTE);
      clock.now = NOW + 91 * MINUTE;
      expect(await f.mediator.resumeDueWaits()).toBe(0);
      expect(f.sent).toEqual([]);
    } finally {
      f.store.close();
    }
  });

  it('closes a wait it resumed even when the colleague now resolves to another key', async () => {
    const clock = { now: NOW };
    const f = setup(clock);
    try {
      f.store.updateSettings({ mediationMinWaitMinutes: 30 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني نادر', peerNameOrRole: 'نادر', sourceMessageId: 'n1' });
      f.store.upsertRosterMember({ name: 'نادر', role: 'Video', phone: '+201444444444' });
      clock.now = NOW + 31 * MINUTE;
      await f.mediator.resumeDueWaits();
      expect(f.store.listDueMediationWaits(clock.now)).toEqual([]);
    } finally {
      f.store.close();
    }
  });

  it('closes the wait on the first colleague once the employee names another', async () => {
    const clock = { now: NOW };
    const f = setup(clock);
    try {
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 's1' });
      f.store.updateSettings({ mediationMinWaitMinutes: 30 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'سارة خلصت، مستني عمر', peerNameOrRole: 'عمر', sourceMessageId: 'o1' });
      const open = f.store.listMediationDecisions(EMPLOYEE).filter((d) => d.decision === 'wait' && d.closedAt === null);
      expect(open.map((d) => d.peerChatId)).toEqual([OTHER]);
    } finally {
      f.store.close();
    }
  });

  it('goes on to the next due wait when one fails, with the peer question off', async () => {
    const clock = { now: NOW };
    const f = setup(clock);
    try {
      // #295: this test is about the retry machinery, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });
      f.store.updateFollowUpThreadState(PEER, { state: 'pending', etaAt: null }, NOW);
      f.store.updateSettings({ mediationMinWaitMinutes: 30 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 's1' });
      const second = f.store.upsertFollowUpThread({ chatId: OTHER, employeeName: 'عمر', taskSummary: 'الكوبي', ceoChatId: CEO }, NOW - 60 * MINUTE);
      f.store.updateFollowUpThreadState(OTHER, { state: 'blocked' }, NOW);
      await f.mediator.mediate({ thread: second, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 's2' });
      clock.now = NOW + 31 * MINUTE;
      f.failNext();
      // The failed one is tried again after a pause; the other one runs.
      expect(await f.mediator.resumeDueWaits()).toBe(1);
      expect(f.sent.map((m) => m.chatId)).toEqual([CEO]);
      expect(f.store.listDueMediationWaits(clock.now + 15 * MINUTE)).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it('resumes nothing in quiet hours', async () => {
    const quiet = { now: NOW };
    const f = setup(quiet);
    try {
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 's1' });
      quiet.now = Date.UTC(2026, 11, 12, 23, 30);
      await f.autopilot.tick();
      expect(f.sent).toEqual([]);
    } finally {
      f.store.close();
    }
  });
});

describe('the minimum wait clock (#295)', () => {
  const EMPLOYEE = '201111104875@s.whatsapp.net';
  const CEO = '201092677269@s.whatsapp.net';

  function setup(clock: { now: number }, settings: { autoFollowUpEnabled?: boolean } = {}) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', timeZone: 'UTC', quietStartHour: 23, quietEndHour: 6,
      mediationMinWaitMinutes: 120, autoFollowUpEnabled: settings.autoFollowUpEnabled ?? true });
    store.upsertRosterMember({ name: 'قسورة', role: 'Backend', phone: '+201111104875' });
    store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222', workStartHour: 9, workEndHour: 17 });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'اللاندينج', ceoChatId: CEO }, at(7));
    store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, at(7));
    const sent: string[] = [];
    const prompts: string[] = [];
    const mediator = new ConflictMediator({
      store,
      memoryStore: {
        getMessages: () => [],
        getMessage: (_chatId: string, id: string) => id === 'first'
          ? { id, chatId: EMPLOYEE, sender: EMPLOYEE, text: 'مستني التصميم من سارة', timestamp: at(8), isFromMe: false, type: 'text' as const }
          : undefined,
        saveDraft: () => {},
        getDraft: () => undefined,
      },
      provider: llmProviderFromGeminiStub({ generateContent: async (contents) => {
        const part = contents[0]?.parts?.[0];
        prompts.push(part && 'text' in part && typeof part.text === 'string' ? part.text : '');
        return { text: JSON.stringify({ outcome: 'escalate_to_ceo', summary: 'منتظر', optionA: 'متابعة', optionB: 'إسناد' }) };
      } }),
      sendDirectMessage: async (chatId) => {
        sent.push(chatId);
      },
      publishSse: () => {},
      now: () => clock.now,
    });
    const autopilot = new FollowUpAutopilot({
      store,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
      sendDirectMessage: async () => {},
      publishSse: () => {},
      now: () => clock.now,
      resumeMediations: () => mediator.resumeDueWaits(),
    });
    return { store, sent, prompts, mediator, autopilot, thread };
  }

  it('starts the minimum wait when the colleague\'s day starts, and steps in once it has run, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the timing, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });

      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني التصميم من سارة', peerNameOrRole: 'سارة', sourceMessageId: 'first' });
      for (const hour of [9, 10, 11, 12]) {
        clock.now = at(hour);
        await f.mediator.resumeDueWaits();
      }
      expect(f.store.listMediationDecisions(EMPLOYEE).map((d) => [d.decision, d.reason, d.waitUntil])).toEqual([
        ['wait', 'peer_off_hours', at(9)],
        ['wait', 'too_recent', at(11)],
        ['intervene_now', 'no_peer_commitment', null],
      ]);
      expect(f.sent).toEqual([CEO]);
    } finally {
      f.store.close();
    }
  });

  it('keeps the employee\'s own words and a short message id across resumes', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني التصميم من سارة', peerNameOrRole: 'سارة', sourceMessageId: 'first' });
      for (const hour of [9, 11]) {
        clock.now = at(hour);
        await f.mediator.resumeDueWaits();
      }
      expect(f.prompts.at(-1)).toContain('مستني التصميم من سارة');
      for (const decision of f.store.listMediationDecisions(EMPLOYEE)) {
        expect(decision.originMessageId).toBe('first');
        expect(decision.sourceMessageId.split(':after-wait:').length).toBeLessThanOrEqual(2);
      }
    } finally {
      f.store.close();
    }
  });

  it('resumes waits outside quiet hours even with auto follow-up off, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock, { autoFollowUpEnabled: false });
    try {
      // #295: this test is about the retry machinery, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false, mediationMinWaitMinutes: 0 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني التصميم من سارة', peerNameOrRole: 'سارة', sourceMessageId: 'first' });
      clock.now = at(9);
      await f.autopilot.tick();
      expect(f.sent).toEqual([CEO]);
    } finally {
      f.store.close();
    }
  });

  it('leaves a wait open for the next tick when its run fails before deciding, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the retry machinery, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });
      f.store.updateSettings({ mediationMinWaitMinutes: 0 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني التصميم من سارة', peerNameOrRole: 'سارة', sourceMessageId: 'first' });
      clock.now = at(9);
      const broken = f.store.createConflict.bind(f.store);
      let failures = 1;
      f.store.createConflict = (input) => {
        if (failures-- > 0) throw new Error('database is locked');
        return broken(input);
      };
      await f.mediator.resumeDueWaits();
      clock.now += 15 * MINUTE;
      expect(f.store.listDueMediationWaits(clock.now)).toHaveLength(1);
      await f.mediator.resumeDueWaits();
      expect(f.sent).toEqual([CEO]);
      expect(f.store.listDueMediationWaits(clock.now)).toEqual([]);
    } finally {
      f.store.close();
    }
  });
});

describe('waits and replies that cross (#295)', () => {
  const EMPLOYEE = '201111104875@s.whatsapp.net';
  const PEER = '201222222222@s.whatsapp.net';
  const CEO = '201092677269@s.whatsapp.net';

  function setup(clock: { now: number }) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', timeZone: 'UTC', mediationMinWaitMinutes: 0 });
    store.upsertRosterMember({ name: 'قسورة', role: 'Backend', phone: '+201111104875' });
    store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222', workStartHour: 0, workEndHour: 0 });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'اللاندينج', ceoChatId: CEO }, at(7));
    store.updateFollowUpThreadState(EMPLOYEE, { state: 'blocked' }, at(7));
    store.upsertFollowUpThread({ chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO }, at(7));
    const sent: string[] = [];
    let release: (() => void) | undefined;
    let gate: Promise<void> = Promise.resolve();
    const mediator = new ConflictMediator({
      store,
      memoryStore: { getMessages: () => [], getMessage: () => undefined, saveDraft: () => {}, getDraft: () => undefined },
      provider: llmProviderFromGeminiStub({ generateContent: async () => {
        await gate;
        return { text: JSON.stringify({ outcome: 'escalate_to_ceo', summary: 'منتظر', optionA: 'متابعة', optionB: 'إسناد' }) };
      } }),
      sendDirectMessage: async (chatId) => { sent.push(chatId); },
      publishSse: () => {},
      now: () => clock.now,
    });
    const hold = () => { gate = new Promise((resolve) => { release = resolve; }); };
    return { store, sent, mediator, thread, hold, release: () => release?.() };
  }

  it('starts the clock when the colleague came back early from time away, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the timing, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });

      f.store.updateFollowUpThreadState(PEER, { state: 'sick_snoozed', snoozedUntil: at(20) }, at(8));
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'a' });
      f.store.updateFollowUpThreadState(PEER, { state: 'pending', snoozedUntil: null }, at(9));
      clock.now = at(10);
      const conflict = await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'لسه مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'b' });
      expect(conflict?.status).toBe('escalated_to_ceo');
    } finally {
      f.store.close();
    }
  });

  it('keeps a run when only the owner touched the employee\'s follow-up meanwhile, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the timing, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });

      f.hold();
      const run = f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'a' });
      await Promise.resolve();
      f.store.updateFollowUpThreadState(EMPLOYEE, { snoozedUntil: at(9) }, at(8) + MINUTE);
      f.release();
      expect((await run)?.status).toBe('escalated_to_ceo');
    } finally {
      f.store.close();
    }
  });

  it('holds a due wait while the owner has snoozed the employee\'s follow-up', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      f.store.updateSettings({ mediationMinWaitMinutes: 30 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'a' });
      f.store.updateFollowUpThreadState(EMPLOYEE, { snoozedUntil: at(12) }, at(8));
      clock.now = at(9);
      expect(await f.mediator.resumeDueWaits()).toBe(0);
      expect(f.store.listDueMediationWaits(at(9))).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it('tries a failing wait again later rather than on every tick, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the retry machinery, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });
      f.store.updateSettings({ mediationMinWaitMinutes: 30 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'a' });
      f.store.createConflict = () => { throw new Error('database is locked'); };
      clock.now = at(9);
      await f.mediator.resumeDueWaits();
      expect(f.store.listDueMediationWaits(at(9) + MINUTE)).toEqual([]);
      expect(f.store.listDueMediationWaits(at(9) + 15 * MINUTE)).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it('drops a run whose employee stopped waiting while the model answered', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      f.hold();
      const run = f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'a' });
      await Promise.resolve();
      f.store.updateFollowUpThreadState(EMPLOYEE, { status: 'completed', state: 'completed' }, at(8));
      f.release();
      expect(await run).toBeNull();
      expect(f.sent).toEqual([]);
      expect(f.store.listConflicts()).toEqual([]);
    } finally {
      f.store.close();
    }
  });

  it('keeps the colleague a wait was recorded on, though the roster changed, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the timing, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });

      f.store.updateSettings({ mediationMinWaitMinutes: 60 });
      await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني نادر', peerNameOrRole: 'نادر', sourceMessageId: 'n' });
      f.store.upsertRosterMember({ name: 'نادر', role: 'Video', phone: '+201444444444', workStartHour: 0, workEndHour: 0 });
      clock.now = at(9) + MINUTE;
      await f.mediator.resumeDueWaits();
      expect(f.sent).toEqual([CEO]);
    } finally {
      f.store.close();
    }
  });

  it('keeps a message that arrives while the same wait is being mediated, for the next tick, with the peer question off', async () => {
    const clock = { now: at(8) };
    const f = setup(clock);
    try {
      // #295: this test is about the timing, so the private question is off.
      f.store.updateSettings({ mediationAskPeer: false });

      f.hold();
      const first = f.mediator.mediate({ thread: f.thread, employeeMessageText: 'مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'a' });
      await Promise.resolve();
      expect(await f.mediator.mediate({ thread: f.thread, employeeMessageText: 'لسه مستني سارة', peerNameOrRole: 'سارة', sourceMessageId: 'b' })).toBeNull();
      expect(f.store.getMediationDecision(EMPLOYEE, 'b')).toMatchObject({ decision: 'wait', reason: 'mediation_running' });
      f.release();
      await first;
      // The first run stepped in, which ends the wait the second message queued.
      expect(f.store.listDueMediationWaits(at(9))).toEqual([]);
    } finally {
      f.store.close();
    }
  });
});

describe('executive schema 3 (#295)', () => {
  it('adds the mediation decisions table as migration 3', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      // Version 3 or later: #308 adds migration 4 on top.
      const executive = readSchemaVersions(Reflect.get(store, 'db')).find((entry) => entry.store === 'executive');
      expect(executive?.version).toBeGreaterThanOrEqual(3);
      expect(store.getSettings().mediationMinWaitMinutes).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe('mediation minimum wait setting (#295)', () => {
  it('saves whole minutes over the API and refuses anything else', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const app = new Hono();
      registerCeoExecutiveSettingsRoutes(app, () => true, store);
      const put = (body: unknown) => app.request('/api/team-coordinator/v1/executive/ceo-settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      for (const value of [-1, 2.5, 'ten', 24 * 60 + 1]) {
        const bad = await put({ mediationMinWaitMinutes: value });
        expect(bad.status).toBe(400);
        expect(await bad.json()).toEqual({ error: 'invalid_mediation_min_wait' });
      }
      expect(store.getSettings().updatedAt).toBe(0);
      const ok = await put({ mediationMinWaitMinutes: 45 });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ mediationMinWaitMinutes: 45 });
    } finally {
      store.close();
    }
  });
});

describe('a reply that is not a wait closes the recorded waits (#295)', () => {
  it('closes the waits when the employee reports a time of their own', async () => {
    const EMPLOYEE = '201111104875@s.whatsapp.net';
    const CEO = '201092677269@s.whatsapp.net';
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
      store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'تنفيذ اللاندينج', ceoChatId: CEO });
      store.recordMediationDecision({ threadChatId: EMPLOYEE, peer: { chatId: null, name: 'سارة' }, sourceMessageId: 'old',
        decision: 'wait', reason: 'too_recent', waitUntil: Date.now() + 60 * MINUTE, conflictId: null });
      const handler = new CeoCommandHandler({
        store,
        memoryStore: { getMessages: () => [], saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const, getChat: () => undefined, saveChat: () => {} },
        provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ intent: 'eta_committed', etaMinutesFromNow: 30 }) }) }),
        sendDirectMessage: async () => {},
        publishSse: () => {},
      });
      await handler.tryHandle({ id: 'm-2', chatId: EMPLOYEE, sender: EMPLOYEE, text: 'هخلص خلال نص ساعة', timestamp: Date.now(), isFromMe: false, type: 'text' });
      expect(store.listMediationDecisions(EMPLOYEE)).toEqual([expect.objectContaining({ sourceMessageId: 'old', closedAt: expect.any(Number) })]);
    } finally {
      store.close();
    }
  });
});

describe('the follow-up tick runs due mediations (#295)', () => {
  it('asks the mediator for due waits on every tick, and a failure there stops nothing', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ autoFollowUpEnabled: true, timeZone: 'UTC', quietStartHour: 23, quietEndHour: 6 });
    try {
      let calls = 0;
      const autopilot = new FollowUpAutopilot({
        store,
        memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
        sendDirectMessage: async () => {},
        publishSse: () => {},
        now: () => NOW,
        resumeMediations: async () => { calls++; throw new Error('model unavailable'); },
      });
      await autopilot.tick();
      await autopilot.tick();
      expect(calls).toBe(2);
    } finally {
      store.close();
    }
  });
});
