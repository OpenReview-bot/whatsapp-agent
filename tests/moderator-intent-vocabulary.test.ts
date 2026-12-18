import { afterEach, describe, expect, it } from 'bun:test';
import type { GeminiClient } from '../src/ai/gemini-client';
import { DEFAULT_POLICY_CONFIG, ModeratorAgent } from '../src/ai/moderator-agent';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { MODERATOR_INTENTS, POLICY_RULE_INTENTS, SYSTEM_INTENTS } from '../src/domain/moderator-intents';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';

// #317: the intents the prompt offers and the intents the policy rules name are one list, and an
// intent no rule covers becomes a draft on a new install instead of an automatic send.
const DISCOUNT_ASK = 'لو خدت 3 قطع تعملي خصم 30%؟';
const PROMISE = 'تمام، 30% خصم ليك';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

async function turn(modelOutput: Record<string, unknown>, prepare?: (memory: MemoryStore) => void) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  prepare?.(memory);
  const prompts: string[] = [];
  const gemini: Pick<GeminiClient, 'generateContent'> = {
    generateContent: async (contents) => {
      prompts.push(contents.map((c) => c.parts.map((p) => ('text' in p ? p.text : '')).join('')).join('\n'));
      return { text: JSON.stringify(modelOutput) };
    },
  };
  const agent = new ModeratorAgent(gemini, memory, { brandId: 'default' });
  const message = {
    id: 'm-317', chatId: '201000000317@s.whatsapp.net', sender: '201000000317@s.whatsapp.net',
    text: DISCOUNT_ASK, timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const,
  };
  memory.addMessage(message);
  memory.setChatMode(message.chatId, 'autopilot');
  const result = await agent.processInboundMessage(message);
  return { result, prompt: prompts.join('\n') };
}

const output = (overrides: Record<string, unknown>) => ({
  action: 'reply', intent: 'other', replyText: PROMISE, reasoning: 'r', confidence: 0.95, ...overrides,
});

describe('one intent vocabulary for prompt and policy (#317)', () => {
  it('offers the model every intent the default policy has a rule for', async () => {
    const { prompt } = await turn(output({ intent: 'greeting', replyText: 'أهلا' }));

    expect(prompt).toContain(`"intent": "${MODERATOR_INTENTS.join(' | ')}"`);
    // Every default rule names a known intent; model-facing rules are offered
    // to the model, while system intents (acknowledgement, interactive tap)
    // are assigned deterministically and must stay out of the prompt.
    for (const rule of DEFAULT_POLICY_CONFIG.rules) {
      expect(POLICY_RULE_INTENTS).toContain(rule.intent);
      if (!SYSTEM_INTENTS.includes(rule.intent)) expect(MODERATOR_INTENTS).toContain(rule.intent);
    }
    for (const systemIntent of SYSTEM_INTENTS) expect(MODERATOR_INTENTS).not.toContain(systemIntent);
    expect(MODERATOR_INTENTS).toContain('financial_transaction');
  });

  it('reads an invented intent as other', () => {
    const parsed = parseModeratorDecision(JSON.stringify(output({ intent: 'discount_request' })));
    expect(parsed.ok && parsed.value.intent).toBe('other');
  });

  it('refuses a policy rule for an intent the model is never offered', () => {
    const rules = [{ id: 'r', intent: 'discount_request', effect: 'allow', action: 'reply' }];
    expect(decodeAssistantSettings({ policy: { rules } })).toBeNull();
    expect(decodeAssistantSettings({ policy: { rules: [{ ...rules[0], intent: '*' }] } })).not.toBeNull();
    expect(decodeAssistantSettings({ policy: { rules: [{ ...rules[0], intent: 'casual_chat' }] } })).not.toBeNull();
  });
});

describe('unmatched intents become drafts on a new install (#317)', () => {
  for (const intent of ['other', 'discount_request', 'financial_transaction']) {
    it(`holds a "${intent}" reply for the owner`, async () => {
      const { result } = await turn(output({ intent }));

      expect(result.shouldSendImmediately).toBe(false);
      expect(result.decision.action).toBe('draft');
      expect(result.draftCreated?.proposedReply).toContain('30%');
    });
  }

  it('still answers a greeting on its own', async () => {
    const { result } = await turn(output({ intent: 'greeting', replyText: 'أهلا بيك' }));
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('still starts with a saved rule for an intent the model is no longer offered', async () => {
    const legacy = { id: 'consent', intent: 'consent_request', effect: 'require_approval', action: 'draft' };
    const { result } = await turn(output({ intent: 'greeting', replyText: 'أهلا' }), (memory) => {
      memory.saveAssistantSettings('default', { policy: { ...DEFAULT_POLICY_CONFIG, rules: [...DEFAULT_POLICY_CONFIG.rules, legacy] } });
    });
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('keeps the model label in the reasoning when it reads it as other', () => {
    const parsed = parseModeratorDecision(JSON.stringify(output({ intent: 'refund_request', reasoning: 'asks for money back' })));
    expect(parsed.ok && parsed.value.reasoning).toBe('[model intent: refund_request] asks for money back');
  });

  it('keeps the saved default of an existing install', async () => {
    // #320 would hold PROMISE's unbacked discount whatever the policy, so this case uses plain text.
    const { result } = await turn(output({ intent: 'other', replyText: 'تحت أمرك، نبدأ إمتى؟' }), (memory) => {
      memory.saveAssistantSettings('default', { policy: { ...DEFAULT_POLICY_CONFIG, defaultAction: 'reply' } });
    });
    expect(result.shouldSendImmediately).toBe(true);
  });
});
