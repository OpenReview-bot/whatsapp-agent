import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore, type CeoFollowUpThread, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import type { CatalogEmission } from '../../src/domain/event-catalog';
import type { AgentDraft, ChatMessage, ChatSummary } from '../../src/domain/types';

const CEO = '201092677269@s.whatsapp.net';
const SARA = '201111104875@s.whatsapp.net';
// 2026-12-06 10:05 local: outside the 22:00-08:00 quiet window used below.
const NOW = new Date(2026, 11, 6, 10, 5, 0).getTime();

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled'],
  dueAt: NOW + 86_400_000,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: null,
  verifier: 'ceo',
  criticality: 'normal',
  revision: 1,
  ...overrides,
});

function requireThread(thread: CeoFollowUpThread | undefined): CeoFollowUpThread {
  if (!thread) throw new Error('expected the store to return the thread');
  return thread;
}

function harness(contractOverrides: Partial<DelegationContract> = {}, settings: Record<string, unknown> = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({
    ceoPhone: '+201092677269',
    executionMode: 'direct',
    autoFollowUpEnabled: true,
    quietStartHour: 22,
    quietEndHour: 8,
    nudgeIntervalsMinutes: [60, 120, 180, 240],
    digestTimes: ['23:59'],
    ...settings,
  });
  const thread = requireThread(store.recordDirectDelegation({
    commandId: 'command:ceo:1', chatId: SARA, employeeName: 'Sara',
    taskSummary: 'Q1 deck', ceoChatId: CEO, contract: contract(contractOverrides),
  }, NOW - 3_600_000));

  const drafts: AgentDraft[] = [];
  const chats = new Map<string, ChatSummary>();
  const memory = {
    getMessages: (_chatId?: string): ChatMessage[] => [],
    saveDraft: (d: AgentDraft) => { drafts.push(d); },
    getDraftOutcome: () => 'waiting' as const,
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (c: ChatSummary) => { chats.set(c.id, c); },
  };
  const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
  const events: CatalogEmission[] = [];
  const autopilot = new FollowUpAutopilot({
    store,
    memoryStore: memory,
    sendDirectMessage: async (chatId, text, logicalId) => { sent.push({ chatId, text, logicalId }); },
    publishSse: () => {},
    emitCatalog: (emission) => { events.push(emission); },
    now: () => NOW,
  });
  return { store, thread, drafts, sent, events, autopilot };
}

describe('#304 criticality tightens follow-up behaviour', () => {
  it('escalates high work at half the nudge limit instead of nudging on', async () => {
    const high = harness({ criticality: 'high' });
    try {
      high.store.updateFollowUpThreadState(high.thread.id, { nudgeCount: 2, nextNudgeAt: NOW - 1_000 }, NOW - 500);
      const result = await high.autopilot.tick();
      expect(result.escalated).toBe(1);
      expect(result.nudged).toBe(0);
      expect(high.store.getFollowUpThread(high.thread.id)?.state).toBe('escalated');
      const escalated = high.events.find((event) => event.event === 'executive.task_escalated');
      expect(escalated?.data.cause).toBe('nudges_exhausted');
      expect(escalated?.data.criticality).toBe('high');
      // Metadata only: the catalog payload never carries contract text.
      expect(JSON.stringify(escalated)).not.toContain('final deck PDF');
    } finally {
      high.store.close();
    }

    const normal = harness();
    try {
      normal.store.updateFollowUpThreadState(normal.thread.id, { nudgeCount: 2, nextNudgeAt: NOW - 1_000 }, NOW - 500);
      const result = await normal.autopilot.tick();
      expect(result.nudged).toBe(1);
      expect(result.escalated).toBe(0);
    } finally {
      normal.store.close();
    }
  });

  it('gives high work a 30-minute check-in window before the CEO is told', async () => {
    const high = harness({ criticality: 'high' });
    try {
      high.store.updateFollowUpThreadState(high.thread.id, {
        state: 'eta_committed', etaAt: NOW - 3_600_000, checkInSentAt: NOW - 31 * 60_000,
        missedCommitments: 1, nextNudgeAt: null,
      }, NOW - 500);
      const result = await high.autopilot.tick();
      expect(result.escalated).toBe(1);
      expect(high.events.find((event) => event.event === 'executive.task_escalated')?.data.cause).toBe('check_in_unanswered');
    } finally {
      high.store.close();
    }

    const normal = harness();
    try {
      normal.store.updateFollowUpThreadState(normal.thread.id, {
        state: 'eta_committed', etaAt: NOW - 3_600_000, checkInSentAt: NOW - 31 * 60_000,
        missedCommitments: 1, nextNudgeAt: null,
      }, NOW - 500);
      const result = await normal.autopilot.tick();
      expect(result.escalated).toBe(0);
      expect(normal.store.getFollowUpThread(normal.thread.id)?.state).toBe('eta_committed');
    } finally {
      normal.store.close();
    }
  });

  it('allows high work one private check-in, then goes to the CEO', async () => {
    const high = harness({ criticality: 'high' });
    try {
      high.store.updateFollowUpThreadState(high.thread.id, {
        state: 'eta_committed', etaAt: NOW - 60_000, missedCommitments: 1, nextNudgeAt: NOW - 1_000,
      }, NOW - 500);
      const result = await high.autopilot.tick();
      expect(result.escalated).toBe(1);
      expect(high.sent.some((message) => message.chatId === SARA)).toBe(false);
      expect(high.events.find((event) => event.event === 'executive.task_escalated')?.data.cause).toBe('repeated_misses');
    } finally {
      high.store.close();
    }

    const normal = harness();
    try {
      normal.store.updateFollowUpThreadState(normal.thread.id, {
        state: 'eta_committed', etaAt: NOW - 60_000, missedCommitments: 1, nextNudgeAt: NOW - 1_000,
      }, NOW - 500);
      const result = await normal.autopilot.tick();
      expect(result.escalated).toBe(0);
      expect(normal.sent.some((message) => message.chatId === SARA)).toBe(true);
    } finally {
      normal.store.close();
    }
  });

  it('escalates at once when the contract deadline passes, even with no nudge due', async () => {
    const { store, thread, sent, events, autopilot } = harness({ dueAt: NOW - 1_000 });
    try {
      store.updateFollowUpThreadState(thread.id, { nudgeCount: 0, nextNudgeAt: NOW + 3_600_000 }, NOW - 500);
      const result = await autopilot.tick();
      expect(result.escalated).toBe(1);
      expect(store.getFollowUpThread(thread.id)?.state).toBe('escalated');
      const brief = sent.find((message) => message.chatId === CEO);
      expect(brief?.text).toContain('final deck PDF');
      expect(events.find((event) => event.event === 'executive.task_escalated')?.data.cause).toBe('contract_overdue');
      // One escalation only: the next tick leaves the escalated thread alone.
      const again = await autopilot.tick();
      expect(again.escalated).toBe(0);
    } finally {
      store.close();
    }
  });

  it('drafts task messages for approval when the contract requires CEO approval', async () => {
    const guarded = harness({ authority: 'needs_ceo_approval' });
    try {
      guarded.store.updateFollowUpThreadState(guarded.thread.id, { nudgeCount: 0, nextNudgeAt: NOW - 1_000 }, NOW - 500);
      const result = await guarded.autopilot.tick();
      expect(result.nudged).toBe(1);
      expect(guarded.sent.some((message) => message.chatId === SARA)).toBe(false);
      expect(guarded.drafts).toHaveLength(1);
      expect(guarded.drafts[0]?.chatId).toBe(SARA);
    } finally {
      guarded.store.close();
    }

    const open = harness();
    try {
      open.store.updateFollowUpThreadState(open.thread.id, { nudgeCount: 0, nextNudgeAt: NOW - 1_000 }, NOW - 500);
      await open.autopilot.tick();
      expect(open.sent.some((message) => message.chatId === SARA)).toBe(true);
      expect(open.drafts).toHaveLength(0);
    } finally {
      open.store.close();
    }
  });
});

