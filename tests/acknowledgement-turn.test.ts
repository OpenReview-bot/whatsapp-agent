import { afterEach, describe, expect, it } from 'bun:test';
import { createFableWhatsAppAgent } from '../src/index';
import { closeTestRuntime } from './helpers/close-test-runtime';
import type { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage, ClosingKind, ModeratorPersona, PolicyConfig } from '../src/domain/types';

// #333: when the owner turns acknowledgements on, a closing message in a 1:1 autopilot chat is
// answered with a reaction or a couple of words and no model call. Everything else, including a
// sincere "are you a bot?", still goes to the model.
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const MODEL_REPLY = { action: 'reply', intent: 'casual_chat', replyText: 'تحت أمرك في أي وقت', reasoning: 'r', confidence: 0.95 };
const AGENT_STATEMENT = 'تمام، الطلب هيوصلك بكرة الصبح';

interface TurnOptions {
  persona?: Partial<ModeratorPersona>;
  policy?: PolicyConfig;
  /** The agent's last turn, one entry per stored bubble; null for a chat the agent never wrote in. */
  lastAgentMessage?: string | string[] | null;
  quoted?: boolean;
  /** The stored type of the agent's messages, for media sent without a caption. */
  agentType?: ChatMessage['type'];
  /** A bubble of the agent's reply is still waiting to be sent. */
  pendingBubble?: string;
  pendingState?: 'queued' | 'uncertain';
  mode?: 'autopilot' | 'copilot' | 'human';
  chatId?: string;
}

async function turn(text: string, options: TurnOptions = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  let modelCalls = 0;
  let routerCalls = 0;
  const gemini: Pick<GeminiClient, 'generateContent'> = {
    generateContent: async () => {
      modelCalls += 1;
      return { text: JSON.stringify(MODEL_REPLY) };
    },
  };
  const agent = new ModeratorAgent(gemini, memory, {
    brandId: 'default',
    persona: { language: 'ar-EG', ...options.persona },
    policy: options.policy,
    router: async () => {
      routerCalls += 1;
      return { selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0, routerLatencyMs: 0, reason: 'test' };
    },
  });
  const chatId = options.chatId ?? '201000000333@s.whatsapp.net';
  const now = Date.now();
  const lastAgentMessage = options.lastAgentMessage === undefined ? AGENT_STATEMENT : options.lastAgentMessage;
  const bubbles = lastAgentMessage === null ? [] : [lastAgentMessage].flat();
  bubbles.forEach((bubble, index) => {
    memory.addMessage({
      id: `agent-333-${index}`, chatId, sender: 'me', text: bubble, timestamp: now - 60_000 + index,
      isFromMe: true, type: options.agentType ?? 'text',
    });
  });
  const message: ChatMessage = {
    id: 'm-333', chatId, sender: '201000000333@s.whatsapp.net', text, timestamp: now,
    isFromMe: false, type: 'text',
    ...(options.quoted ? { replyToId: 'agent-333-0', quotedMessage: { id: 'agent-333-0', sender: 'me', text: bubbles[0] ?? '' } } : {}),
  };
  memory.addMessage(message);
  memory.setChatMode(chatId, options.mode ?? 'autopilot');
  if (options.pendingBubble) {
    const ledger = memory.getSendLedger();
    const { intent } = ledger.createIntentWithStatus({
      sourceKind: 'autopilot', sourceId: `${chatId}:earlier:part-2-of-2`, sourceRevision: 1, actionKind: 'text',
      chatId, text: options.pendingBubble, policyRevision: 1,
    });
    if (options.pendingState === 'uncertain') {
      const claimed = ledger.claim(intent.id, 'test');
      if (!claimed) throw new Error('Expected a claimed attempt');
      ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id);
      ledger.uncertain(intent.id, claimed.attempt.id, 'ambiguous_transport_failure');
    }
  }
  const result = await agent.processInboundMessage(message);
  return { ...result, modelCalls, routerCalls, chatMode: memory.getChat(chatId)?.agentMode };
}

