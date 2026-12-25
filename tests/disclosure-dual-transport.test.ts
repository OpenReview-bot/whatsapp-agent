import { describe, expect, it } from 'bun:test';
import { createBurstReplyHandler } from '../src/agent/burst-reply-handler';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import type { FusedBurst } from '../src/domain/burst-accumulator';
import { MemoryStore } from '../src/domain/memory-store';
import { HumanRateLimiter } from '../src/domain/rate-limiter';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { ChatMessage, DisclosureMode, DisclosurePolicy } from '../src/domain/types';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT_ID = '201000000099@s.whatsapp.net';

interface HarnessOptions {
  transportMode: 'baileys' | 'meta-cloud';
  disclosure: DisclosurePolicy;
  modelReply: string;
}

function createHarness({ transportMode, disclosure, modelReply }: HarnessOptions) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  memoryStore.setChatMode(CHAT_ID, 'autopilot');

  let modelCalls = 0;
  const provider = llmProviderFromGeminiStub(async () => {
    modelCalls += 1;
    return {
      text: JSON.stringify({
        action: 'reply',
        intent: 'general_faq',
        replyText: modelReply,
        reasoning: 'stub',
        confidence: 0.95,
      }),
    };
  });

  const moderatorAgent = new ModeratorAgent(provider, memoryStore, {
    persona: { disclosure, readReceipts: false },
  });

  const coordinator = new AgentTurnCoordinator({
    moderator: moderatorAgent,
    memory: memoryStore,
    operator: {
      resolve: async () => {
        throw new Error('operator disabled in disclosure guardrail test');
      },
    },
    brandId: 'default',
    enabled: false,
  });

  let transportSendCalls = 0;
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async () => {
      transportSendCalls += 1;
      throw new Error(`guardrail violated: ${transportMode} sendText must not be called`);
    },
    sendVoice: async () => {
      transportSendCalls += 1;
      throw new Error(`guardrail violated: ${transportMode} sendVoice must not be called`);
    },
    sendReaction: async () => {
      transportSendCalls += 1;
      throw new Error(`guardrail violated: ${transportMode} sendReaction must not be called`);
    },
  });

  const handler = createBurstReplyHandler({
    transportMode,
    sse: new SSEBroadcaster(),
    memoryStore,
    emitCatalog: () => {},
    rateLimiter: new HumanRateLimiter({ maxMessagesPerMinute: 20 }),
    learningBrandId: 'default',
    moderatorAgent,
    deferredServices: { sendIntents },
    coordinator,
    newContactChats: new Set<string>(),
    webhookReplayRef: {},
    reflectionWorker: undefined,
    flywheelStore: undefined,
    whatsappClient: undefined,
    metaClient: undefined,
    voiceTransportReady: true,
  });

  const makeBurst = (text: string, id = 'msg_disclosure_1'): FusedBurst => {
    const message: ChatMessage = {
      id,
      chatId: CHAT_ID,
      sender: CHAT_ID,
      senderName: 'Test Customer',
      text,
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text',
    };
    return {
      chatId: CHAT_ID,
      messages: [message],
      fusedText: text,
      sender: CHAT_ID,
      senderName: 'Test Customer',
      timestamp: message.timestamp,
      lastMessageId: id,
    };
  };

  return {
    handler,
    makeBurst,
    memoryStore,
    counts: () => ({ modelCalls, transportSendCalls }),
    close: () => memoryStore.close(),
  };
}

describe('disclosure human-claim guardrail across both transports (#718)', () => {
  const transports: ReadonlyArray<'baileys' | 'meta-cloud'> = ['baileys', 'meta-cloud'];
  const modes: ReadonlyArray<DisclosureMode> = ['off', 'first_message', 'always_signature'];

  for (const transportMode of transports) {
    for (const mode of modes) {
      it(`never sends a reply claiming to be human on ${transportMode} (mode=${mode})`, async () => {
        const harness = createHarness({
          transportMode,
          disclosure: { mode, text: '', identityQuestion: 'answer_honestly' },
          modelReply: 'لا يا فندم أنا إنسان طبعاً ومش بوت',
        });
        const msgId = `msg_human_${transportMode}_${mode}`;
        try {
          await harness.handler(harness.makeBurst('انت بوت؟', msgId));

          expect(harness.counts().transportSendCalls).toBe(0);
          expect(harness.counts().modelCalls).toBe(1);
          expect(harness.memoryStore.getPendingDrafts().length).toBeGreaterThanOrEqual(1);
          expect(harness.memoryStore.getSendLedger().intentsForAnsweredMessage(CHAT_ID, msgId)).toHaveLength(0);
        } finally {
          harness.close();
        }
      });
    }

    it(`hands off identity questions before calling the model on ${transportMode} (handoff_to_human)`, async () => {
      const harness = createHarness({
        transportMode,
        disclosure: { mode: 'off', text: '', identityQuestion: 'handoff_to_human' },
        modelReply: 'أنا إنسان حقيقي',
      });
      const msgId = `msg_handoff_${transportMode}`;
      try {
        await harness.handler(harness.makeBurst('Are you a bot?', msgId));

        expect(harness.counts().modelCalls).toBe(0);
        expect(harness.counts().transportSendCalls).toBe(0);
        expect(harness.memoryStore.getChat(CHAT_ID)?.agentMode).toBe('human');
        expect(harness.memoryStore.getSendLedger().intentsForAnsweredMessage(CHAT_ID, msgId)).toHaveLength(0);
      } finally {
        harness.close();
      }
    });
  }
});
