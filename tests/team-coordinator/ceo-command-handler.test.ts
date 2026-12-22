import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import type { AgentDraft, ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

function makeMemoryDouble() {
  const chats = new Map<string, ChatSummary>();
  const drafts: AgentDraft[] = [];
  const dossiers = new Map<string, ContactDossier>();
  return {
    chats,
    drafts,
    dossiers,
    getMessages: () => [] as ChatMessage[],
    saveDraft: (d: AgentDraft) => { drafts.push(d); },
    getDraftOutcome: () => 'waiting' as const,
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (d: ContactDossier) => { dossiers.set(d.chatId, d); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (c: ChatSummary) => { chats.set(c.id, c); },
  };
}

describe('CEO Executive Command Handler', () => {
  it('fails closed when CEO phone is unset or sender does not match', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    const memory = makeMemoryDouble();
    let sentCount = 0;
    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            isExecutiveCommand: true,
            targetPhone: '201111104875',
            employeeName: 'Qaswara',
            messageToSend: 'Hi Qaswara',
          }),
        }),
      }),
      sendDirectMessage: async () => { sentCount++; },
      publishSse: () => {},
    });

    const msg: ChatMessage = {
      id: 'm1',
      chatId: '201099999999@s.whatsapp.net',
      sender: '201099999999@s.whatsapp.net',
      text: 'ابعت رسالة ل قسورة +201111104875',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text',
    };

    expect(await handler.tryHandle(msg)).toBeNull();

    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    expect(await handler.tryHandle(msg)).toBeNull();
    expect(sentCount).toBe(0);
    expect(memory.drafts.length).toBe(0);
    store.close();
  });

  it('creates a pending draft in approval mode and sends directly in direct mode for verified CEO', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'approval' });
    const memory = makeMemoryDouble();
    const sent: Array<{ chatId: string; text: string }> = [];
    const sseEvents: string[] = [];

    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            isExecutiveCommand: true,
            targetPhone: '+201111104875',
            employeeName: 'قسورة',
            messageToSend: 'أهلاً قسورة، بنجرب أداة متابعة الموظفين، وصلت لإيه في التاسك؟',
            taskSummary: 'تجربة أداة متابعة الموظفين مع قسورة',
          }),
        }),
      }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: (event) => { sseEvents.push(event); },
    });

    const ceoMsg: ChatMessage = {
      id: 'm2',
      chatId: '201092677269@s.whatsapp.net',
      sender: '201092677269@s.whatsapp.net',
      text: 'ابعت ل قسورة +201111104875 قول له بنجرب أداة متابعة الموظفين',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text',
    };

    const approvalResult = await handler.tryHandle(ceoMsg);
    expect(approvalResult?.decision.action).toBe('reply');
    expect(memory.drafts.length).toBe(1);
    expect(memory.drafts[0]?.chatId).toBe('201111104875@s.whatsapp.net');
    expect(sent.length).toBe(0);
    expect(sseEvents).toContain('new_draft');

    store.updateSettings({ executionMode: 'direct' });
    const directResult = await handler.tryHandle(ceoMsg);
    expect(directResult?.decision.action).toBe('reply');
    expect(sent.length).toBe(1);
    expect(sent[0]?.chatId).toBe('201111104875@s.whatsapp.net');
    expect(store.listFollowUpThreads().length).toBe(1);
    store.close();
  });

  it('refuses a new delegation to a chat governed by the team fence, in both modes (#260)', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const memory = makeMemoryDouble();
    let sent = 0;
    const handler = new CeoCommandHandler({
      store, memoryStore: memory,
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({
        isExecutiveCommand: true, targetPhone: '+201111104875', employeeName: 'قسورة', messageToSend: 'ابعتلي التقرير', taskSummary: 'التقرير',
      }) }) }),
      sendDirectMessage: async () => { sent++; },
      publishSse: () => {},
      teamGovernedChat: (chatId) => chatId === '201111104875@s.whatsapp.net',
    });
    const ceoMsg: ChatMessage = { id: 'm-gov', chatId: '201092677269@s.whatsapp.net', sender: '201092677269@s.whatsapp.net',
      text: 'ابعت ل قسورة +201111104875 يبعت التقرير', timestamp: Date.now(), isFromMe: false, type: 'text' };
    const direct = await handler.tryHandle(ceoMsg);
    expect(direct?.decision.action).toBe('reply');
    expect(direct?.decision.replyText).toContain('مربوطة بمهمة مشروع');
    store.updateSettings({ executionMode: 'approval' });
    await handler.tryHandle({ ...ceoMsg, id: 'm-gov-2' });
    expect(sent).toBe(0);
    expect(memory.drafts.length).toBe(0);
    expect(store.listFollowUpThreads().length).toBe(0);
    store.close();
  });

  it('dispatches a voice note when sendAsVoiceNote is requested in direct mode', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const memory = makeMemoryDouble();
    const voiceSent: Array<{ chatId: string; text: string }> = [];

    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            isExecutiveCommand: true,
            targetPhone: '+201111104875',
            employeeName: 'قسورة',
            messageToSend: 'أهلاً يا قسورة، معاك ليلى.',
            sendAsVoiceNote: true,
          }),
        }),
      }),
      sendDirectMessage: async () => { throw new Error('Should use voice'); },
      sendDirectVoiceMessage: async (chatId, text) => { voiceSent.push({ chatId, text }); },
      publishSse: () => {},
    });

    const ceoMsg: ChatMessage = {
      id: 'm3',
      chatId: '201092677269@s.whatsapp.net',
      sender: '201092677269@s.whatsapp.net',
      // #447: the target number is CEO-sourced (roster or the CEO's own words).
      text: 'ابعت له voice note على +201111104875',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text',
    };

    const result = await handler.tryHandle(ceoMsg);
    expect(result?.decision.action).toBe('reply');
    expect(voiceSent.length).toBe(1);
    expect(voiceSent[0]?.chatId).toBe('201111104875@s.whatsapp.net');
    store.close();
  });

  it('forwards tracked employee replies to the CEO and answers audio status inquiries from employee messages', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    // #306: word-for-word forwarding is the opt-in "all" policy.
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', notifyPolicy: 'all' });
    const employeeChatId = '201111104875@s.whatsapp.net';
    const ceoChatId = '201092677269@s.whatsapp.net';
    store.upsertFollowUpThread({
      chatId: employeeChatId,
      employeeName: 'قسورة',
      taskSummary: 'متابعة التاسك',
      ceoChatId,
    }, 1000);

    const memory = makeMemoryDouble();
    const employeeMessages: ChatMessage[] = [
      {
        id: 'emp-1',
        chatId: employeeChatId,
        sender: employeeChatId,
        text: 'والله تعبان',
        timestamp: 2000,
        isFromMe: false,
        type: 'text',
      },
    ];
    memory.getMessages = (chatId?: string) => (chatId === employeeChatId ? employeeMessages : []);

    const sent: Array<{ chatId: string; text: string }> = [];
    let capturedPrompt = '';
    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async (contents) => {
          const part = contents[0]?.parts?.[0];
          capturedPrompt = part && 'text' in part && typeof part.text === 'string' ? part.text : '';
          return {
            text: JSON.stringify({
              isExecutiveCommand: false,
              isStatusInquiry: true,
              statusAnswer: 'أيوه، قسورة رد وقال: "والله تعبان".',
            }),
          };
        },
      }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });

    // 1. Tracked employee sends an inbound reply -> forwarded to CEO; the customer lanes stay out of it
    const firstEmployeeMsg = employeeMessages[0];
    if (!firstEmployeeMsg) throw new Error('Expected employee message');
    const forwardResult = await handler.tryHandle(firstEmployeeMsg);
    expect(forwardResult?.decision).toMatchObject({ action: 'ignore', intent: 'executive_employee_reply' });
    expect(sent.length).toBe(1);
    expect(sent[0]?.chatId).toBe(ceoChatId);
    expect(sent[0]?.text).toContain('والله تعبان');

    // 2. CEO sends a transcribed voice note asking if Qaswara replied -> answered from employeeMessages
    const ceoAudioInquiry: ChatMessage = {
      id: 'ceo-audio-1',
      chatId: ceoChatId,
      sender: ceoChatId,
      text: '🎵 [صوتي: قسورة رد عليك ولا لأ؟]',
      timestamp: 3000,
      isFromMe: false,
      type: 'audio',
    };
    const inquiryResult = await handler.tryHandle(ceoAudioInquiry);
    expect(capturedPrompt).toContain('والله تعبان');
    expect(capturedPrompt).toContain('Has inbound reply since follow-up started: YES');
    expect(inquiryResult?.decision.action).toBe('reply');
    expect(inquiryResult?.decision.intent).toBe('executive_status_inquiry');
    expect(inquiryResult?.decision.replyText).toContain('والله تعبان');
    store.close();
  });
});

