import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import {
  DECISION_ENVELOPE_VERSION, buildModeratorEnvelope, envelopeCompleteness, verifyEnvelope
} from '../src/ai/decision-envelope';
import { MemoryStore } from '../src/domain/memory-store';
import type { AgentDecision, ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #214 slice 1: decision envelopes are captured at decision time, keep no customer text, and never change. */
const CHAT = '201000000214@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const message = (text: string, id = 'm-214'): ChatMessage => ({
  id, chatId: CHAT, sender: CHAT, text, timestamp: 1_760_000_000_000, isFromMe: false, type: 'text',
});

const decision = (over: Partial<AgentDecision> = {}): AgentDecision => ({
  action: 'reply', intent: 'price_question', replyText: 'السعر 250 جنيه', reasoning: 'internal reasoning', confidence: 0.9,
  simulatedDelayMs: 0,
  modelRouting: { selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0.8, routerLatencyMs: 3, reason: 'test' },
  promptStamp: { hash: 'h1', layers: [{ layer: 'tenant', versionId: 'pv-1', version: 3 }] },
  rulesInjected: ['rule-price'],
  externalToolCalls: [{
    namespacedName: 'crm__lookup', serverName: 'crm', rawToolName: 'lookup', args: { phone: '+201000000214' },
    risk: 'readOnly', decision: 'execute', ok: false, error: 'customer 201000000214 not found', durationMs: 12,
  }],
  ...over,
});

describe('decision envelope (#214)', () => {
  it('keeps hashes and references, never the customer text, the reply text, tool arguments or errors', () => {
    const envelope = buildModeratorEnvelope(message('بكام الشنطة الحمرا؟'), decision(), 1_000);
    // The chat id is kept on purpose (erasure finds the row by it); nothing else names the contact.
    const stored = JSON.stringify({ evidence: envelope.evidence, verdict: envelope.verdict });
    expect(stored).not.toContain('الشنطة');
    expect(stored).not.toContain('250');
    expect(stored).not.toContain('201000000214');
    expect(stored).not.toContain('+201000000214');
    expect(stored).not.toContain('not found');
    expect(stored).not.toContain('internal reasoning');
    expect(envelope.chatId).toBe(CHAT);
    expect(envelope.envelopeVersion).toBe(DECISION_ENVELOPE_VERSION);
    expect(envelope.evidence.inputMessageId).toBe('m-214');
    expect(envelope.evidence.inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(envelope.evidence.tools).toEqual([{ name: 'crm__lookup', risk: 'readOnly', decision: 'execute', ok: false }]);
    expect(envelope.verdict).toMatchObject({ action: 'reply', intent: 'price_question', replyLength: 'السعر 250 جنيه'.length });
  });

  it('marks missing evidence incomplete instead of replaying on part of it', () => {
    expect(envelopeCompleteness(buildModeratorEnvelope(message('hi'), decision(), 1))).toEqual({ complete: true, missing: [] });
    const partial = buildModeratorEnvelope({ ...message(''), text: '' }, decision({
      promptStamp: undefined, modelRouting: undefined,
      externalToolCalls: [{ namespacedName: 'x__y', serverName: 'x', rawToolName: 'y', args: {}, risk: 'mutating', decision: 'execute' }],
    }), 1);
    expect(envelopeCompleteness(partial)).toEqual({ complete: false, missing: ['input_text', 'prompt_version', 'model', 'tool_outcome'] });
    const degraded = buildModeratorEnvelope(message('hi'), decision({
      promptStamp: { hash: 'h', layers: [], degraded: ['tenant'] },
    }), 1);
    expect(envelopeCompleteness(degraded).missing).toEqual(['prompt_version']);
  });

  it('detects any change to a stored envelope', () => {
    const envelope = buildModeratorEnvelope(message('hi'), decision(), 1);
    expect(verifyEnvelope(envelope)).toBe(true);
    expect(verifyEnvelope({ ...envelope, verdict: { ...envelope.verdict, action: 'human' } })).toBe(false);
  });

  it('stores envelopes insert-only and reads them back unchanged', () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    const store = memory.getDecisionEnvelopeStore();
    const envelope = buildModeratorEnvelope(message('hi'), decision(), 5);
    store.append(envelope);
    expect(() => store.append(envelope)).toThrow();
    expect(() => store.append({ ...envelope, id: 'other', contentHash: '0'.repeat(64) })).toThrow('hash');
    const read = store.get(envelope.id);
    expect(read).toEqual(envelope);
    expect(read && verifyEnvelope(read)).toBe(true);
    expect(store.forInput(CHAT, 'm-214').map((e) => e.id)).toEqual([envelope.id]);
  });

  it('captures one envelope per moderator turn, and none for a dry run', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    const provider = llmProviderFromGeminiStub({
      generateContent: async () => ({ text: JSON.stringify({ action: 'reply', intent: 'casual_chat', replyText: 'أهلًا بيك', reasoning: 'r', confidence: 0.95 }) }),
    });
    const agent = new ModeratorAgent(provider, memory, {
      brandId: 'default',
      persona: { language: 'ar-EG' },
      router: async () => ({ selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0, routerLatencyMs: 0, reason: 'test' }),
    });
    const live = message('أهلا', 'm-live');
    memory.addMessage(live);
    await agent.processInboundMessage(live);
    const dry = message('أهلا تاني', 'm-dry');
    memory.addMessage(dry);
    await agent.processInboundMessage(dry, { dryRun: true });
    const envelopes = memory.getDecisionEnvelopeStore().listForChat(CHAT);
    expect(envelopes.map((e) => e.evidence.inputMessageId)).toEqual(['m-live']);
    expect(JSON.stringify(envelopes)).not.toContain('أهلا');
    expect(envelopes[0] && verifyEnvelope(envelopes[0])).toBe(true);
  });
});
