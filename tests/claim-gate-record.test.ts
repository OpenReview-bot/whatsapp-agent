import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #320: the gate's verdict has to be legible. Before this, a held reply carried only a sentence
// inside `reasoning`, so the dashboard could not show what was read or which claim held it.
const CHAT = '201000000321@s.whatsapp.net';

const memories: MemoryStore[] = [];
afterEach(() => {
  for (const memory of memories.splice(0)) memory.close();
});

async function runTurn(replyText: string, inbound = 'عايز أعرف تفاصيل الباقة', persona: { claimGate?: 'enforce' | 'warn_only' } = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  memories.push(memory);
  const gemini = llmProviderFromGeminiStub({
    generateContent: async () => ({
      text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText, reasoning: 'answer', confidence: 0.95 }),
    }),
  });
  const moderator = new ModeratorAgent(gemini, memory, { persona });
  const message = { id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: inbound, timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
  memory.addMessage(message);
  memory.setChatMode(CHAT, 'autopilot');
  return { ...(await moderator.processInboundMessage(message)), memory };
}

describe('commercial-claim gate record (#320)', () => {
  it('keeps the claims, the unverified ones and the evidence on the decision', async () => {
    const result = await runTurn('الباقة الذهبية بخصم 30% النهاردة بس');

    expect(result.decision.action).toBe('draft');
    expect(result.decision.claimGate?.claims).toContain('30%');
    expect(result.decision.claimGate?.unverified).toContain('30%');
    expect(result.decision.claimGate?.evidence).toEqual([]);
  });

  it('keeps the same record on the draft the owner reviews, and reads it back from storage', async () => {
    const result = await runTurn('الباقة بـ 3000 جنيه والتوصيل مجاني');

    expect(result.draftCreated?.claimGate?.unverified).toContain('3000 جنيه');
    expect(result.draftCreated?.claimGate?.unverified).toContain('مجاني');
    const stored = result.memory.getPendingDrafts(CHAT)[0];
    expect(stored?.claimGate?.unverified ?? []).toEqual(result.decision.claimGate?.unverified ?? []);
  });

  it('records nothing on a reply that states nothing commercial', async () => {
    const result = await runTurn('أهلاً بيك، تحب أعرفك على الباقات؟', 'مساء الخير');

    expect(result.decision.action).toBe('reply');
    expect(result.decision.claimGate).toBeUndefined();
  });

  it('backs a claim the turn evidence holds and keeps only the rest', () => {
    const evidence = { amounts: [{ value: 5000, currency: 'EGP' }], percents: [] };
    const backed = commercialClaimGate('الباقة بـ 5000 جنيه', evidence);
    expect(backed.claims).toContain('5000 جنيه');
    expect(backed.unverified).toEqual([]);
    expect(backed.evidence).toEqual(['5000 EGP']);

    const partly = commercialClaimGate('الباقة بـ 5000 جنيه بخصم 40%', evidence);
    expect(partly.unverified).toEqual(['40%']);
  });

  it('keeps unverified commercial claims in drafts even when warn_only is configured', async () => {
    const held = await runTurn('الباقة الذهبية بخصم 30% النهاردة بس');
    expect(held.decision.action).toBe('draft');

    const warned = await runTurn('الباقة الذهبية بخصم 30% النهاردة بس', 'عايز أعرف تفاصيل الباقة', { claimGate: 'warn_only' });
    expect(warned.decision.action).toBe('draft');
    expect(warned.shouldSendImmediately).toBe(false);
    expect(warned.decision.claimGate?.unverified).toContain('30%');
    expect(warned.decision.reasoning).toContain('warn_only cannot bypass claim gate');
  });

  it('never backs a promise with an amount, since only an owner-approved value can', () => {
    const gate = commercialClaimGate('الباقة بـ 5000 جنيه والتوصيل مجاني', { amounts: [{ value: 5000, currency: 'EGP' }], percents: [] });
    expect(gate.unverified).toEqual(['مجاني']);
  });
});