const reactionFirst = { acknowledgements: 'reaction_preferred' as const };
const textFirst = { acknowledgements: 'short_text_preferred' as const };

describe('acknowledgement-only turns (#333)', () => {
  it('answers the four issue messages with a reaction and no model call', async () => {
    const expected: ReadonlyArray<[string, ClosingKind, string]> = [
      ['تمام ثواني وهرد عليك', 'hold', '👍'],
      ['شكرا', 'thanks', '🙏'],
      ['👍', 'emoji_only', '👍'],
      ['براحتك هشوف وارجعلك', 'hold', '👍'],
    ];
    for (const [text, kind, emoji] of expected) {
      const result = await turn(text, { persona: reactionFirst });
      expect(result.modelCalls).toBe(0);
      expect(result.routerCalls).toBe(0);
      expect(result.decision.action).toBe('reply');
      expect(result.decision.intent).toBe('acknowledgement');
      expect(result.decision.acknowledgement).toMatchObject({ kind, mode: 'reaction' });
      expect(result.decision.suggestedReaction).toBe(emoji);
      expect(result.decision.replyText).toBeUndefined();
      expect(result.shouldSendImmediately).toBe(true);
    }
  });

  it('mirrors a friendly emoji when it is one the agent may send', async () => {
    const result = await turn('❤️', { persona: reactionFirst });
    expect(result.decision.suggestedReaction).toBe('❤️');
  });

  it('writes a couple of words in the persona dialect when the owner prefers text', async () => {
    const thanks = await turn('شكرا', { persona: textFirst });
    expect(thanks.modelCalls).toBe(0);
    expect(thanks.decision.acknowledgement).toEqual({ kind: 'thanks', mode: 'short_text' });
    expect(thanks.decision.replyText).toBe('العفو يا فندم');
    expect(thanks.decision.suggestedReaction).toBeUndefined();
    expect(thanks.shouldSendImmediately).toBe(true);

    const hold = await turn('ثواني', { persona: { ...textFirst, language: 'en' }, lastAgentMessage: 'Your order ships tomorrow' });
    expect(hold.decision.replyText).toBe('No rush');
  });

  it('keeps every short text to four words with no question', async () => {
    for (const language of ['ar-EG', 'ar-SA', 'ar', 'en', 'fr']) {
      for (const text of ['شكرا', 'تمام', 'ثواني', '👍']) {
        const result = await turn(text, { persona: { ...textFirst, language } });
        const reply = result.decision.replyText ?? '';
        expect(reply.length).toBeGreaterThan(0);
        expect(reply.split(/\s+/).length).toBeLessThanOrEqual(4);
        expect(reply).not.toMatch(/[?؟]/);
      }
    }
  });

  it('writes the short text instead when the owner turned reactions off', async () => {
    const result = await turn('شكرا', { persona: { ...reactionFirst, reactions: 'off' } });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.acknowledgement).toEqual({ kind: 'thanks', mode: 'short_text' });
    expect(result.decision.replyText).toBe('العفو يا فندم');
    expect(result.decision.suggestedReaction).toBeUndefined();
  });

  it('keeps today\'s behaviour when acknowledgements are off, which is the default', async () => {
    for (const persona of [{}, { acknowledgements: 'off' as const }]) {
      const result = await turn('شكرا', { persona });
      expect(result.modelCalls).toBe(1);
      expect(result.decision.acknowledgement).toBeUndefined();
    }
  });

  it('always sends a sincere identity question to the model', async () => {
    for (const text of ['انت بوت؟', 'انت بوت', 'are you a real person?']) {
      const result = await turn(text, { persona: reactionFirst });
      expect(result.modelCalls).toBe(1);
      expect(result.decision.acknowledgement).toBeUndefined();
    }
  });

  it('sends a closing word that also asks or tells something to the model', async () => {
    for (const text of ['شكرا بس السعر كام؟', 'تمام، العنوان 15 شارع 9']) {
      const result = await turn(text, { persona: reactionFirst });
      expect(result.modelCalls).toBe(1);
    }
  });

  it('sends "تمام" after a question from the agent to the model, because it answers it', async () => {
    const result = await turn('تمام', { persona: reactionFirst, lastAgentMessage: 'تحب أحجزلك ميعاد بكرة؟' });
    expect(result.modelCalls).toBe(1);
  });

  it('reads the whole last agent turn, so a question in an earlier bubble still counts', async () => {
    const result = await turn('تمام', { persona: reactionFirst, lastAgentMessage: ['تحب نأكد الطلب؟', 'معاك المساعد الآلي للمتجر'] });
    expect(result.modelCalls).toBe(1);
  });

  it('sends a reply that quotes an earlier message to the model', async () => {
    const result = await turn('تمام', { persona: reactionFirst, quoted: true });
    expect(result.modelCalls).toBe(1);
    expect(result.decision.acknowledgement).toBeUndefined();
  });

  it('stops after its own acknowledgement instead of trading thanks forever', async () => {
    const result = await turn('🙏', { persona: textFirst, lastAgentMessage: 'العفو يا فندم' });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.action).toBe('ignore');
    expect(result.decision.acknowledgement).toEqual({ kind: 'emoji_only', mode: 'none' });
    expect(result.decision.replyText).toBeUndefined();
    expect(result.decision.suggestedReaction).toBeUndefined();
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('stops after its own acknowledgement when the owner signs every message', async () => {
    const disclosure = { mode: 'always_signature' as const, text: 'معاك مساعد المتجر الآلي', identityQuestion: 'answer_honestly' as const };
    const result = await turn('🙏', { persona: { ...textFirst, disclosure }, lastAgentMessage: ['العفو يا فندم', 'معاك مساعد المتجر الآلي'] });
    expect(result.decision.action).toBe('ignore');
    expect(result.decision.acknowledgement).toEqual({ kind: 'emoji_only', mode: 'none' });
  });

  it('writes Arabic for any Arabic persona language and English only for English', async () => {
    const cases: ReadonlyArray<[string, string]> = [
      ['ar_EG', 'العفو يا فندم'], ['Egyptian Arabic', 'العفو يا فندم'], ['Arabic', 'عفوًا'], ['العربية', 'عفوًا'], ['ar-AE', 'العفو'],
    ];
    for (const [language, expected] of cases) {
      const result = await turn('شكرا', { persona: { ...textFirst, language } });
      expect(result.decision.replyText).toBe(expected);
    }
    for (const language of ['en-US', 'English']) {
      const result = await turn('thanks', { persona: { ...textFirst, language }, lastAgentMessage: 'Your order ships tomorrow' });
      expect(result.decision.replyText).toBe("You're welcome");
    }
  });

  it('answers in the language of the chat, not only the persona', async () => {
    const arabicChat = await turn('شكرا', { persona: { ...textFirst, language: 'en' } });
    expect(arabicChat.decision.replyText).toBe('عفوًا');
    const englishChat = await turn('👍', { persona: textFirst, lastAgentMessage: 'Your order shipped' });
    expect(englishChat.decision.replyText).toBe('Anytime');
  });

  it('lets a specific casual_chat rule win over a catch-all rule', async () => {
    const policy: PolicyConfig = {
      version: 1,
      defaultAction: 'reply',
      minConfidence: 0.75,
      rules: [
        { id: 'casual', intent: 'casual_chat', effect: 'require_approval', action: 'draft' },
        { id: 'all', intent: '*', effect: 'allow', action: 'reply' },
      ],
    };
    const result = await turn('شكرا', { persona: reactionFirst, policy });
    expect(result.decision.acknowledgement).toBeUndefined();
    expect(result.modelCalls).toBe(1);
  });

  it('does not answer again when the owner already wrote after the customer', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    let modelCalls = 0;
    const gemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify(MODEL_REPLY) };
      },
    };
    const agent = new ModeratorAgent(gemini, memory, { brandId: 'default', persona: { language: 'ar-EG', ...reactionFirst } });
    const chatId = '201000000337@s.whatsapp.net';
    const now = Date.now();
    memory.addMessage({ id: 'agent-337', chatId, sender: 'me', text: AGENT_STATEMENT, timestamp: now - 60_000, isFromMe: true, type: 'text' });
    const message: ChatMessage = { id: 'thanks-337', chatId, sender: chatId, text: 'شكرا', timestamp: now, isFromMe: false, type: 'text' };
    memory.addMessage(message);
    memory.addMessage({ id: 'owner-337', chatId, sender: 'me', text: 'العفو يا فندم', timestamp: now + 500, isFromMe: true, type: 'text' });
    memory.setChatMode(chatId, 'autopilot');
    const result = await agent.processInboundMessage(message);
    expect(result.decision.acknowledgement).toBeUndefined();
    expect(modelCalls).toBe(1);
  });

  it('leaves the turn to the model when the agent turn may be cut off by the history window', async () => {
    const bubbles = ['تحب نحجزلك ميعاد', ...Array.from({ length: 12 }, (_, index) => `تفاصيل الباقة رقم ${'ا'.repeat(index + 1)}`)];
    const result = await turn('تمام', { persona: reactionFirst, lastAgentMessage: bubbles });
    expect(result.modelCalls).toBe(1);
  });

  it('follows a policy that holds every reply by default', async () => {
    const policy: PolicyConfig = { version: 1, defaultAction: 'draft', minConfidence: 0.75, rules: [] };
    const result = await turn('شكرا', { persona: reactionFirst, policy });
    expect(result.decision.acknowledgement).toBeUndefined();
    expect(result.modelCalls).toBe(1);
  });

  it('needs an earlier message from the agent or the owner', async () => {
    const result = await turn('شكرا', { persona: reactionFirst, lastAgentMessage: null });
    expect(result.modelCalls).toBe(1);
  });

  it('leaves groups, copilot and human chats as they are', async () => {
    const group = await turn('شكرا', { persona: reactionFirst, chatId: '120363000000333@g.us' });
    expect(group.modelCalls).toBe(1);
    const copilot = await turn('شكرا', { persona: reactionFirst, mode: 'copilot' });
    expect(copilot.modelCalls).toBe(1);
    expect(copilot.decision.acknowledgement).toBeUndefined();
    const human = await turn('شكرا', { persona: reactionFirst, mode: 'human' });
    expect(human.decision.acknowledgement).toBeUndefined();
    expect(human.shouldSendImmediately).toBe(false);
  });

  it('drafts the short text for the owner when an acknowledgement rule needs approval', async () => {
    const policy: PolicyConfig = {
      version: 1,
      defaultAction: 'reply',
      minConfidence: 0.75,
      rules: [
        { id: 'ack', intent: 'acknowledgement', effect: 'require_approval', action: 'draft' },
        { id: 'casual', intent: 'casual_chat', effect: 'allow', action: 'reply' },
      ],
    };
    const result = await turn('شكرا', { persona: reactionFirst, policy });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.draftCreated?.proposedReply).toBe('العفو يا فندم');
  });

  it('holds the turn for a person when an acknowledgement rule says so', async () => {
    const policy: PolicyConfig = {
      version: 1,
      defaultAction: 'reply',
      minConfidence: 0.75,
      rules: [{ id: 'ack', intent: 'acknowledgement', effect: 'allow', action: 'human' }],
    };
    const result = await turn('شكرا', { persona: reactionFirst, policy });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.action).toBe('human');
    expect(result.decision.acknowledgement).toEqual({ kind: 'thanks', mode: 'held' });
    // Like a "human" policy result on the model path, the turn is held and the chat stays as it is.
    expect(result.chatMode).toBe('autopilot');
  });

  it('sends nothing when an acknowledgement rule denies them', async () => {
    const policy: PolicyConfig = {
      version: 1,
      defaultAction: 'reply',
      minConfidence: 0.75,
      rules: [
        { id: 'ack', intent: 'acknowledgement', effect: 'deny', action: 'ignore' },
        { id: 'casual', intent: 'casual_chat', effect: 'allow', action: 'reply' },
      ],
    };
    const result = await turn('شكرا', { persona: reactionFirst, policy });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.action).toBe('ignore');
    expect(result.decision.acknowledgement).toEqual({ kind: 'thanks', mode: 'held' });
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('lets the model read the return after a hold it reacted to', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    let modelCalls = 0;
    const gemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify(MODEL_REPLY) };
      },
    };
    const agent = new ModeratorAgent(gemini, memory, { brandId: 'default', persona: { language: 'ar-EG', ...reactionFirst } });
    const chatId = '201000000338@s.whatsapp.net';
    const now = Date.now();
    memory.addMessage({ id: 'agent-338', chatId, sender: 'me', text: AGENT_STATEMENT, timestamp: now - 120_000, isFromMe: true, type: 'text' });
    memory.addMessage({ id: 'hold-338', chatId, sender: chatId, text: 'ثواني هشوف', timestamp: now - 60_000, isFromMe: false, type: 'text' });
    memory.addReaction(chatId, 'hold-338', '👍');
    const message: ChatMessage = { id: 'ok-338', chatId, sender: chatId, text: 'تمام', timestamp: now, isFromMe: false, type: 'text' };
    memory.addMessage(message);
    memory.setChatMode(chatId, 'autopilot');
    await agent.processInboundMessage(message);
    expect(modelCalls).toBe(1);
  });

  it('stops after its own reaction instead of answering the next closing', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    let modelCalls = 0;
    const gemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify(MODEL_REPLY) };
      },
    };
    const agent = new ModeratorAgent(gemini, memory, { brandId: 'default', persona: { language: 'ar-EG', ...reactionFirst } });
    const chatId = '201000000336@s.whatsapp.net';
    const now = Date.now();
    memory.addMessage({ id: 'agent-336', chatId, sender: 'me', text: AGENT_STATEMENT, timestamp: now - 120_000, isFromMe: true, type: 'text' });
    memory.addMessage({ id: 'thanks-336', chatId, sender: chatId, text: 'شكرا', timestamp: now - 60_000, isFromMe: false, type: 'text' });
    memory.addReaction(chatId, 'thanks-336', '🙏');
    const message: ChatMessage = { id: 'heart-336', chatId, sender: chatId, text: '❤️', timestamp: now, isFromMe: false, type: 'text' };
    memory.addMessage(message);
    memory.setChatMode(chatId, 'autopilot');
    const result = await agent.processInboundMessage(message);
    expect(modelCalls).toBe(0);
    expect(result.decision.action).toBe('ignore');
    expect(result.decision.acknowledgement).toEqual({ kind: 'emoji_only', mode: 'none' });
  });

  it('still answers thanks after a model reply whose first bubble was "تمام"', async () => {
    const result = await turn('شكرا', { persona: reactionFirst, lastAgentMessage: ['تمام', 'الطلب هيتشحن النهارده'] });
    expect(result.decision.action).toBe('reply');
    expect(result.decision.suggestedReaction).toBe('🙏');
  });

  it('answers an English closing in English when the chat is in English', async () => {
    const result = await turn('thank you so much', { persona: textFirst, lastAgentMessage: 'Your order ships tomorrow morning' });
    expect(result.decision.replyText).toBe("You're welcome");
  });

  it('keeps the persona dialect for a Latin "ok" in an Arabic chat', async () => {
    const result = await turn('ok', { persona: textFirst });
    expect(result.decision.replyText).toBe('تمام');
  });

  it('lets the model read the answer that follows a hold', async () => {
    const result = await turn('تمام', { persona: textFirst, lastAgentMessage: 'براحتك خالص' });
    expect(result.modelCalls).toBe(1);
  });

  it('reads a multi-line message from the owner as a full reply, not an acknowledgement', async () => {
    const result = await turn('شكرا جدا', { persona: textFirst, lastAgentMessage: 'تمام\nهنجهز الطلب ونكلمك بكرة' });
    expect(result.decision.action).toBe('reply');
    expect(result.decision.replyText).toBe('العفو يا فندم');
  });

  it('closes after a reply that carries the default disclosure signature', async () => {
    const disclosure = { mode: 'always_signature' as const, text: '', identityQuestion: 'answer_honestly' as const };
    const signature = 'معاك Assistant، مساعد آلي. تقدر تطلب تكلم حد من الفريق في أي وقت.';
    const result = await turn('شكرا', { persona: { ...reactionFirst, language: 'ar', disclosure }, lastAgentMessage: ['تم شحن طلبك', signature] });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.suggestedReaction).toBe('🙏');
  });

  it('leaves a turn after a voice note from the owner to the model', async () => {
    const result = await turn('تمام', { persona: reactionFirst, lastAgentMessage: '🎤 الطلب جاهز', agentType: 'audio' });
    expect(result.modelCalls).toBe(1);
  });

  it('leaves the turn to the model while a bubble of the agent reply is still waiting to go out', async () => {
    const result = await turn('تمام', { persona: reactionFirst, lastAgentMessage: 'الطلب اتشحن', pendingBubble: 'تحب أبعتلك رقم التتبع؟' });
    expect(result.modelCalls).toBe(1);
  });

  it('leaves the turn to the model when a bubble of the agent reply may have arrived unconfirmed', async () => {
    const result = await turn('تمام', {
      persona: reactionFirst, lastAgentMessage: 'تم شحن طلبك', pendingBubble: 'تحب نبعتلك الفاتورة؟', pendingState: 'uncertain',
    });
    expect(result.modelCalls).toBe(1);
  });

  it('leaves a turn after a photo from the agent to the model', async () => {
    const result = await turn('👍', { persona: reactionFirst, lastAgentMessage: '' });
    expect(result.modelCalls).toBe(1);
  });

  it('reads the agent turn that came before the customer message, not one saved after it', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    let modelCalls = 0;
    const gemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify(MODEL_REPLY) };
      },
    };
    const agent = new ModeratorAgent(gemini, memory, { brandId: 'default', persona: { language: 'ar-EG', ...reactionFirst } });
    const chatId = '201000000335@s.whatsapp.net';
    const now = Date.now();
    const message: ChatMessage = { id: 'm-335', chatId, sender: chatId, text: '👍', timestamp: now, isFromMe: false, type: 'text' };
    memory.addMessage(message);
    memory.addMessage({ id: 'welcome-335', chatId, sender: 'me', text: 'أهلا بيك في المتجر', timestamp: now + 500, isFromMe: true, type: 'text' });
    memory.setChatMode(chatId, 'autopilot');
    const result = await agent.processInboundMessage(message);
    expect(modelCalls).toBe(1);
    expect(result.decision.acknowledgement).toBeUndefined();
  });

  it('accepts the acknowledgements setting in saved settings', () => {
    expect(isPersonaPatch({ acknowledgements: 'off' })).toBe(true);
    expect(isPersonaPatch({ acknowledgements: 'reaction_preferred' })).toBe(true);
    expect(isPersonaPatch({ acknowledgements: 'short_text_preferred' })).toBe(true);
    expect(isPersonaPatch({ acknowledgements: 'always' })).toBe(false);
  });
});

