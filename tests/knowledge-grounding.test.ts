import { describe, expect, it } from 'bun:test';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { consultCustomerGrounding } from '../src/domain/knowledge-grounding';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

for (const mode of ['search', 'direct_read'] as const) {
  describe(`owner-approved versioned customer knowledge: ${mode}`, () => {
    it('only retrieves the approved current official version of the current brand', async () => {
      const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
      try {
        const base = { brandId: 'brand-a', locator: 'public-opening', type: 'text', authority: 'official' } as const;
        const approved = await store.ingest({ ...base, content: 'opening customer hours 9 to 5' });
        const internal = await store.ingest({ ...base, locator: 'ops-notes', content: 'opening internal team notes' });
        const working = await store.ingest({ ...base, locator: 'draft-hours', authority: 'working', content: 'opening unapproved draft' });
        const foreign = await store.ingest({ ...base, brandId: 'brand-b', content: 'opening another brand information' });
        const result = consultCustomerGrounding(store, {
          consultBeforeReply: true, knowledgeMode: mode,
          customerKnowledgeSources: [approved, working, foreign].map(({ sourceId, versionId }) => ({ sourceId, versionId })),
        }, 'brand-a', 'opening hours');
        expect(result.trace?.state).toBe('evidence');
        expect(result.prompt).toContain('customer hours 9 to 5');
        expect(result.prompt).not.toContain('internal team notes');
        expect(result.prompt).not.toContain('unapproved draft');
        expect(result.prompt).not.toContain('another brand information');
        expect(result.prompt).not.toContain(internal.sourceId);
        expect(result.prompt).not.toContain('public-opening');
        expect(decodeAssistantSettings({ persona: { knowledgeMode: mode, customerKnowledgeSources: [approved] } })).toBeNull();
        const onlyApproved = [{ sourceId: approved.sourceId, versionId: approved.versionId }];
        const next = await store.ingest({ ...base, content: 'opening revised text not approved yet' });
        expect(next.versionId).not.toBe(approved.versionId);
        const after = consultCustomerGrounding(store, {
          consultBeforeReply: true, knowledgeMode: mode, customerKnowledgeSources: onlyApproved,
        }, 'brand-a', 'opening hours');
        expect(after.trace?.state).toBe('unavailable');
        expect(after.prompt).not.toContain('revised text');
        expect(store.retireSource('brand-a', next.sourceId)).toBe(true);
        expect(consultCustomerGrounding(store, {
          consultBeforeReply: true, knowledgeMode: mode,
          customerKnowledgeSources: [{ sourceId: next.sourceId, versionId: next.versionId }],
        }, 'brand-a', 'opening hours').trace?.state).toBe('unavailable');
      } finally {
        store.close();
      }
    });
  });
}

it('does not query an unconfigured customer profile and reports a scope-safe store failure', () => {
  const source = { sourceId: 'f'.repeat(64), versionId: '10000000-0000-4000-8000-000000000001' };
  let calls = 0;
  const store = {
    readCustomerKnowledge: () => { calls++; throw new Error('internal credentials path'); },
    readCustomerFactEvidence: () => { calls++; throw new Error('internal credentials path'); },
  };
  expect(consultCustomerGrounding(store, { customerKnowledgeSources: [source] }, 'brand-a', 'hours')).toEqual({ prompt: '' });
  expect(consultCustomerGrounding(store, { consultBeforeReply: true }, 'brand-a', 'hours')).toEqual({ prompt: '' });
  expect(calls).toBe(0);
  const result = consultCustomerGrounding(store, { consultBeforeReply: true, customerKnowledgeSources: [source] }, 'brand-a', 'hours');
  expect(calls).toBe(1);
  expect(result.trace?.state).toBe('unavailable');
  expect(result.prompt).not.toContain('credentials');
});

it('backs a price the pinned official fact states, with the fact as its record source (#320)', async () => {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
  const chatId = '201000000455@s.whatsapp.net';
  try {
    const { sourceId, versionId } = await store.ingest({
      brandId: 'test', type: 'text', authority: 'official', locator: 'approved',
      content: 'opening hours from 9 to 5. The price is 5000 EGP.',
    });
    const prompts: string[] = [];
    const moderator = new ModeratorAgent(llmProviderFromGeminiStub({
      generateContent: async (contents) => {
        prompts.push(JSON.stringify(contents));
        return { text: JSON.stringify({
          action: 'reply', intent: 'general_faq', replyText: 'The price is 5000 EGP', reasoning: 'test', confidence: 0.95
        }) };
      },
    }), memory, { brandId: 'test', knowledge: store });
    moderator.updateSettings({
      persona: { consultBeforeReply: true, knowledgeMode: 'search', customerKnowledgeSources: [{ sourceId, versionId }] },
    });
    const msg = { id: 'grounding', chatId, sender: chatId, text: 'What are the opening hours and the price?', timestamp: Date.now(), isFromMe: false, type: 'text' as const };
    memory.addMessage(msg);
    memory.setChatMode(chatId, 'autopilot');
    const result = await moderator.processInboundMessage(msg);
    expect(prompts.join('\n')).toContain('opening hours from 9 to 5');
    expect(result.decision.grounding?.state).toBe('evidence');
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.claimGate?.records).toEqual([expect.objectContaining({
      claim: '5000 EGP', verdict: 'verified', source: `brandbrain:${sourceId}@${versionId}`,
    })]);
    expect(commercialClaimGate('The price is 5000 EGP').unverified).toEqual(['5000 EGP']);
  } finally {
    store.close();
    memory.close();
  }
});