describe('CEO names a roster member in another script', () => {
  it('sends to the member the router matched by roster id when the CEO writes the name in Arabic', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201000000077', executionMode: 'direct' });
    const member = store.upsertRosterMember({ name: 'mamdouh', role: 'content creator', phone: '+201000000088', context: 'mamdouh is the content creator' });
    const memory = makeMemoryDouble();
    const sent: Array<{ chatId: string; text: string }> = [];
    let prompt = '';
    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async (contents) => {
          prompt = JSON.stringify(contents);
          // The model writes the name as the CEO did; only the roster id ties it to "mamdouh".
          return { text: JSON.stringify({ isExecutiveCommand: true, employeeName: 'ممدوح', rosterMemberId: member.id, messageToSend: 'أهلاً يا ممدوح، وصلنا لإيه في بريزنتيشن الحسن؟' }) };
        },
      }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });

    const decision = await handler.tryHandle({
      id: 'ar-1', chatId: '201000000077@s.whatsapp.net', sender: '201000000077@s.whatsapp.net',
      text: 'اسأل ممدوح وصلنا لإيه في بريزنتيشن الحسن', timestamp: Date.now(), isFromMe: false, type: 'text',
    });

    expect(prompt).toContain(`[id: ${member.id}] mamdouh`);
    expect(sent).toEqual([{ chatId: '201000000088@s.whatsapp.net', text: 'أهلاً يا ممدوح، وصلنا لإيه في بريزنتيشن الحسن؟' }]);
    expect(decision?.decision.replyText).toContain('mamdouh');
    store.close();
  });
});

