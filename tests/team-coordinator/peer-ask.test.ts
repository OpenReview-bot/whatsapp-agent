import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { ConflictMediator, PEER_ASK_WINDOW_MINUTES } from '../../src/agent/team-coordinator/executive/conflict-mediator';
import type { AgentDraft } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #295: when the colleague has not been heard, the next step is one neutral private question to
// them, not an escalation that guesses their side.
const NOW = Date.UTC(2026, 11, 12, 10, 0);
const MINUTE = 60_000;
const EMPLOYEE = '201111104875@s.whatsapp.net';
const PEER = '201222222222@s.whatsapp.net';
const CEO = '201092677269@s.whatsapp.net';

const escalateWithBrief = JSON.stringify({
  outcome: 'escalate_to_ceo',
  summary: 'قسورة مستني التصميم من سارة',
  optionA: 'متابعة عاجلة',
  optionB: 'إسناد لغيره',
  brief: { coreDisagreement: 'التصميم مش جاهز', sideA: { needs: 'التسليم', constraint: 'الموعد' }, sideB: null, middleOption: null, confidence: 'medium' },
});

function fixture(options: { peerThread?: { state: 'blocked' | 'pending'; waitingOnMemberId: string | null }; employeeEta?: number | null; reply?: string } = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', timeZone: 'UTC' });
  store.upsertRosterMember({ name: 'قسورة', role: 'Backend', phone: '+201111104875' });
  store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222' });
  const thread = store.upsertFollowUpThread({
    chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'تنفيذ اللاندينج', ceoChatId: CEO, nextNudgeAt: NOW + 60 * MINUTE,
  }, NOW);
  if (!thread) throw new Error('thread not created');
  if (options.employeeEta !== undefined) {
    store.updateFollowUpThreadState(thread.id, { state: 'eta_committed', etaAt: options.employeeEta }, NOW);
  } else {
    // The command handler records the employee as blocked before it asks for mediation.
    store.updateFollowUpThreadState(thread.id, { state: 'blocked' }, NOW);
  }
  if (options.peerThread) {
    const peerThread = store.upsertFollowUpThread({
      chatId: PEER, employeeName: 'سارة', taskSummary: 'التصميم', ceoChatId: CEO,
    }, NOW - 30 * MINUTE);
    if (peerThread) store.updateFollowUpThreadState(peerThread.id, options.peerThread, NOW);
  }
  const sent: { chatId: string; text: string; logicalId: string }[] = [];
  const drafts: AgentDraft[] = [];
  let clock = NOW;
  const advance = (ms: number) => { clock += ms; };
  const mediator = new ConflictMediator({
    store,
    memoryStore: {
      getMessages: () => [],
      getMessage: () => undefined,
      saveDraft: (draft: AgentDraft) => { drafts.push(draft); },
      getDraft: (id: string) => drafts.find((draft) => draft.id === id),
    },
    provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: options.reply ?? escalateWithBrief }) }),
    sendDirectMessage: async (chatId, text, logicalId) => { sent.push({ chatId, text, logicalId }); },
    publishSse: () => {},
    now: () => clock,
  });
  const run = (sourceMessageId: string) => mediator.mediate({
    thread: store.getFollowUpThread(thread.id) ?? thread,
    employeeMessageText: 'مستني التصميم من سارة',
    peerNameOrRole: 'سارة',
    sourceMessageId,
  });
  return { store, sent, drafts, run, thread, mediator, advance };
}

