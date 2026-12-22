import { describe, expect, it } from 'bun:test';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { ConflictMediator } from '../../src/agent/team-coordinator/executive/conflict-mediator';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import type { AgentDraft, ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

/**
 * #260 slice 4: the end-to-end team follow-up scenario on the unified executive path.
 * CEO commands -> three employees contacted -> replies reconciled -> conflict surfaced -> digest sent.
 */
const CEO = '201000000009@s.whatsapp.net';
const TEAM = [
  { name: 'علي', role: 'Sales', phone: '+201000000001', task: 'تقرير المبيعات' },
  { name: 'سارة', role: 'Design', phone: '+201000000002', task: 'تصميم الحملة' },
  { name: 'عمر', role: 'Ops', phone: '+201000000003', task: 'جدول الشحن' },
] as const;
const chatOf = (phone: string) => `${phone.slice(1)}@s.whatsapp.net`;
/** 09:00 UTC on a weekday, inside working hours; the digest slot is 10:00 UTC. */
const START = Date.UTC(2026, 11, 14, 9);

function memoryDouble() {
  const chats = new Map<string, ChatSummary>();
  const drafts: AgentDraft[] = [];
  const dossiers = new Map<string, ContactDossier>();
  return {
    drafts,
    getMessages: () => [] as ChatMessage[],
    saveDraft: (draft: AgentDraft) => { drafts.push(draft); },
    getDraftOutcome: () => 'waiting' as const,
    getDraft: (id: string) => drafts.find((draft) => draft.id === id),
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (dossier: ContactDossier) => { dossiers.set(dossier.chatId, dossier); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (chat: ChatSummary) => { chats.set(chat.id, chat); },
  };
}

/** One scripted model for the whole run: it answers by what the request is about. */
function scriptedModel(request: unknown): string {
  const prompt = JSON.stringify(request);
  for (const member of TEAM) {
    if (prompt.includes(`كلّم ${member.name}`)) {
      return JSON.stringify({ isExecutiveCommand: true, employeeName: member.name,
        messageToSend: `أهلاً ${member.name}، محتاجين ${member.task}.`, taskSummary: member.task });
    }
  }
  if (prompt.includes('هسلّم التقرير بكرة')) {
    return JSON.stringify({ intent: 'eta_committed', etaMinutesFromNow: 24 * 60, blockerReason: null,
      peerNameOrRole: null, ceoSummary: 'علي هيسلم التقرير بكرة', taskNews: true });
  }
  if (prompt.includes('مستنية جدول الشحن من عمر')) {
    return JSON.stringify({ intent: 'waiting_on_peer', etaMinutesFromNow: null, blockerReason: 'مستنية جدول الشحن',
      peerNameOrRole: 'عمر', ceoSummary: 'سارة مستنية جدول عمر', taskNews: true });
  }
  if (prompt.includes('خلصت نص الجدول')) {
    return JSON.stringify({ intent: 'progress', etaMinutesFromNow: null, blockerReason: null, peerNameOrRole: null,
      ceoSummary: 'عمر خلص نص الجدول', remainingWork: 'باقي النص التاني', taskNews: true });
  }
  if (prompt.includes('outcome')) {
    return JSON.stringify({ outcome: 'escalate_to_ceo', summary: 'سارة مستنية جدول الشحن من عمر قبل ما تبدأ',
      optionA: 'عمر يبعت النص اللي خلص النهارده', optionB: 'سارة تبدأ بجدول الشهر اللي فات' });
  }
  return JSON.stringify({ isExecutiveCommand: false });
}

describe('team follow-up scenario on the unified path (#260 slice 4)', () => {
  it('contacts three employees, reconciles their replies, surfaces the conflict and sends the digest', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.updateSettings({ ceoPhone: '+' + CEO.split('@')[0], executionMode: 'direct', autoFollowUpEnabled: true,
        timeZone: 'UTC', digestTimes: ['10:00'], nudgeIntervalsMinutes: [240, 480], mediationAskPeer: false });
      for (const member of TEAM) store.upsertRosterMember({ name: member.name, role: member.role, phone: member.phone });
      const memory = memoryDouble();
      const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
      const send = async (chatId: string, text: string, logicalId: string) => { sent.push({ chatId, text, logicalId }); };
      const provider = llmProviderFromGeminiStub({ generateContent: async (request) => ({ text: scriptedModel(request) }) });
      let clock = START;
      const mediator = new ConflictMediator({ store, memoryStore: memory, provider, sendDirectMessage: send,
        publishSse: () => {}, now: () => clock });
      const handler = new CeoCommandHandler({ store, memoryStore: memory, provider, sendDirectMessage: send,
        publishSse: () => {}, conflictMediator: mediator, now: () => clock });
      const message = (id: string, chatId: string, text: string): ChatMessage =>
        ({ id, chatId, sender: chatId, text, timestamp: clock, isFromMe: false, type: 'text' });

      // 1. The CEO delegates one task to each of three employees.
      for (const [index, member] of TEAM.entries()) {
        const result = await handler.tryHandle(message(`cmd-${index}`, CEO, `كلّم ${member.name} عن ${member.task}`));
        expect(result?.decision.action).toBe('reply');
      }
      for (const member of TEAM) {
        expect(sent.some((item) => item.chatId === chatOf(member.phone) && item.text.includes(member.task))).toBe(true);
      }
      expect(store.listFollowUpThreads().map((thread) => thread.chatId).toSorted())
        .toEqual(TEAM.map((member) => chatOf(member.phone)).toSorted());

      // 2. Each reply lands on its own thread with the state it means.
      clock += 15 * 60_000;
      await handler.tryHandle(message('r-ali', chatOf(TEAM[0].phone), 'هسلّم التقرير بكرة الصبح'));
      await handler.tryHandle(message('r-omar', chatOf(TEAM[2].phone), 'خلصت نص الجدول'));
      // Omar made no promise of a time, so Sara waiting on him is mediated at once.
      await handler.tryHandle(message('r-sara', chatOf(TEAM[1].phone), 'مستنية جدول الشحن من عمر عشان أبدأ'));
      const byChat = new Map(store.listFollowUpThreads().map((thread) => [thread.chatId, thread]));
      expect(byChat.get(chatOf(TEAM[0].phone))?.etaAt).not.toBeNull();
      expect(byChat.get(chatOf(TEAM[1].phone))?.state).not.toBe('pending');
      expect(byChat.get(chatOf(TEAM[2].phone))?.lastEmployeeReplyAt).not.toBeNull();

      // 3. Sara waiting on Omar becomes a conflict the CEO is told about.
      const conflicts = store.listConflicts();
      expect(conflicts.length).toBe(1);
      expect(conflicts[0]?.summary).toContain('سارة');
      expect(sent.some((item) => item.chatId === CEO && item.logicalId.startsWith('conflict'))).toBe(true);

      // 4. The 10:00 digest reaches the CEO once.
      clock = Date.UTC(2026, 11, 14, 10, 1);
      const autopilot = new FollowUpAutopilot({ store, memoryStore: memory, sendDirectMessage: send, publishSse: () => {},
        now: () => clock, resumeMediations: () => mediator.resumeDueWaits() });
      expect((await autopilot.tick()).digestSent).toBe(true);
      expect((await autopilot.tick()).digestSent).toBe(false);
      expect(sent.filter((item) => item.chatId === CEO && item.logicalId.startsWith('digest')).length).toBe(1);
    } finally {
      store.close();
    }
  });
});