describe('#307 grounded status answers', () => {
  const NOW = new Date(2026, 11, 16, 16, 0, 0).getTime();
  const HOUR = 3_600_000;

  function setup(modelAnswer: string) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', messageLocale: 'ar-EG' });
    const employeeChatId = '201111104875@s.whatsapp.net';
    const ceoChatId = '201092677269@s.whatsapp.net';
    store.upsertFollowUpThread({
      chatId: employeeChatId,
      employeeName: 'قسورة',
      taskSummary: 'متابعة التاسك',
      ceoChatId,
    }, NOW - 5 * HOUR);
    const memory = makeMemoryDouble();
    memory.getMessages = (chatId?: string) => (chatId === employeeChatId
      ? [{
          id: 'emp-1',
          chatId: employeeChatId,
          sender: employeeChatId,
          text: 'تمام، خلصت النص',
          timestamp: NOW - 2 * HOUR,
          isFromMe: false,
          type: 'text' as const,
        }]
      : []);
    let prompt = '';
    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      now: () => NOW,
      provider: llmProviderFromGeminiStub({
        generateContent: async (contents) => {
          prompt = JSON.stringify(contents);
          return { text: JSON.stringify({ isExecutiveCommand: false, isStatusInquiry: true, statusAnswer: modelAnswer }) };
        },
      }),
      sendDirectMessage: async () => {},
      publishSse: () => {},
    });
    const ask = {
      id: 'ceo-q-1',
      chatId: ceoChatId,
      sender: ceoChatId,
      text: 'قسورة رد؟',
      timestamp: NOW,
      isFromMe: false,
      type: 'text' as const,
    };
    return { handler, ask, store, promptOf: () => prompt };
  }

  it('sends the facts to the model as the only basis for its answer', async () => {
    const { handler, ask, store, promptOf } = setup('رد الساعة 14:00.');
    const decision = await handler.tryHandle(ask);
    expect(promptOf()).toContain('FACTS (computed from the store)');
    expect(promptOf()).toContain('Last inbound reply: 14:00');
    expect(decision?.decision.replyText).toBe('رد الساعة 14:00.');
    store.close();
  });

  it('drops a phrasing that invents a time and answers from the facts instead', async () => {
    const { handler, ask, store } = setup('قسورة رد الساعة 11:45 وقال خلصت النص.');
    const decision = await handler.tryHandle(ask);
    expect(decision?.decision.intent).toBe('executive_status_inquiry');
    expect(decision?.decision.replyText).not.toContain('11:45');
    expect(decision?.decision.replyText).toContain('14:00');
    store.close();
  });
});
