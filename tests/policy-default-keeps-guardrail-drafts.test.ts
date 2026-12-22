import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import type { PolicyConfig } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// A saved policy whose default action is "reply" must not undo a draft the moderator's own
// guardrails chose for an intent no rule covers.
const CHAT = '201000000377@s.whatsapp.net';
const DISCLOSURE_TEXT = 'معاك المساعد الآلي.';
const REPLY_BY_DEFAULT: PolicyConfig = { version: 1, defaultAction: 'reply', minConfidence: 0.5, rules: [] };

const memories: MemoryStore[] = [];
afterEach(() => {
  for (const memory of memories.splice(0)) memory.close();
});

async function runTurn(replyText: string, action = 'reply', defaultAction: PolicyConfig['defaultAction'] = 'reply', options: { mode?: 'autopilot' | 'copilot'; confidence?: number } = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  memories.push(memory);
  const gemini = llmProviderFromGeminiStub({
    generateContent: async () => ({
      text: JSON.stringify({ action, intent: 'other', replyText, reasoning: 'answer', confidence: options.confidence ?? 0.95 }),
    }),
  });
  const moderator = new ModeratorAgent(gemini, memory, {
    policy: { ...REPLY_BY_DEFAULT, defaultAction },
    persona: { disclosure: { mode: 'first_message', text: DISCLOSURE_TEXT, identityQuestion: 'answer_honestly' } },
  });
  const message = { id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: 'مين معايا؟', timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
  memory.addMessage(message);
  memory.setChatMode(CHAT, options.mode ?? 'autopilot');
  return moderator.processInboundMessage(message);
}

describe('a saved default of reply keeps guardrail drafts', () => {
  it('holds a reply that claims to be human', async () => {
    const result = await runTurn('أنا إنسان طبعاً، معاك سارة.');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('holds a reply the date check blocked', async () => {
    const result = await runTurn('We are currently in 2019, so the old price holds.');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('never sends a reply the model labels "act" (#448 L6: not an offered action)', async () => {
    for (const text of ['أنا إنسان طبعاً، معاك سارة.', 'We are currently in 2019, so the old price holds.']) {
      const result = await runTurn(text, 'act');
      expect(result.decision.action === 'reply').toBe(false);
      expect(result.shouldSendImmediately).toBe(false);
    }
  });

  it('keeps an unmatched handoff in the owner\'s queue, with the disclosure on its text', async () => {
    for (const defaultAction of ['draft', 'reply'] as const) {
      const result = await runTurn('أهلاً، أقدر أساعدك في إيه؟', 'human', defaultAction);
      expect(result.decision.action).toBe('draft');
      expect(result.draftCreated?.proposedReply).toContain(DISCLOSURE_TEXT);
    }
  });

  it('saves no draft and no facts for a message the model ignores', async () => {
    const result = await runTurn('', 'ignore');
    expect(result.decision.action).toBe('ignore');
    expect(result.draftCreated).toBeUndefined();
  });

  it('adds the disclosure to a copilot draft the policy handed off for low confidence', async () => {
    const result = await runTurn('أهلاً، أقدر أساعدك في إيه؟', 'reply', 'reply', { mode: 'copilot', confidence: 0.3 });
    expect(result.decision.action).toBe('human');
    expect(result.draftCreated?.proposedReply).toContain(DISCLOSURE_TEXT);
  });

  it('still sends an ordinary reply under that default', async () => {
    const result = await runTurn('أهلاً، أقدر أساعدك في إيه؟');
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
  });
});
