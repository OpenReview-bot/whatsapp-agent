import { describe, expect, it } from 'bun:test';
import { contractBriefingLogicalId, renderContractBriefing } from '../../src/agent/team-coordinator/executive/contract-briefing';
import { CeoExecutiveSettingsStore, type DelegationContract } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { startSentCommandFollowUps } from '../../src/agent/team-coordinator/executive/executive-drafts';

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
    expect(contractBriefingLogicalId('a@s.whatsapp.net', 'task-1')).toBe('contract_briefing:a@s.whatsapp.net:task-1');
  });

  it('leaves the CEO own words untouched and sends the block separately', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
    const ceoWords = 'سلميني العرض النهائي يوم الخميس';
    const handler = new CeoCommandHandler({
      store,
      memoryStore: { getMessages: () => [], saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const, getChat: () => undefined, saveChat: () => {} },
      geminiClient: { generateContent: async () => ({ text: JSON.stringify({
        isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'Sara',
        messageToSend: ceoWords, taskSummary: 'final deck',
      }) }) },
      sendDirectMessage: async (chatId: string, text: string, logicalId: string) => { sent.push({ chatId, text, logicalId }); },
      publishSse: () => {},
    });
    try {
      await handler.tryHandle({
        id: 'ceo-1', chatId: '201092677269@s.whatsapp.net', sender: '201092677269@s.whatsapp.net',
        text: 'كلف سارة +201111104875 بالعرض النهائي\nالمطلوب: final deck PDF\nمعيار الإنجاز: all 12 slides filled',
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

  it('sends the block when an approval-mode draft goes out, not into the draft', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      store.savePendingCommand({
        draftId: 'draft-1', chatId: 'b@s.whatsapp.net', employeeName: 'Sara', taskSummary: 'deck',
        ceoChatId: 'ceo@s.whatsapp.net', contract: contract(),
      }, 1_000);
      const briefed: string[] = [];
      startSentCommandFollowUps({
        store,
        memoryStore: { getDraftOutcome: () => 'sent' as const },
        publishSse: () => {},
        sendContractBriefing: async (thread) => { briefed.push(thread.chatId); },
      });
      // The call is fire-and-forget, so give it a tick to run.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(briefed).toEqual(['b@s.whatsapp.net']);
    } finally {
      store.close();
    }
  });
});
