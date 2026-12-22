import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import {
  CeoCommandHandler,
  retireDelegatedLeadDossiers,
  type CeoCommandHandlerDeps
} from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { AgentTurnCoordinator } from '../../src/agent/turn-coordinator';
import type { ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CEO = '201092677269@s.whatsapp.net';
const EMPLOYEE = '201111104875@s.whatsapp.net';
const CUSTOMER = '201055555555@s.whatsapp.net';

function message(chatId: string, text: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: `m-${crypto.randomUUID()}`, chatId, sender: chatId, text, timestamp: Date.now(), isFromMe: false, type: 'text', ...overrides };
}

function memoryDouble() {
  const chats = new Map<string, ChatSummary>();
  const dossiers = new Map<string, ContactDossier>();
  return {
    chats,
    dossiers,
    getMessages: () => [] as ChatMessage[],
    saveDraft: () => {},
    getDraftOutcome: () => 'waiting' as const,
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (dossier: ContactDossier) => { dossiers.set(dossier.chatId, dossier); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (chat: ChatSummary) => { chats.set(chat.id, chat); },
  };
}

function fixture(modelReplies: unknown[] = []) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
  const memory = memoryDouble();
  const sent: Array<{ chatId: string; text: string }> = [];
  let modelCalls = 0;
  const deps: CeoCommandHandlerDeps = {
    store,
    memoryStore: memory,
    provider: llmProviderFromGeminiStub({
      generateContent: async () => ({ text: JSON.stringify(modelReplies[modelCalls++] ?? { intent: 'general_update' }) }),
    }),
    sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
    publishSse: () => {},
  };
  return { store, memory, sent, handler: new CeoCommandHandler(deps), modelCalls: () => modelCalls };
}

const delegation = {
  isExecutiveCommand: true,
  targetPhone: '+201111104875',
  employeeName: 'Sara',
  messageToSend: 'Hi Sara, where are we on the Q1 deck?',
  taskSummary: 'Q1 deck',
};

describe('executive staff chats stay out of the customer pipeline', () => {
  it('handles an employee reply on an active follow-up without handing it back to the customer lanes', async () => {
    const f = fixture();
    try {
      f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
      // A later update: the first answer to a CEO request reaches the CEO right away.
      f.store.updateFollowUpThreadState(EMPLOYEE, { lastEmployeeReplyAt: Date.now() - 60_000 });
      const result = await f.handler.tryHandle(message(EMPLOYEE, 'working on it, will share tonight'));
      expect(result).toEqual({
        decision: expect.objectContaining({ action: 'ignore', intent: 'executive_employee_reply' }),
        shouldSendImmediately: false,
      });
      // #306: a progress update waits for the digest instead of pinging the CEO.
      expect(f.sent).toEqual([]);
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => r.routing)).toEqual(['digest']);
    } finally {
      f.store.close();
    }
  });

  it('keeps a media message without text in the executive path without classifying it', async () => {
    const f = fixture();
    try {
      f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
      const result = await f.handler.tryHandle(message(EMPLOYEE, '', { type: 'image' }));
      expect(result?.decision).toMatchObject({ action: 'ignore', intent: 'executive_employee_reply' });
      expect(f.modelCalls()).toBe(0);
      expect(f.sent).toEqual([]);
    } finally {
      f.store.close();
    }
  });

  it('forwards a captioned file on an active follow-up to the CEO', async () => {
    const f = fixture([{ intent: 'done' }]);
    try {
      f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
      await f.handler.tryHandle(message(EMPLOYEE, 'done, deck attached', { type: 'document' }));
      // #306: the CEO gets a summary of the completion claim, not the employee's words.
      expect(f.sent).toEqual([expect.objectContaining({ chatId: CEO, text: expect.stringContaining('Q1 deck') })]);
      expect(f.sent[0]?.text).not.toContain('deck attached');
      // #305: a completion claim is a claim; the file it came with is listed for the CEO's check.
      expect(f.store.getFollowUpThread(EMPLOYEE)?.state).toBe('awaiting_verification');
    } finally {
      f.store.close();
    }
  });

  it('still keeps the customer lanes out when forwarding the reply fails', async () => {
    const f = fixture();
    try {
      f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
      f.store.updateFollowUpThreadState = () => { throw new Error('database is locked'); };
      const result = await f.handler.tryHandle(message(EMPLOYEE, 'working on it'));
      expect(result?.decision).toMatchObject({ action: 'ignore', intent: 'executive_employee_reply' });
    } finally {
      f.store.close();
    }
  });

  it('treats an active roster member as staff even without an open follow-up', async () => {
    const f = fixture();
    try {
      f.store.upsertRosterMember({ name: 'Sara', role: 'Designer', phone: '+201111104875' });
      const result = await f.handler.tryHandle(message(EMPLOYEE, 'morning, any update on the brief?'));
      expect(result?.decision).toMatchObject({ action: 'ignore', intent: 'executive_staff_message' });
      expect(f.sent).toEqual([]);
    } finally {
      f.store.close();
    }
  });

  it('leaves contacts outside the team to the customer pipeline', async () => {
    const f = fixture();
    try {
      f.store.upsertRosterMember({ name: 'Former', role: 'Sales', phone: '+201111104875', active: false });
      expect(await f.handler.tryHandle(message(EMPLOYEE, 'hello'))).toBeNull();
      expect(await f.handler.tryHandle(message(CUSTOMER, 'بكام الباقة؟'))).toBeNull();
    } finally {
      f.store.close();
    }
  });

  it.each(['direct', 'approval'] as const)('creates a %s-mode delegation chat without a lead dossier', async (executionMode) => {
    const f = fixture([delegation]);
    try {
      // #447: command targets resolve through the roster or a CEO-written number.
      f.store.upsertRosterMember({ name: 'Sara', role: 'Designer', phone: '+201111104875' });
      f.store.updateSettings({ executionMode });
      await f.handler.tryHandle(message(CEO, 'follow up with Sara on the Q1 deck'));
      expect(f.memory.chats.has(EMPLOYEE)).toBe(true);
      expect(f.memory.dossiers.has(EMPLOYEE)).toBe(false);
    } finally {
      f.store.close();
    }
  });

  it('leaves an existing customer chat and dossier exactly as they were', async () => {
    const f = fixture([delegation]);
    try {
      f.store.upsertRosterMember({ name: 'Sara', role: 'Designer', phone: '+201111104875' });
      const chat: ChatSummary = { id: EMPLOYEE, name: 'Sara', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: 'autopilot' };
      const dossier: ContactDossier = { chatId: EMPLOYEE, name: 'Sara', stage: 'customer', facts: ['buys monthly'], commitments: [], notes: 'VIP', updatedAt: 1 };
      f.memory.chats.set(EMPLOYEE, chat);
      f.memory.dossiers.set(EMPLOYEE, dossier);
      await f.handler.tryHandle(message(CEO, 'follow up with Sara on the Q1 deck'));
      expect(f.memory.chats.get(EMPLOYEE)).toEqual(chat);
      expect(f.memory.dossiers.get(EMPLOYEE)).toEqual(dossier);
    } finally {
      f.store.close();
    }
  });
});

