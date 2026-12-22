import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';
import type { AgentDraft } from '../../src/domain/types';
import { contractBriefingLogicalId, renderContractBriefing } from '../../src/agent/team-coordinator/executive/contract-briefing';
import { CeoExecutiveSettingsStore, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const contract = (overrides: Partial<DelegationContract> = {}): DelegationContract => ({
  deliverable: 'final deck PDF', doneWhen: ['all 12 slides filled', 'numbers match finance'],
  dueAt: null, authority: 'needs_ceo_approval', scopeNotes: null,
  checkInEveryMinutes: null, verifier: 'ceo', criticality: 'normal', revision: 1, ...overrides,
});

describe('#304 the contract is sent as its own system message', () => {
  it('labels itself as the system and lists the deliverable and the criteria', () => {
    const text = renderContractBriefing(contract(), { locale: 'ar-EG' });
    expect(text).toContain('من النظام');
    expect(text).toContain('final deck PDF');
    expect(text).toContain('all 12 slides filled');
    expect(text).toContain('معايير الإنجاز');
  });

  it('includes the deadline when there is one, and omits the line when there is not', () => {
    const withDue = renderContractBriefing(contract({ dueAt: 1_800_000 }), { locale: 'en' });
    expect(withDue).toContain('Due:');
    expect(renderContractBriefing(contract(), { locale: 'en' })).not.toContain('Due:');
  });

  it('names the message by task so a retry cannot send it twice', () => {
    const first = contractBriefingLogicalId('a@s.whatsapp.net', 'task-1', 1);
    expect(first).toBe(contractBriefingLogicalId('a@s.whatsapp.net', 'task-1', 1));
    expect(first).not.toBe(contractBriefingLogicalId('a@s.whatsapp.net', 'task-1', 2));
    expect(first).not.toContain('a@s.whatsapp.net');
  });

  it('leaves the CEO own words untouched and sends the block separately', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
    const ceoWords = 'سلميني العرض النهائي يوم الخميس';
    const handler = new CeoCommandHandler({
      store,
      memoryStore: { getMessages: () => [], saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const, getChat: () => undefined, saveChat: () => {} },
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({
        isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
        messageToSend: ceoWords, taskSummary: 'final deck',
      }) }) }),
      sendDirectMessage: async (chatId: string, text: string, logicalId: string) => { sent.push({ chatId, text, logicalId }); },
      publishSse: () => {},
    });
    try {
      await handler.tryHandle({
        id: 'ceo-1', chatId: '201092677269@s.whatsapp.net', sender: '201092677269@s.whatsapp.net',
        text: 'كلف سارة +201111104875 بالعرض النهائي\nالمطلوب: final deck PDF\nمعيار الإنجاز: all 12 slides filled\nالموعد: بدون موعد',
        timestamp: 1_000, isFromMe: false, type: 'text',
      });
      const toEmployee = sent.filter((entry) => entry.chatId === '201111104875@s.whatsapp.net');
      // The CEO's message is exactly his words, unchanged and unextended.
      expect(toEmployee[0]?.text).toBe(ceoWords);
      // The contract is a second message, attributed to the system.
      expect(toEmployee[1]?.text).toContain('من النظام');
      expect(toEmployee[1]?.text).toContain('all 12 slides filled');
      expect(toEmployee[1]?.text).not.toContain(ceoWords);
    } finally {
      store.close();
    }
  });


});

it('includes the contract in the approval preview before any direct message is attempted', async () => {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'approval' });
  const drafts: AgentDraft[] = [];
  const sent: string[] = [];
  const handler = new CeoCommandHandler({
    store,
    memoryStore: { getMessages: () => [], saveDraft: (draft) => { drafts.push(draft); }, getDraftOutcome: () => 'waiting',
      getChat: () => undefined, saveChat: () => {} },
    provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({
      isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
      messageToSend: 'Please send the final deck', taskSummary: 'deck', sendAsVoiceNote: true,
    }) }) }),
    sendDirectMessage: async (_chatId, text) => { sent.push(text); },
    publishSse: () => {},
  });
  try {
    await handler.tryHandle({
      id: 'ceo-approval', chatId: '201092677269@s.whatsapp.net', sender: '201092677269@s.whatsapp.net',
      text: 'كلف سارة +201111104875 بالعرض النهائي\nالمطلوب: final deck PDF\nمعيار الإنجاز: all 12 slides filled\nالموعد: بدون موعد',
      timestamp: 1_000, isFromMe: false, type: 'text',
    });
    expect(sent).toHaveLength(0);
    expect(drafts[0]?.proposedReply).toContain('Please send the final deck');
    expect(drafts[0]?.proposedReply).toContain('all 12 slides filled');
    expect(drafts[0]?.executive?.requiredBriefing).toContain('all 12 slides filled');
    expect(drafts[0]?.sendAsVoiceNote).toBe(false);
    expect(store.syncPendingCommands(() => 'sent')).toHaveLength(1);
    expect(sent).toHaveLength(0);
  } finally {
    store.close();
  }
});

it('keeps a reviewed briefing intact and sends it in one accepted text intent', async () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  const sent: string[] = [];
  const service = new SendIntentService({ memoryStore: store, sendText: async (_chat, text) => {
    sent.push(text);
    return { messageId: 'wamid.reviewed' };
  } });
  const chatId = '201111104875@s.whatsapp.net';
  const briefing = renderContractBriefing(contract());
  const proposed = `Please review.\n\n${briefing}`;
  try {
    store.saveDraft({ id: 'approval-1', chatId, incomingMessageId: 'cmd-1', incomingText: 'delegation',
      proposedReply: proposed, reasoning: 'contract', confidence: 1, status: 'pending', createdAt: Date.now(),
      executive: { purpose: 'command', employeeChatId: chatId, requiredBriefing: briefing } });
    expect(store.getDraft('approval-1')?.executive?.requiredBriefing).toBe(briefing);
    expect((await service.approveDraft('approval-1', 'Exclude the briefing')).created).toBe(false);
    expect((await service.approveDraft('approval-1', proposed, 1, true)).created).toBe(false);
    expect(sent).toHaveLength(0);
    expect(store.getDraftOutcome('approval-1')).toBe('waiting');
    expect((await service.approveDraft('approval-1', proposed)).created).toBe(true);
    expect(sent).toEqual([proposed]);
    expect(store.getDraftOutcome('approval-1')).toBe('sent');
  } finally {
    store.close();
  }
});
