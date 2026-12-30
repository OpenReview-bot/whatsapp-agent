import { describe, expect, it } from 'bun:test';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { consultCustomerGrounding } from '../src/domain/knowledge-grounding';
import {
  isCompoundAsk, retrievalBudget, retrievalDepthEnabled, retrievalDepthFor,
} from '../src/domain/retrieval-depth';

const settings = (sources: Array<{ sourceId: string; versionId: string }>) => ({
  consultBeforeReply: true, knowledgeMode: 'search' as const, customerKnowledgeSources: sources,
});

describe('retrieval depth (#1098)', () => {
  it('is off unless the flag says otherwise', () => {
    expect(retrievalDepthEnabled({})).toBe(false);
    expect(retrievalDepthEnabled({ WA_RETRIEVAL_DEPTH: '0' })).toBe(false);
    expect(retrievalDepthEnabled({ WA_RETRIEVAL_DEPTH: 'on' })).toBe(true);
  });

  it('searches nothing for a greeting or an acknowledgement', () => {
    expect(retrievalDepthFor({ intentClass: 'trivial_greeting' })).toBe('low');
    expect(retrievalDepthFor({ intentClass: 'trivial_ack' })).toBe('low');
    expect(retrievalBudget('low')).toEqual({ rounds: 0, chunks: 0 });
  });

  it('gives every substantive class the budget the code already used', () => {
    for (const intentClass of ['pricing_or_offer', 'order_or_commitment', 'support_or_objection', 'preference_or_profile', 'general_inquiry'] as const) {
      expect(retrievalDepthFor({ intentClass })).toBe('medium');
    }
    expect(retrievalBudget('medium')).toEqual({ rounds: 1, chunks: 5 });
  });

  it('widens the window for a compound ask, at the same single round', () => {
    expect(retrievalDepthFor({ intentClass: 'pricing_or_offer', compound: true })).toBe('high');
    expect(retrievalBudget('high')).toEqual({ rounds: 1, chunks: 8 });
    expect(retrievalDepthFor({ intentClass: 'trivial_ack', compound: true })).toBe('low');
  });

  it('reads a compound ask from two questions or two intent families', () => {
    expect(isCompoundAsk('لو طلبت قطعتين للمعادي والشحن كام؟ والاستبدال كام؟')).toBe(true);
    expect(isCompoundAsk('two pieces to Maadi, and what if the size is wrong?')).toBe(true);
    expect(isCompoundAsk('الشحن كام للمعادي؟')).toBe(false);
    expect(isCompoundAsk('what time do you open')).toBe(false);
    expect(isCompoundAsk('')).toBe(false);
  });

  it('with the flag on, a greeting reads no chunk and the trace says low', async () => {
    process.env.WA_RETRIEVAL_DEPTH = '1';
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    try {
      const source = await store.ingest({ brandId: 'brand-a', locator: 'hours', type: 'text', authority: 'official', content: 'opening hours 9 to 5' });
      const pins = [{ sourceId: source.sourceId, versionId: source.versionId }];
      const greeting = consultCustomerGrounding(store, settings(pins), 'brand-a', 'السلام عليكم', { intentClass: 'trivial_greeting' });
      expect(greeting.trace).toEqual(expect.objectContaining({ depth: 'low', chunks: 0, hits: 0 }));
      expect(greeting.prompt).not.toContain('opening hours');
      const question = consultCustomerGrounding(store, settings(pins), 'brand-a', 'opening hours', { intentClass: 'general_inquiry' });
      expect(question.trace).toEqual(expect.objectContaining({ depth: 'medium', chunks: 5 }));
      expect(question.prompt).toContain('opening hours 9 to 5');
    } finally {
      delete process.env.WA_RETRIEVAL_DEPTH;
      store.close();
    }
  });

  it('with the flag off, the trace and the read are exactly as before', async () => {
    delete process.env.WA_RETRIEVAL_DEPTH;
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    try {
      const source = await store.ingest({ brandId: 'brand-a', locator: 'hours', type: 'text', authority: 'official', content: 'opening hours 9 to 5' });
      const pins = [{ sourceId: source.sourceId, versionId: source.versionId }];
      const result = consultCustomerGrounding(store, settings(pins), 'brand-a', 'opening hours', { intentClass: 'trivial_greeting' });
      expect(result.trace).toEqual({ mode: 'search', state: 'evidence', hits: 1, truncated: false });
      expect(result.prompt).toContain('opening hours 9 to 5');
    } finally {
      store.close();
    }
  });

  it('reads at most the chunks the budget names, and says when it stopped', async () => {
    process.env.WA_RETRIEVAL_DEPTH = '1';
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    try {
      // Prose chunks are cut at 1000 characters, so eight of them give the budget something to bound.
      const content = Array.from({ length: 8 }, (_, index) => `opening hours branch ${index} `.padEnd(1000, 'x')).join('');
      const source = await store.ingest({ brandId: 'brand-a', locator: 'hours', type: 'text', authority: 'official', content });
      const pins = [{ sourceId: source.sourceId, versionId: source.versionId }];
      const narrow = store.readCustomerKnowledge({ brandId: 'brand-a', mode: 'search', question: 'opening hours', sourceVersions: pins });
      expect(narrow.chunks.length).toBe(5);
      expect(narrow.truncated).toBe(true);
      const wide = store.readCustomerKnowledge({ brandId: 'brand-a', mode: 'search', question: 'opening hours', sourceVersions: pins, limit: 8 });
      expect(wide.chunks.length).toBe(8);
      const through = consultCustomerGrounding(store, settings(pins), 'brand-a', 'opening hours', { intentClass: 'pricing_or_offer' });
      expect(through.trace?.chunks).toBe(5);
      expect(through.trace?.truncated).toBe(true);
    } finally {
      delete process.env.WA_RETRIEVAL_DEPTH;
      store.close();
    }
  });
});
