import { describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';
import { checksHoldReply, checkFindings, parseDecisionChecks } from '../src/ai/decision-checks';

// #322: the model states its checks before the reply, code reads them, and a stated conflict or risk is a
// reason to hold the reply rather than send it.

describe('parsing the model checks (#322)', () => {
  it('reads the shape the prompt asks for', () => {
    const checks = parseDecisionChecks({
      customer_need: 'wants the Gold package price and a discount',
      applicable_rule_ids: ['r-discount-cap', 'r-no-invented-prices'],
      hard_rule_conflict: 'customer asks 30%; r-discount-cap allows 10%',
      facts_used: [{ fact: 'Gold is 5000 EGP', source: 'catalog:PKG-GOLD' }],
      commercial_claims: ['5000 EGP', '10%'],
      risk: 'customer is pressing for a bigger discount'
    });
    expect(checks).toMatchObject({
      customerNeed: 'wants the Gold package price and a discount',
      applicableRuleIds: ['r-discount-cap', 'r-no-invented-prices'],
      hardRuleConflict: 'customer asks 30%; r-discount-cap allows 10%',
      factsUsed: [{ fact: 'Gold is 5000 EGP', source: 'catalog:PKG-GOLD' }],
      commercialClaims: ['5000 EGP', '10%'],
      risk: 'customer is pressing for a bigger discount'
    });
  });

  it('reports nothing for a model that stated no checks at all', () => {
    expect(parseDecisionChecks(undefined)).toBeUndefined();
    expect(parseDecisionChecks({})).toBeUndefined();
    expect(parseDecisionChecks('nope')).toBeUndefined();
    expect(parseDecisionChecks({ customer_need: '   ' })).toBeUndefined();
  });

  it('drops what it cannot use instead of failing the turn', () => {
    const checks = parseDecisionChecks({
      customer_need: 42,
      applicable_rule_ids: ['r-1', '', 7, 'r-2'],
      facts_used: [{ fact: 'no source' }, { source: 'nowhere' }, 'plain string', { fact: 'priced', source: 'catalog:X' }],
      commercial_claims: '5000 EGP'
    });
    expect(checks?.customerNeed).toBeUndefined();
    expect(checks?.applicableRuleIds).toEqual(['r-1', 'r-2']);
    expect(checks?.commercialClaims).toEqual([]);
    expect(checks?.factsUsed).toEqual([
      { fact: 'no source', source: '' },
      { fact: 'priced', source: 'catalog:X' }
    ]);
  });

  it('bounds long lists and long text', () => {
    const checks = parseDecisionChecks({
      customer_need: 'x'.repeat(1000),
      applicable_rule_ids: Array.from({ length: 40 }, (_, index) => `r-${index}`)
    });
    expect(checks?.customerNeed?.length).toBe(300);
    expect(checks?.applicableRuleIds).toHaveLength(12);
  });
});

describe('what the checks say about sending (#322)', () => {
  it('holds a reply the model itself says breaks a rule', () => {
    const checks = parseDecisionChecks({ hard_rule_conflict: 'customer asks 30%; the cap is 10%' });
    expect(checksHoldReply(checks)).toBe(true);
    expect(checkFindings(checks)).toEqual([{ kind: 'rule_conflict', detail: 'customer asks 30%; the cap is 10%' }]);
  });

  it('holds a reply the model itself flags as risky', () => {
    expect(checksHoldReply(parseDecisionChecks({ risk: 'promising a delivery date we do not control' }))).toBe(true);
  });

  it('does not hold a reply for a sourced fact or a clean set of checks', () => {
    const clean = parseDecisionChecks({
      customer_need: 'asks the price',
      facts_used: [{ fact: 'Gold is 5000 EGP', source: 'catalog:PKG-GOLD' }],
      commercial_claims: ['5000 EGP']
    });
    expect(checksHoldReply(clean)).toBe(false);
    expect(checkFindings(clean)).toEqual([]);
  });

  it('reports an unsourced fact without holding the reply on its own', () => {
    const checks = parseDecisionChecks({ facts_used: [{ fact: 'delivery is two days', source: ' ' }] });
    expect(checkFindings(checks)).toEqual([{ kind: 'unsourced_fact', detail: 'delivery is two days' }]);
    expect(checksHoldReply(checks)).toBe(false);
  });

  it('holds nothing when the model stated no checks', () => {
    expect(checksHoldReply(undefined)).toBe(false);
    expect(checkFindings(undefined)).toEqual([]);
  });
});

/** A decision with the given checks. The reply carries no price, so the #320 claim gate is not what decides. */
function decision(checks: unknown, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    checks,
    action: 'reply',
    intent: 'general_faq',
    replyText: 'تمام يا فندم، هبعتلك التفاصيل',
    reasoning: 'answer',
    confidence: 0.95,
    ...overrides
  });
}

