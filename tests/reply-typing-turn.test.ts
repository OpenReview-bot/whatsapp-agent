import { describe, expect, it } from 'bun:test';
import { createBurstReplyHandler } from '../src/agent/burst-reply-handler';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import type { FusedBurst } from '../src/domain/burst-accumulator';
import { MemoryStore } from '../src/domain/memory-store';
import { HumanRateLimiter } from '../src/domain/rate-limiter';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { AgentMode, ChatMessage } from '../src/domain/types';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201000000077@s.whatsapp.net';

async function refuse(): Promise<never> {
  throw new Error('no send expected in this test');
}

function turnHarness(mode: AgentMode) {
  const events: string[] = [];
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  memoryStore.setChatMode(CHAT, mode);
  const provider = llmProviderFromGeminiStub(async () => {
    events.push('model');
    // A reply claiming to be human is held as a draft, so the turn ends without a send.
    return { text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'لا يا فندم أنا إنسان طبعاً ومش بوت', reasoning: 'stub', confidence: 0.95 }) };
  });
  const moderatorAgent = new ModeratorAgent(provider, memoryStore, {
    persona: { disclosure: { mode: 'off', text: '', identityQuestion: 'answer_honestly' }, readReceipts: false },
  });
  const coordinator = new AgentTurnCoordinator({
    moderator: moderatorAgent, memory: memoryStore,
    operator: { resolve: async () => { throw new Error('operator disabled in this test'); } },
    brandId: 'default', enabled: false,
  });
  const sendIntents = new SendIntentService({ memoryStore, sendText: refuse, sendVoice: refuse, sendReaction: refuse });
  const whatsappClient = new WhatsAppSocketClient();
  whatsappClient.sendChatPresence = async (_chatId, state) => { events.push(state); };
  const handler = createBurstReplyHandler({
    transportMode: 'baileys', sse: new SSEBroadcaster(), memoryStore, emitCatalog: () => {},
    rateLimiter: new HumanRateLimiter({ maxMessagesPerMinute: 20 }), learningBrandId: 'default',
    moderatorAgent, deferredServices: { sendIntents }, coordinator, newContactChats: new Set<string>(),
    webhookReplayRef: {}, reflectionWorker: undefined, flywheelStore: undefined,
    whatsappClient, metaClient: undefined, voiceTransportReady: false,
  });
  const message: ChatMessage = {
    id: `msg_typing_${mode}`, chatId: CHAT, sender: CHAT, senderName: 'Customer',
    text: 'عندكم توصيل؟', timestamp: Date.now(), isFromMe: false, type: 'text',
  };
  const burst: FusedBurst = {
    chatId: CHAT, messages: [message], fusedText: message.text ?? '', sender: CHAT,
    senderName: 'Customer', timestamp: message.timestamp, lastMessageId: message.id,
  };
  return { run: () => handler(burst), events, close: () => memoryStore.close() };
}

describe('reply typing inside a reply turn (#986)', () => {
  it('types while the model works and clears typing when the turn ends with a held draft', async () => {
    const harness = turnHarness('autopilot');
    try {
      await harness.run();
      expect(harness.events).toEqual(['composing', 'model', 'paused']);
    } finally {
      harness.close();
    }
  });

  it('never types in a copilot chat, where nobody will answer on their own', async () => {
    const harness = turnHarness('copilot');
    try {
      await harness.run();
      expect(harness.events.filter((event) => event !== 'model')).toEqual([]);
    } finally {
      harness.close();
    }
  });
});