async function deliverWithFailingReaction(failure: Error): Promise<string[]> {
  const agent = await createFableWhatsAppAgent({ dataDir: ':memory:', autoConnect: false });
  const chatId = '201018880334@s.whatsapp.net';
  const texts: string[] = [];
  try {
    const { whatsappClient } = agent;
    if (!whatsappClient) throw new Error('Expected the Baileys transport');
    whatsappClient.sendReaction = async () => {
      throw failure;
    };
    whatsappClient.sendMessage = async (_chat, text) => {
      texts.push(text);
      return { messageId: `native-text-${texts.length}` };
    };
    agent.moderatorAgent.updateSettings({ persona: { language: 'ar-EG', simulateTypingDelay: false, acknowledgements: 'reaction_preferred' } });
    agent.memoryStore.addMessage({
      id: 'agent-334', chatId, sender: 'me', text: AGENT_STATEMENT, timestamp: Date.now() - 60_000, isFromMe: true, type: 'text',
    });
    agent.memoryStore.setChatMode(chatId, 'autopilot');
    const inbound: ChatMessage = { id: 'inbound-334', chatId, sender: chatId, text: 'شكرا', timestamp: Date.now(), isFromMe: false, type: 'text' };
    const handler: unknown = Reflect.get(whatsappClient, 'onMessageCallback');
    if (typeof handler !== 'function') throw new Error('Expected onMessageCallback');
    await handler(inbound, { historical: false });
    await agent.burstAccumulator.flush(chatId);
    return texts;
  } finally {
    await closeTestRuntime(agent);
  }
}