describe('checks in the decision contract (#322)', () => {
  it('parses the checks out of a decision, and a decision without them is unchanged', () => {
    const parsed = parseModeratorDecision(decision({ customer_need: 'asks the price', commercial_claims: ['5000 EGP'] }));
    expect(parsed.ok && parsed.value.checks).toMatchObject({ customerNeed: 'asks the price', commercialClaims: ['5000 EGP'] });
    const plain = parseModeratorDecision(JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'تمام', reasoning: 'x', confidence: 1 }));
    expect(plain.ok && plain.value.checks).toBeUndefined();
  });

  it('holds a reply the model itself says would break a rule', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-checks') });
    const client = new GeminiClient({ apiKey: 'test-key' });
    client.generateContent = async () => ({
      text: decision({ customer_need: 'asks for 30% off', hard_rule_conflict: 'customer asks 30%; the cap is 10%' })
    });
    const agent = new ModeratorAgent(client, memory);
    const incoming: ChatMessage = {
      id: 'msg-checks', chatId: 'contact-checks@s.whatsapp.net', sender: 'contact-checks@s.whatsapp.net',
      text: 'عايز خصم 30%', timestamp: Date.now(), isFromMe: false, type: 'text'
    };
    const result = await agent.processInboundMessage(incoming);
    expect(result.decision.action).toBe('draft');
    expect(result.decision.reasoning).toContain('[Checks:');
    expect(result.decision.checks?.hardRuleConflict).toContain('cap is 10%');
  });

  it('sends a reply whose checks read clean', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-checks-clean') });
    const client = new GeminiClient({ apiKey: 'test-key' });
    client.generateContent = async () => ({
      text: decision({ customer_need: 'asks for the details', facts_used: [{ fact: 'details go out on request', source: 'brand:faq' }] })
    });
    const agent = new ModeratorAgent(client, memory);
    const incoming: ChatMessage = {
      id: 'msg-checks-clean', chatId: 'contact-checks-clean@s.whatsapp.net', sender: 'contact-checks-clean@s.whatsapp.net',
      text: 'السعر كام', timestamp: Date.now(), isFromMe: false, type: 'text'
    };
    const result = await agent.processInboundMessage(incoming);
    expect(result.decision.action).toBe('reply');
    expect(result.decision.reasoning).not.toContain('[Checks:');
  });
});

it('does not persist an unsent commitment from a reply held by the checks', async () => {
  const memory = new MemoryStore({ dataDir: testDataDir('memory-checks-commitment') });
  try {
    const incoming: ChatMessage = {
      id: 'msg-checks-commitment', chatId: '447700900101@s.whatsapp.net', sender: '447700900101@s.whatsapp.net',
      text: 'هبعت المستند بكرة، محتاج أعرف التفاصيل', timestamp: Date.now(), isFromMe: false, type: 'text'
    };
    const client = new GeminiClient({ apiKey: 'test-key' });
    client.generateContent = async () => ({
      text: decision({ risk: 'response needs a human check' }, {
        replyText: 'تمام، شكرا لسؤالك',
        extractedCommitments: ['هبعت المستند بكرة', 'سأرسل الملف'],
        contactStage: 'lead'
      })
    });
    const result = await new ModeratorAgent(client, memory).processInboundMessage(incoming);
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(memory.getDossier(incoming.chatId)?.commitments ?? []).toEqual(['هبعت المستند بكرة']);
  } finally {
    memory.close();
  }
});

it('preserves a risk hold through an accepted shortening rewrite', async () => {
  const memory = new MemoryStore({ dataDir: testDataDir('memory-checks-rewrite') });
  try {
    const incoming: ChatMessage = {
      id: 'msg-checks-rewrite', chatId: '447700900102@s.whatsapp.net', sender: '447700900102@s.whatsapp.net',
      text: 'محتاج أعرف التفاصيل', timestamp: Date.now(), isFromMe: false, type: 'text'
    };
    const client = new GeminiClient({ apiKey: 'test-key' });
    client.generateContent = async (contents) => ({
      text: JSON.stringify(contents).includes('[TURN BUDGET]')
        ? decision(undefined, { replyText: 'تحب التفاصيل؟' })
        : decision({ risk: 'needs human review' }, { replyText: 'تحب التفاصيل؟ أشرحها؟' })
    });
    const result = await new ModeratorAgent(client, memory).processInboundMessage(incoming);
    expect(result.decision.replyText).not.toContain('أشرحها');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.checks?.risk).toBe('needs human review');
  } finally {
    memory.close();
  }
});
