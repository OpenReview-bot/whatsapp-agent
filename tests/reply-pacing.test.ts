import { describe, expect, it } from 'bun:test';
import { MAX_BUBBLE_WAIT_MS, planReplyBubbles } from '../src/domain/reply-pacing';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #330: the owner's typing-delay settings decide the pause before each bubble that goes out.
const SHORT = 'تمام';
const LONG = 'بخصوص الطلب هجهزهولك وأبعتهولك في خلال ساعة إن شاء الله، ولو في أي تعديل على العنوان أو الميعاد ابعتهولي هنا وأنا هظبطه.';
const REPLY = `${SHORT}\n\n${LONG}`;

describe('reply pacing (#330)', () => {
  it('sends every bubble with no wait when the natural typing delay is off', () => {
    const plan = planReplyBubbles(REPLY, { simulateTypingDelay: false, minTypingDelayMs: 2000, maxTypingDelayMs: 5000 }, 'm1');
    expect(plan.length).toBeGreaterThan(1);
    expect(plan.map((bubble) => bubble.simulatedDelayMs)).toEqual(plan.map(() => 0));
  });

  it('keeps every bubble\'s wait inside the owner\'s range, short and long', () => {
    for (const text of [SHORT, LONG, REPLY, LONG.repeat(4)]) {
      for (const bubble of planReplyBubbles(text, { simulateTypingDelay: true, minTypingDelayMs: 3000, maxTypingDelayMs: 8000 }, 'm1')) {
        expect(bubble.simulatedDelayMs).toBeGreaterThanOrEqual(3000);
        expect(bubble.simulatedDelayMs).toBeLessThanOrEqual(8000);
      }
    }
  });

  it('lets a long bubble wait longer than the old four-second ceiling when the owner allows it', () => {
    const [bubble] = planReplyBubbles(LONG, { simulateTypingDelay: true, minTypingDelayMs: 1000, maxTypingDelayMs: 20_000 }, 'm1');
    expect(bubble?.simulatedDelayMs).toBeGreaterThan(4000);
  });

  it('keeps the bubble text exactly as split', () => {
    const plan = planReplyBubbles(REPLY, { simulateTypingDelay: true, minTypingDelayMs: 2000, maxTypingDelayMs: 5000 }, 'm1');
    expect(plan.map((bubble) => bubble.text).join('')).toBe(`${SHORT}${LONG}`);
  });

  it('never holds one bubble past the send leases, whatever the owner allows', () => {
    const plan = planReplyBubbles(`${LONG.repeat(3)}\n\n${LONG.repeat(3)}\n\n${LONG.repeat(3)}`,
      { simulateTypingDelay: true, minTypingDelayMs: 50_000, maxTypingDelayMs: 60_000 }, 'm1');
    expect(plan).toHaveLength(3);
    expect(plan.map((bubble) => bubble.simulatedDelayMs)).toEqual([MAX_BUBBLE_WAIT_MS, MAX_BUBBLE_WAIT_MS, MAX_BUBBLE_WAIT_MS]);
    expect(MAX_BUBBLE_WAIT_MS * 3).toBeLessThan(30_000);
  });

  it('varies the wait for the same words from one message to the next', () => {
    const settings = { simulateTypingDelay: true, minTypingDelayMs: 0, maxTypingDelayMs: 8000 };
    const waits = new Set(['a', 'b', 'c', 'd', 'e'].map((id) => planReplyBubbles(SHORT, settings, id)[0]?.simulatedDelayMs));
    expect(waits.size).toBeGreaterThan(1);
  });

  it('reports on the decision the total wait that delivery will apply to the reply as sent', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      const agent = new ModeratorAgent(llmProviderFromGeminiStub({
        generateContent: async () => ({ text: JSON.stringify({ action: 'reply', intent: 'greeting', replyText: REPLY, reasoning: 'Greeting', confidence: 0.95 }) })
      }), memory);
      const settings = { simulateTypingDelay: true, minTypingDelayMs: 3000, maxTypingDelayMs: 8000 };
      agent.updatePersona({ ...settings, disclosure: { mode: 'first_message', text: '', identityQuestion: 'answer_honestly' } });
      const message: ChatMessage = { id: 'm1', chatId: 'pacing@s.whatsapp.net', sender: 'pacing', text: 'hello', timestamp: Date.now(), isFromMe: false, type: 'text' };
      const result = await agent.processInboundMessage(message, { dryRun: true });
      expect(result.shouldSendImmediately).toBe(true);
      const sent = result.decision.replyText ?? '';
      expect(sent).not.toBe(REPLY);
      const planned = planReplyBubbles(sent, settings, 'm1').reduce((sum, bubble) => sum + bubble.simulatedDelayMs, 0);
      expect(result.decision.simulatedDelayMs).toBe(planned);

      agent.updatePersona({ simulateTypingDelay: false });
      expect((await agent.processInboundMessage({ ...message, id: 'm2' }, { dryRun: true })).decision.simulatedDelayMs).toBe(0);
    } finally {
      memory.close();
    }
  });
});