function dossierFor(chatId: string, patch: Partial<ContactDossier>): ContactDossier {
  return { chatId, name: 'Contact', stage: 'lead', facts: [], commitments: [], notes: '', updatedAt: 1, ...patch };
}

describe('retireDelegatedLeadDossiers', () => {
  const LEAD = '201077777777@s.whatsapp.net';

  it('archives dossiers that only hold a delegated task and strips the task from real contacts, once', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    const memory = { ...memoryDouble(), listDossiers: () => [...memory.dossiers.values()] };
    try {
      store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
      memory.dossiers.set(EMPLOYEE, dossierFor(EMPLOYEE, { notes: '[CEO Follow-up Task]: Q1 deck' }));
      // An approval-mode delegation wrote a dossier without a follow-up thread.
      memory.dossiers.set(CUSTOMER, dossierFor(CUSTOMER, { notes: '[CEO Follow-up Task]: invoice' }));
      memory.dossiers.set(LEAD, dossierFor(LEAD, { facts: ['asked for a quote'], notes: 'met at expo\n[CEO Follow-up Task]: chase the quote' }));
      const untouched = dossierFor('201088888888@s.whatsapp.net', { stage: 'customer', notes: 'VIP' });
      memory.dossiers.set(untouched.chatId, untouched);

      expect(retireDelegatedLeadDossiers({ store, memoryStore: memory })).toBe(3);
      expect(memory.dossiers.get(EMPLOYEE)).toMatchObject({ stage: 'archived', notes: '' });
      expect(memory.dossiers.get(CUSTOMER)).toMatchObject({ stage: 'archived', notes: '' });
      expect(memory.dossiers.get(LEAD)).toMatchObject({ stage: 'lead', notes: 'met at expo', facts: ['asked for a quote'] });
      expect(memory.dossiers.get(untouched.chatId)).toEqual(untouched);
      expect(retireDelegatedLeadDossiers({ store, memoryStore: memory })).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe('AgentTurnCoordinator with the executive path', () => {
  it('stops at a handled executive turn, for media too, and never runs the customer lanes', async () => {
    const lanes: string[] = [];
    const handled = {
      decision: { action: 'ignore' as const, intent: 'executive_employee_reply', reasoning: 'staff', confidence: 1, simulatedDelayMs: 0 },
      shouldSendImmediately: false,
    };
    const coordinator = new AgentTurnCoordinator({
      ceoCommand: { tryHandle: async () => handled },
      memory: { getChat: () => undefined },
      moderator: { processInboundMessage: async () => { lanes.push('moderator'); return handled; } },
      operator: { resolve: async () => { lanes.push('operator'); throw new Error('unused'); } },
      salesAgent: {
        shouldHandleTurn: () => { lanes.push('sales'); return true; },
        handleTurn: async () => { throw new Error('unused'); },
      },
      planner: { process: async () => { lanes.push('planner'); return null; } },
      brandId: 'store',
      enabled: true,
    });
    expect(await coordinator.processInboundMessage(message(EMPLOYEE, 'working on it'))).toBe(handled);
    expect(await coordinator.processInboundMessage(message(EMPLOYEE, '', { type: 'image' }))).toBe(handled);
    expect(lanes).toEqual([]);
  });
});
