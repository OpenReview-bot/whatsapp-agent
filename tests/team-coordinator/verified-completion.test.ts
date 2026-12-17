import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import {
  collectCompletionEvidence, parseVerificationDecision, renderVerificationRejection, renderVerificationRequest,
} from '../../src/agent/team-coordinator/executive/completion-verification';
import { decideDueNudge } from '../../src/agent/team-coordinator/executive/nudge-disposition';
import type { AgentDraft, ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';

const CEO_PHONE = '+201092677269';
const CEO_CHAT = '201092677269@s.whatsapp.net';
const EMPLOYEE_CHAT = '201111104875@s.whatsapp.net';

function makeMemoryDouble(messages: ChatMessage[] = []) {
  const chats = new Map<string, ChatSummary>();
  const drafts: AgentDraft[] = [];
  const dossiers = new Map<string, ContactDossier>();
  return {
    chats,
    drafts,
    dossiers,
    messages,
    getMessages: (chatId?: string) => (chatId ? messages.filter((m) => m.chatId === chatId) : messages),
    saveDraft: (d: AgentDraft) => { drafts.push(d); },
    getDraftOutcome: () => 'waiting' as const,
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (d: ContactDossier) => { dossiers.set(d.chatId, d); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (c: ChatSummary) => { chats.set(c.id, c); },
  };
}

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1', chatId: EMPLOYEE_CHAT, sender: EMPLOYEE_CHAT, text: '', timestamp: Date.now(), isFromMe: false, type: 'text',
    ...overrides,
  };
}

function buildHandler(options: { messages?: ChatMessage[]; intent?: string; sent?: Array<{ chatId: string; text: string }> } = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: CEO_PHONE, executionMode: 'direct' });
  const memory = makeMemoryDouble(options.messages ?? []);
  const sent = options.sent ?? [];
  const handler = new CeoCommandHandler({
    store,
    memoryStore: memory,
    geminiClient: {
      generateContent: async () => ({
        text: JSON.stringify({ intent: options.intent ?? 'done', etaMinutesFromNow: null, blockerReason: null, peerNameOrRole: null, ceoSummary: null }),
      }),
    },
    sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
    publishSse: () => {},
    now: () => 1_000_000,
  });
  return { store, memory, handler, sent };
}