const edit = (dueAt: number): Record<string, unknown> => ({
  deliverable: 'final deck PDF in the shared folder',
  doneWhen: ['all 12 slides filled'],
  dueAt,
  authority: 'decide_within_scope',
  scopeNotes: null,
  checkInEveryMinutes: null,
  verifier: 'ceo',
  criticality: 'normal',
});

describe('#304 an edited contract re-briefs the employee once per revision (AC4)', () => {

  it('sends one update briefing per revision and never repeats it', async () => {
    const { store, thread, sent, autopilot } = harness();
    try {
      store.updateFollowUpThreadState(thread.id, { nextNudgeAt: NOW + 3_600_000 }, NOW - 500);
      store.editDelegationContract(thread.id, edit(NOW + 172_800_000), 1, NOW - 400);

      await autopilot.tick();
      const briefings = sent.filter((message) => message.chatId === SARA && message.logicalId.startsWith('contract_briefing:'));
      expect(briefings).toHaveLength(1);
      expect(briefings[0]?.text).toContain('final deck PDF');

      await autopilot.tick();
      expect(sent.filter((message) => message.logicalId.startsWith('contract_briefing:'))).toHaveLength(1);

      store.editDelegationContract(thread.id, edit(NOW + 259_200_000), 2, NOW - 300);
      await autopilot.tick();
      const after = sent.filter((message) => message.logicalId.startsWith('contract_briefing:'));
      expect(after).toHaveLength(2);
      expect(after[0]?.logicalId).not.toBe(after[1]?.logicalId);
    } finally {
      store.close();
    }
  });

  it('drafts the update briefing in approval mode instead of sending it', async () => {
    const { store, thread, sent, drafts, autopilot } = harness({}, { executionMode: 'approval' });
    try {
      store.updateFollowUpThreadState(thread.id, { nextNudgeAt: NOW + 3_600_000 }, NOW - 500);
      store.editDelegationContract(thread.id, edit(NOW + 172_800_000), 1, NOW - 400);
      await autopilot.tick();
      expect(sent.some((message) => message.chatId === SARA)).toBe(false);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.proposedReply).toContain('final deck PDF');
      await autopilot.tick();
      expect(drafts).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('carries the contract fragment on the digest line', async () => {
    const { store, thread, sent, autopilot } = harness({}, { digestTimes: ['10:00'] });
    try {
      store.updateFollowUpThreadState(thread.id, { nextNudgeAt: NOW + 3_600_000 }, NOW - 500);
      const result = await autopilot.tick();
      expect(result.digestSent).toBe(true);
      const digest = sent.find((message) => message.chatId === CEO);
      expect(digest?.text).toContain('🎯');
      expect(digest?.text).toContain('final deck PDF');
      expect(digest?.text).toContain('rev 1');
    } finally {
      store.close();
    }
  });
});