describe('#295 the mediator asks the colleague before escalating', () => {
  it('asks the colleague privately and holds the escalation', async () => {
    const { store, sent, run, thread } = fixture();
    try {
      expect(await run('msg-1')).toBeNull();
      // The colleague is asked, and the CEO is told why nothing has arrived yet rather than left
      // waiting for the window to close in silence.
      expect(sent.map((message) => message.chatId)).toEqual([PEER, CEO]);
      expect(sent[1]?.text).toContain('سارة');
      // Neutral: it names the work, never the colleague who complained.
      expect(sent[0]?.text).toContain('تنفيذ اللاندينج');
      expect(sent[0]?.text).not.toContain('قسورة');
      // The wait is recorded, so the mediation comes back when the window closes.
      const decision = store.getMediationDecision(thread.chatId, 'msg-1:peer-ask');
      expect(decision?.decision).toBe('wait');
      expect(decision?.reason).toBe('peer_asked');
      expect(decision?.waitUntil).toBe(NOW + PEER_ASK_WINDOW_MINUTES * MINUTE);
    } finally {
      store.close();
    }
  });

  it('asks once per task, then escalates with whatever it has', async () => {
    const { store, sent, run } = fixture();
    try {
      await run('msg-1');
      await run('msg-2');
      expect(sent.filter((message) => message.chatId === PEER)).toHaveLength(1);
      expect(sent.some((message) => message.chatId === CEO)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('escalates at once on a circular wait, where the two sides are already known', async () => {
    const { store, sent, run } = fixture({ peerThread: { state: 'blocked', waitingOnMemberId: 'employee-backend' } });
    try {
      const employee = store.getRosterMemberByChatId(EMPLOYEE);
      const peerThread = store.getFollowUpThread(PEER);
      if (employee && peerThread) store.updateFollowUpThreadState(peerThread.id, { waitingOnMemberId: employee.id }, NOW);
      await run('msg-1');
      expect(sent.some((message) => message.chatId === PEER)).toBe(false);
      expect(sent.some((message) => message.chatId === CEO)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('escalates at once when the employee\'s own commitment has already passed', async () => {
    const { store, sent, run } = fixture({ employeeEta: NOW - MINUTE });
    try {
      await run('msg-1');
      expect(sent.some((message) => message.chatId === PEER)).toBe(false);
      expect(sent.some((message) => message.chatId === CEO)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('escalates without asking when the colleague\'s side is already in the brief', async () => {
    const { store, sent, run } = fixture({
      reply: JSON.stringify({
        outcome: 'escalate_to_ceo', summary: 'خلاف على الموعد', optionA: 'متابعة', optionB: 'إسناد',
        brief: {
          coreDisagreement: 'الموعد مش متفق عليه',
          sideA: { needs: 'التسليم بكرة', constraint: 'العميل' },
          sideB: { needs: 'وقت أطول', constraint: 'ضغط شغل' },
          middleOption: null, confidence: 'high',
        },
      }),
    });
    try {
      await run('msg-1');
      expect(sent.some((message) => message.chatId === PEER)).toBe(false);
      expect(sent.some((message) => message.chatId === CEO)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('escalates to the CEO once the window closes without an answer', async () => {
    const { store, sent, run, mediator, advance } = fixture();
    try {
      await run('msg-1');
      expect(sent.some((message) => message.chatId === CEO && message.text.includes('رد بـ A'))).toBe(false);
      // The recorded wait is due after the window, so the next pass escalates with what it has.
      advance(PEER_ASK_WINDOW_MINUTES * MINUTE);
      const due = store.listDueMediationWaits(NOW + PEER_ASK_WINDOW_MINUTES * MINUTE);
      expect(due.map((wait) => wait.reason)).toEqual(['peer_asked']);
      const resumed = await mediator.resumeDueWaits();
      expect(resumed).toBe(1);
      expect(sent.some((message) => message.chatId === CEO && message.text.includes('رد بـ A'))).toBe(true);
    } finally {
      store.close();
    }
  });

  it('keeps the question as a draft when the owner approves messages first', async () => {
    const { store, drafts, sent, run } = fixture();
    try {
      store.updateSettings({ executionMode: 'approval' });
      await run('msg-1');
      expect(sent.filter((message) => message.chatId === PEER)).toHaveLength(0);
      expect(drafts.some((draft) => draft.chatId === PEER)).toBe(true);
      expect(store.getMediationDecision(EMPLOYEE, 'msg-1:peer-ask')?.reason).toBe('peer_asked');
    } finally {
      store.close();
    }
  });
});