describe('#305 a completion claim waits for the verifier', () => {
  it('never closes the task on the employee word alone', async () => {
    const { store, handler } = buildHandler({ messages: [message({ id: 'emp1', text: 'خلصت المهمة' })] });
    const thread = store.upsertFollowUpThread({
      chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'تقرير الربع', ceoChatId: CEO_CHAT,
    });

    await handler.tryHandle(message({ id: 'emp1', text: 'خلصت المهمة' }));

    const after = store.getFollowUpThread(thread?.id ?? EMPLOYEE_CHAT);
    expect(after?.state).toBe('awaiting_verification');
    expect(after?.status).toBe('active');
    expect(after?.completedAt).toBeNull();
    expect(after?.nextNudgeAt).not.toBeNull();
    store.close();
  });

  it('sends the verifier the claim and what actually came with it', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const { store, memory, handler } = buildHandler({ sent });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'تقرير الربع', ceoChatId: CEO_CHAT });
    // The evidence is what came after the task went out, so the files have to be newer than the thread.
    memory.messages.push(
      message({ id: 'e1', text: 'الملف النهائي', type: 'document', timestamp: (thread?.createdAt ?? 0) + 1_000 }),
      message({ id: 'e2', text: 'وشوف الرابط ده https://example.com/report', timestamp: (thread?.createdAt ?? 0) + 2_000 }),
    );

    await handler.tryHandle(message({ id: 'e3', text: 'خلصت، شوف الملف والرابط' }));

    const toCeo = sent.filter((m) => m.chatId === CEO_CHAT).map((m) => m.text).join('\n');
    expect(toCeo).toContain('بانتظار مراجعتك');
    expect(toCeo).toContain('file: الملف النهائي');
    expect(toCeo).toContain('https://example.com/report');
    expect(toCeo).toContain('تمام');
    store.close();
  });

  it('approving completes the task with the decision time recorded', async () => {
    const { store, handler } = buildHandler();
    const thread = store.upsertFollowUpThread({
      chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'تقرير الربع', ceoChatId: CEO_CHAT,
    });
    store.updateFollowUpThreadState(thread?.id ?? EMPLOYEE_CHAT, { state: 'awaiting_verification' }, 900_000);

    const decision = await handler.tryHandle(message({
      id: 'ceo1', chatId: CEO_CHAT, sender: CEO_CHAT, text: 'تمام',
    }));

    const after = store.getFollowUpThread(thread?.id ?? EMPLOYEE_CHAT);
    expect(decision?.decision.intent).toBe('executive_completion_approved');
    expect(after?.status).toBe('completed');
    expect(after?.state).toBe('completed');
    // The decision time is the completion stamp; a verified_by/verified_at column is the schema half.
    expect(after?.completedAt).toBe(1_000_000);
    expect(after?.nextNudgeAt).toBeNull();
    store.close();
  });

  it('not yet reopens the task and tells the employee the reason privately', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const { store, handler } = buildHandler({ sent });
    const thread = store.upsertFollowUpThread({
      chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'تقرير الربع', ceoChatId: CEO_CHAT,
    });
    store.updateFollowUpThreadState(thread?.id ?? EMPLOYEE_CHAT, { state: 'awaiting_verification' }, 900_000);

    const decision = await handler.tryHandle(message({
      id: 'ceo2', chatId: CEO_CHAT, sender: CEO_CHAT, text: 'لسه الأرقام ناقصة',
    }));

    const after = store.getFollowUpThread(thread?.id ?? EMPLOYEE_CHAT);
    expect(decision?.decision.intent).toBe('executive_completion_rejected');
    expect(after?.status).toBe('active');
    expect(after?.state).toBe('replied');
    expect(after?.nextNudgeAt).toBe(1_000_000 + 180 * 60_000);
    const toEmployee = sent.filter((m) => m.chatId === EMPLOYEE_CHAT).map((m) => m.text).join('\n');
    expect(toEmployee).toContain('الأرقام ناقصة');
    store.close();
  });

  it('leaves an ordinary CEO message alone when no claim is waiting', async () => {
    const { store, handler } = buildHandler();
    store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'تقرير الربع', ceoChatId: CEO_CHAT });
    // The model answer stands in for the command path; the point is that nothing was approved.
    const decision = await handler.tryHandle(message({ id: 'ceo3', chatId: CEO_CHAT, sender: CEO_CHAT, text: 'تمام' }));
    expect(decision?.decision.intent).not.toBe('executive_completion_approved');
    store.close();
  });

  it('does not nudge an employee whose claim is waiting', () => {
    const disposition = decideDueNudge({
      thread: {
        status: 'active', state: 'awaiting_verification', taskSummary: 'تقرير الربع',
        etaAt: null, snoozedUntil: null, blockerReason: null, updatedAt: 2,
      },
      now: 1_000_000,
      scanRevision: 2,
      recentEmployeeMessages: [],
      recentCeoMessages: [],
      quietWindowMs: 60_000,
    });
    expect(disposition.kind).toBe('withdraw');
  });
});

describe('#305 the claim helpers', () => {
  it('reads a bare approve and a reject with its reason, and nothing else', () => {
    expect(parseVerificationDecision('تمام')).toEqual({ decision: 'approve' });
    expect(parseVerificationDecision('approve')).toEqual({ decision: 'approve' });
    expect(parseVerificationDecision('لسه الأرقام ناقصة')).toEqual({ decision: 'reject', reason: 'الأرقام ناقصة' });
    expect(parseVerificationDecision('not yet, the totals are off')).toEqual({ decision: 'reject', reason: 'the totals are off' });
    // A bare "no" answers too many questions to settle a claim, and a sentence is not a verdict.
    expect(parseVerificationDecision('لا')).toBeNull();
    expect(parseVerificationDecision('ابعت رسالة لقسورة')).toBeNull();
  });

  it('collects only what the employee sent since the task went out', () => {
    const evidence = collectCompletionEvidence([
      message({ id: 'old', text: 'قديم', timestamp: 100, type: 'document' }),
      message({ id: 'new', text: 'النسخة النهائية', timestamp: 500, type: 'document' }),
      message({ id: 'mine', text: 'طلب', timestamp: 600, isFromMe: true }),
      message({ id: 'link', text: 'https://example.com/final', timestamp: 700 }),
    ], 400);
    expect(evidence.files).toEqual(['file: النسخة النهائية']);
    expect(evidence.links).toEqual(['https://example.com/final']);
    expect(evidence.messagesSinceStart).toBe(2);
  });

  it('says plainly when a claim came with no evidence at all', () => {
    const text = renderVerificationRequest({
      locale: 'ar-EG', label: 'Qaswara (+201111104875)', task: 'تقرير الربع', claim: 'خلصت',
      evidence: { files: [], links: [], messagesSinceStart: 1 },
    });
    expect(text).toContain('مافيش مرفقات ولا روابط');
    expect(renderVerificationRejection({ locale: 'en', task: 'Q4 report', reason: 'totals missing' })).toContain('totals missing');
  });
});