describe('delivering an acknowledgement-only turn (#333)', () => {
  it('sends the reaction alone, through the ledger, with no text message', async () => {
    const agent = await createFableWhatsAppAgent({ dataDir: ':memory:', autoConnect: false });
    const chatId = '201018880333@s.whatsapp.net';
    const reactions: Array<{ chatId: string; messageId: string; emoji: string }> = [];
    const texts: string[] = [];
    try {
      const { whatsappClient } = agent;
      if (!whatsappClient) throw new Error('Expected the Baileys transport');
      whatsappClient.sendReaction = async (chat, messageId, emoji) => {
        reactions.push({ chatId: chat, messageId, emoji });
        return { messageId: 'native-reaction-333' };
      };
      whatsappClient.sendMessage = async (_chat, text) => {
        texts.push(text);
        return { messageId: 'native-text-333' };
      };
      agent.moderatorAgent.updateSettings({ persona: { language: 'ar-EG', acknowledgements: 'reaction_preferred' } });
      agent.memoryStore.addMessage({
        id: 'agent-333', chatId, sender: 'me', text: AGENT_STATEMENT, timestamp: Date.now() - 60_000, isFromMe: true, type: 'text',
      });
      agent.memoryStore.setChatMode(chatId, 'autopilot');
      const inbound: ChatMessage = { id: 'inbound-333', chatId, sender: chatId, text: 'شكرا', timestamp: Date.now(), isFromMe: false, type: 'text' };
      const handler: unknown = Reflect.get(whatsappClient, 'onMessageCallback');
      if (typeof handler !== 'function') throw new Error('Expected onMessageCallback');
      await handler(inbound, { historical: false });
      await agent.burstAccumulator.flush(chatId);
      expect(reactions).toEqual([{ chatId, messageId: 'inbound-333', emoji: '🙏' }]);
      expect(texts).toEqual([]);
    } finally {
      await closeTestRuntime(agent);
    }
  });

  it('writes the short text when the reaction was certainly not sent', async () => {
    const notSent = Object.assign(new Error('socket closed before the send'), { code: 'WHATSAPP_NOT_SENT' });
    expect(await deliverWithFailingReaction(notSent)).toEqual(['العفو يا فندم']);
  });

  it('sends no text when the reaction may have arrived', async () => {
    expect(await deliverWithFailingReaction(new Error('timed out after the socket write'))).toEqual([]);
  });
});
