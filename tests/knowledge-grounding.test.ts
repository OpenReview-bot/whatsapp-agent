import { afterEach, describe, expect, it } from 'bun:test';
import type { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { registerKnowledgeTools } from '../src/agent/knowledge-tools';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import {
  claimEvidenceFromTexts,
  commitmentsInTexts,
  unbackedClaimsAgainstEvidence,
  unbackedCommercialClaims
} from '../src/domain/commercial-claims';
import {
  GroundingConsultLedger,
  officialGroundingTexts,
  renderGroundingBlock,
  renderKnowledgeIndex,
  resolveGroundingPlan,
  runGroundingConsult,
  type GroundingEvidence,
  type GroundingSourceSummary
} from '../src/domain/knowledge-grounding';
import { MemoryStore } from '../src/domain/memory-store';
import { SalesAgent } from '../src/sales/sales-agent';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';

// #455: mandatory pre-turn knowledge grounding. Code consults BrandBrain before the model
// speaks, in three honest states; direct-read mode injects a document index instead of search.
const CHAT = '201000000455@s.whatsapp.net';

const closables: Array<{ close(): void }> = [];
afterEach(() => {
  for (const item of closables.splice(0)) item.close();
});

const evidence = (overrides: Partial<GroundingEvidence> = {}): GroundingEvidence => ({
  sourceId: 'a'.repeat(64),
  versionId: 'v-1',
  text: 'الباقة الذهبية سعرها 5000 جنيه وتشمل 10 جلسات.',
  location: 'section:1',
  authority: 'official',
  score: 0.83,
  locator: 'price-list',
  ...overrides
});

const source = (index: number, overrides: Partial<GroundingSourceSummary> = {}): GroundingSourceSummary => ({
  sourceId: `source-${index}`,
  type: 'text',
  locator: `document-${index}`,
  authority: 'official',
  versionId: `version-${index}`,
  lastChecked: 1_700_000_000_000 + index,
  ...overrides
});

describe('grounding plan resolution (#455)', () => {
  const base = { retrievalWarranted: true, knowledgeAvailable: true, sourceCount: 3, toolsAvailable: true };

  it('search mode consults first and mounts search, not read-document', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'search', consultBeforeReply: true });
    expect(plan.mode).toBe('search');
    expect(plan.consultFirst).toBe(true);
    expect(plan.injectIndex).toBe(false);
    expect(plan.mountSearch).toBe(true);
    expect(plan.mountReadDocument).toBe(false);
  });

  it('direct-read injects the index and mounts read-document instead of search', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'direct_read', consultBeforeReply: true });
    expect(plan.mode).toBe('direct_read');
    expect(plan.injectIndex).toBe(true);
    expect(plan.mountReadDocument).toBe(true);
    expect(plan.mountSearch).toBe(false);
    expect(plan.consultFirst).toBe(false);
  });

  it('direct-read with zero sources falls back to search, never silence', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'direct_read', sourceCount: 0 });
    expect(plan.mode).toBe('search');
    expect(plan.fallbackReason).toBe('no_sources');
    expect(plan.consultFirst).toBe(true);
    expect(plan.mountSearch).toBe(true);
    expect(plan.injectIndex).toBe(false);
  });

  it('direct-read without tools falls back to a search consult beside the index', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'direct_read', toolsAvailable: false });
    expect(plan.mode).toBe('direct_read');
    expect(plan.fallbackReason).toBe('tools_unavailable');
    expect(plan.consultFirst).toBe(true);
    expect(plan.injectIndex).toBe(true);
    expect(plan.mountReadDocument).toBe(false);
    expect(plan.mountSearch).toBe(true);
  });

  it('an explicit consultBeforeReply=false disables the consult and the index', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'direct_read', consultBeforeReply: false });
    expect(plan.consultFirst).toBe(false);
    expect(plan.injectIndex).toBe(false);
  });

  it('unwarranted turns (greetings, acks) pay no consult and no index', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'direct_read', retrievalWarranted: false });
    expect(plan.consultFirst).toBe(false);
    expect(plan.injectIndex).toBe(false);
  });

  it('only the strict literals select direct-read; anything else is search', () => {
    for (const mode of ['direct-read', 'DIRECT_READ', 'read', 1, null, undefined]) {
      expect(resolveGroundingPlan({ ...base, knowledgeMode: mode }).mode).toBe('search');
    }
  });

  it('without a knowledge store nothing consults, but tool mounting follows the mode', () => {
    const plan = resolveGroundingPlan({ ...base, knowledgeMode: 'direct_read', knowledgeAvailable: false, sourceCount: undefined });
    expect(plan.consultFirst).toBe(false);
    expect(plan.injectIndex).toBe(false);
    expect(plan.mountReadDocument).toBe(true);
  });
});

describe('grounding block renderer (#455)', () => {
  it('renders evidence with source/version citation and score', () => {
    const block = renderGroundingBlock({ state: 'evidence', evidence: [evidence()], overflow: false, topScore: 0.83 });
    expect(block).toContain('BRAND KNOWLEDGE GROUNDING');
    expect(block).toContain('price-list');
    expect(block).toContain('v-1');
    expect(block).toContain('section:1');
    expect(block).toContain('0.83');
    expect(block).toContain('5000 جنيه');
    expect(block).not.toContain('more matching');
  });

  it('declares overflow instead of silently dropping excerpts', () => {
    const block = renderGroundingBlock({ state: 'evidence', evidence: [evidence()], overflow: true, topScore: 0.83 });
    expect(block).toContain('more matching excerpts exist');
  });

  it('declares per-excerpt truncation', () => {
    const block = renderGroundingBlock({
      state: 'evidence',
      evidence: [evidence({ text: 'x'.repeat(2000) })],
      overflow: false,
      topScore: 0.5
    });
    expect(block).toContain('[excerpt truncated]');
    expect(block.length).toBeLessThan(2000);
  });

  it('searched-but-empty carries the no-invention instruction', () => {
    const block = renderGroundingBlock({ state: 'empty', evidence: [], overflow: false, topScore: null });
    expect(block).toContain('no matching evidence');
    expect(block).toContain('Do not invent');
    expect(block).toContain('confirm with the team');
  });

  it('unavailable names the reason and carries the same instruction', () => {
    const block = renderGroundingBlock({ state: 'unavailable', evidence: [], overflow: false, topScore: null, reason: 'no_sources' });
    expect(block).toContain('unavailable');
    expect(block).toContain('no_sources');
    expect(block).toContain('Do not invent');
  });
});

describe('knowledge index renderer (#455)', () => {
  it('renders a full index inside the budget', () => {
    const index = renderKnowledgeIndex([source(1), source(2)], 600);
    expect(index.detail).toBe('full');
    expect(index.included).toBe(2);
    expect(index.omitted).toBe(0);
    expect(index.text).toContain('document-1');
    expect(index.text).toContain('brand.read_document');
  });

  it('degrades detail in declared steps when the budget is tight', () => {
    const many = Array.from({ length: 40 }, (_, i) => source(i, { locator: `a-very-long-document-locator-${i}-with-extra-words` }));
    const index = renderKnowledgeIndex(many, 600);
    expect(index.detail).not.toBe('full');
    expect(index.text).toContain('detail level:');
    expect(index.text.length).toBeLessThanOrEqual(600 * 4 + 400);
  });

  it('declares omitted sources when even minimal lines do not fit', () => {
    const many = Array.from({ length: 200 }, (_, i) => source(i));
    const index = renderKnowledgeIndex(many, 200);
    expect(index.detail).toBe('truncated');
    expect(index.omitted).toBeGreaterThan(0);
    expect(index.text).toContain('omitted');
    expect(index.included + index.omitted).toBe(200);
  });

  it('renders nothing for zero sources', () => {
    expect(renderKnowledgeIndex([], 600).text).toBe('');
  });
});

describe('pre-turn consult (#455)', () => {
  it('returns evidence with overflow past five excerpts and locator enrichment', async () => {
    const hits = Array.from({ length: 6 }, (_, i) => evidence({ text: `fact ${i}`, score: 0.9 - i * 0.1, locator: undefined }));
    const result = await runGroundingConsult({
      retrieve: async () => ({ evidence: hits, answerability: 'supported' as const, semanticEnabled: false, lexicalIndex: 'fts5' as const }),
      listSources: () => [source(1, { sourceId: 'a'.repeat(64) })]
    }, { brandId: 'default', question: 'السعر؟' });
    expect(result.state).toBe('evidence');
    expect(result.evidence).toHaveLength(5);
    expect(result.overflow).toBe(true);
    expect(result.topScore).toBeCloseTo(0.9);
    expect(result.evidence[0]?.locator).toBe('document-1');
  });

  it('searched-but-empty is its own state when sources exist', async () => {
    const result = await runGroundingConsult({
      retrieve: async () => ({ evidence: [], answerability: 'insufficient' as const, semanticEnabled: false, lexicalIndex: 'fts5' as const }),
      listSources: () => [source(1)]
    }, { brandId: 'default', question: 'السعر؟' });
    expect(result.state).toBe('empty');
    expect(result.topScore).toBeNull();
  });

  it('zero sources is unavailable, and the consult never throws on store errors', async () => {
    const noSources = await runGroundingConsult({
      retrieve: async () => ({ evidence: [], answerability: 'insufficient' as const, semanticEnabled: false, lexicalIndex: 'fts5' as const }),
      listSources: () => []
    }, { brandId: 'default', question: 'السعر؟' });
    expect(noSources.state).toBe('unavailable');
    expect(noSources.reason).toBe('no_sources');

    const broken = await runGroundingConsult({
      retrieve: async () => { throw new Error('db gone'); },
      listSources: () => [source(1)]
    }, { brandId: 'default', question: 'السعر؟' });
    expect(broken.state).toBe('unavailable');
    expect(broken.reason).toBe('store_error');
  });
});

describe('claim backing from grounding evidence (#455, FL-062)', () => {
  it('a price stated in official evidence backs the reply; an invented one does not', () => {
    const backing = claimEvidenceFromTexts(officialGroundingTexts([evidence()]));
    expect(unbackedClaimsAgainstEvidence('الباقة الذهبية بـ 5000 جنيه', backing)).toEqual([]);
    expect(unbackedClaimsAgainstEvidence('الباقة الذهبية بـ 3000 جنيه', backing)).toContain('3000 جنيه');
  });

  it('only official evidence backs claims; working and external excerpts do not', () => {
    const texts = officialGroundingTexts([
      evidence({ authority: 'working' }),
      evidence({ authority: 'external' })
    ]);
    expect(texts).toEqual([]);
    expect(unbackedClaimsAgainstEvidence('الباقة بـ 5000 جنيه', claimEvidenceFromTexts(texts))).toContain('5000 جنيه');
  });

  it('a promise stated in official evidence is backed; an unstated one is held', () => {
    const texts = officialGroundingTexts([evidence({ text: 'التوصيل مجاني داخل القاهرة.' })]);
    const backed = commitmentsInTexts(texts);
    expect(unbackedClaimsAgainstEvidence('التوصيل مجاني ليك', claimEvidenceFromTexts(texts), backed)).toEqual([]);
    expect(unbackedClaimsAgainstEvidence('معاها ضمان سنتين', claimEvidenceFromTexts(texts), backed)).toContain('ضمان');
  });

  it('with no evidence the backed check is exactly the #320 gate', () => {
    for (const reply of ['الباقة بـ 3000 جنيه', 'خصم 30%', 'التوصيل مجاني', 'أهلاً بيك']) {
      expect(unbackedClaimsAgainstEvidence(reply, claimEvidenceFromTexts([]))).toEqual(unbackedCommercialClaims(reply));
    }
  });

  it('an evidence amount with no named currency backs the same amount in any currency', () => {
    const backing = claimEvidenceFromTexts(['الباقة بـ 5000 شامل الضريبة']);
    expect(unbackedClaimsAgainstEvidence('الباقة بـ 5000 جنيه', backing)).toEqual([]);
  });
});

describe('consult ledger (#455)', () => {
  it('records consults and aggregates gaps by intent class', () => {
    const ledger = new GroundingConsultLedger();
    ledger.record({ brandId: 'default', mode: 'search', state: 'evidence', hitCount: 3, topScore: 0.8, overflow: false, intentClass: 'pricing_or_offer' });
    ledger.record({ brandId: 'default', mode: 'search', state: 'empty', hitCount: 0, topScore: null, overflow: false, intentClass: 'pricing_or_offer' });
    ledger.record({ brandId: 'default', mode: 'search', state: 'unavailable', hitCount: 0, topScore: null, overflow: false, intentClass: 'general_inquiry' });
    const summary = ledger.summary('default');
    expect(summary.total).toBe(3);
    expect(summary.byState).toEqual({ evidence: 1, empty: 1, unavailable: 1 });
    const gaps = ledger.gaps('default');
    expect(gaps[0]?.intentClass).toBe('pricing_or_offer');
    expect(gaps[0]?.empty).toBe(1);
  });
});

describe('assistant settings surface (#455)', () => {
  it('accepts the grounding settings and rejects non-literals', () => {
    expect(decodeAssistantSettings({ persona: { knowledgeMode: 'direct_read', consultBeforeReply: false } })).not.toBeNull();
    expect(decodeAssistantSettings({ persona: { knowledgeMode: 'direct-read' } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { consultBeforeReply: 'yes' } })).toBeNull();
  });
});

describe('BrandKnowledgeStore.readDocument (#455)', () => {
  it('reads the current version brand-scoped, with declared truncation', async () => {
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(store);
    const { sourceId } = await store.ingest({ brandId: 'default', type: 'text', locator: 'prices', content: 'الباقة الذهبية 5000 جنيه. '.repeat(50), authority: 'official' });
    const doc = store.readDocument('default', sourceId, { maxChars: 100 });
    expect(doc.found).toBe(true);
    if (doc.found) {
      expect(doc.locator).toBe('prices');
      expect(doc.truncated).toBe(true);
      expect(doc.text.length).toBeLessThanOrEqual(100);
      expect(doc.chunkCount).toBeGreaterThan(0);
    }
    expect(store.readDocument('other-brand', sourceId).found).toBe(false);
    store.retireSource('default', sourceId);
    expect(store.readDocument('default', sourceId).found).toBe(false);
  });
});

interface TurnHarness {
  moderator: ModeratorAgent;
  memory: MemoryStore;
  prompts: string[];
  offeredTools: string[][];
  retrieveCalls: () => number;
}

function moderatorHarness(options: {
  knowledge?: BrandKnowledgeStore;
  persona?: Record<string, unknown>;
  replyText?: string;
  withRegistry?: boolean;
  ledger?: GroundingConsultLedger;
} = {}): TurnHarness {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  closables.push(memory);
  const prompts: string[] = [];
  const offeredTools: string[][] = [];
  const gemini: Pick<GeminiClient, 'generateContent'> = {
    generateContent: async (contents, generateOptions) => {
      prompts.push(contents.flatMap((content) => content.parts.map((part) => part.text ?? '')).join('\n'));
      offeredTools.push((generateOptions?.functionDeclarations ?? []).map((d) => d.name));
      return {
        text: JSON.stringify({
          action: 'reply', intent: 'general_faq',
          replyText: options.replyText ?? 'أهلاً بيك، تحت أمرك',
          reasoning: 'answer', confidence: 0.95
        })
      };
    }
  };
  let retrieveCalls = 0;
  const store = options.knowledge;
  const knowledge = store
    ? {
        retrieve: async (input: { brandId: string; question: string; limit?: number }) => {
          retrieveCalls += 1;
          return store.retrieve(input);
        },
        listSources: (brandId: string) => store.listSources(brandId)
      }
    : undefined;
  let registry: ToolRegistry | undefined;
  if (options.withRegistry) {
    const journal = new ActionJournal({ dbPath: ':memory:' });
    closables.push(journal);
    registry = new ToolRegistry(journal);
    if (options.knowledge) registerKnowledgeTools(registry, 'default', options.knowledge);
  }
  const moderator = new ModeratorAgent(gemini, memory, {
    knowledge,
    groundingLedger: options.ledger,
    toolRegistry: registry,
    persona: options.persona
  });
  return { moderator, memory, prompts, offeredTools, retrieveCalls: () => retrieveCalls };
}

async function runModeratorTurn(harness: TurnHarness, inbound: string, mode: 'autopilot' | 'human' = 'autopilot') {
  const message = {
    id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: inbound,
    timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const
  };
  harness.memory.addMessage(message);
  harness.memory.setChatMode(CHAT, mode);
  return harness.moderator.processInboundMessage(message);
}

describe('moderator pre-turn consult (#455)', () => {
  it('consults BrandBrain before the model call and injects cited evidence', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة الذهبية سعرها 5000 جنيه وتشمل 10 جلسات.', authority: 'official' });
    const harness = moderatorHarness({ knowledge });
    const result = await runModeratorTurn(harness, 'الباقة الذهبية بكام؟');
    expect(harness.retrieveCalls()).toBe(1);
    expect(harness.prompts[0]).toContain('BRAND KNOWLEDGE GROUNDING');
    expect(harness.prompts[0]).toContain('5000 جنيه');
    expect(result.decision.grounding?.state).toBe('evidence');
    expect(result.decision.reasoning).toContain('[Grounding:');
  });

  it('a price grounded in official evidence sends; with an empty KB the same price is held', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة الذهبية سعرها 5000 جنيه.', authority: 'official' });
    const grounded = moderatorHarness({ knowledge, replyText: 'الباقة الذهبية بـ 5000 جنيه' });
    expect((await runModeratorTurn(grounded, 'الباقة بكام؟')).decision.action).toBe('reply');

    const emptyKb = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(emptyKb);
    const ungrounded = moderatorHarness({ knowledge: emptyKb, replyText: 'الباقة الذهبية بـ 5000 جنيه' });
    const held = await runModeratorTurn(ungrounded, 'الباقة بكام؟');
    expect(held.decision.action).toBe('draft');
    expect(held.decision.grounding?.state).toBe('unavailable');
    expect(ungrounded.prompts[0]).toContain('Do not invent');
  });

  it('greetings and human-mode turns pay no consult', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة 5000 جنيه.', authority: 'official' });
    const harness = moderatorHarness({ knowledge });
    await runModeratorTurn(harness, 'السلام عليكم');
    expect(harness.retrieveCalls()).toBe(0);
    await runModeratorTurn(harness, 'الباقة بكام؟', 'human');
    expect(harness.retrieveCalls()).toBe(0);
  });

  it('consultBeforeReply=false keeps the old ungrounded path', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    const harness = moderatorHarness({ knowledge, persona: { consultBeforeReply: false } });
    await runModeratorTurn(harness, 'الباقة بكام؟');
    expect(harness.retrieveCalls()).toBe(0);
    expect(harness.prompts[0]).not.toContain('BRAND KNOWLEDGE GROUNDING');
  });

  it('direct-read injects the index and offers read-document, not search', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة الذهبية سعرها 5000 جنيه.', authority: 'official' });
    const harness = moderatorHarness({ knowledge, persona: { knowledgeMode: 'direct_read' }, withRegistry: true });
    await runModeratorTurn(harness, 'الباقة بكام؟');
    expect(harness.prompts[0]).toContain('price-list');
    expect(harness.prompts[0]).toContain('KNOWLEDGE INDEX');
    const offered = harness.offeredTools.flat();
    expect(offered).toContain('brand.read_document');
    expect(offered).not.toContain('brand.search_knowledge');
    expect(harness.retrieveCalls()).toBe(0);
  });

  it('search mode offers search, not read-document', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة 5000 جنيه.', authority: 'official' });
    const harness = moderatorHarness({ knowledge, withRegistry: true });
    await runModeratorTurn(harness, 'الباقة بكام؟');
    const offered = harness.offeredTools.flat();
    expect(offered).toContain('brand.search_knowledge');
    expect(offered).not.toContain('brand.read_document');
  });

  it('direct-read: a price from a document the model read sends; an unread price is held', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    const { sourceId } = await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة الذهبية سعرها 5000 جنيه.', authority: 'official' });

    const runReadTurn = async (replyText: string) => {
      const memory = new MemoryStore({ dbPath: ':memory:' });
      closables.push(memory);
      const journal = new ActionJournal({ dbPath: ':memory:' });
      closables.push(journal);
      const registry = new ToolRegistry(journal);
      registerKnowledgeTools(registry, 'default', knowledge);
      let turn = 0;
      const gemini: Pick<GeminiClient, 'generateContent'> = {
        generateContent: async () => {
          turn += 1;
          if (turn === 1) return { text: '', functionCalls: [{ name: 'brand.read_document', args: { sourceId } }] };
          return { text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText, reasoning: 'read the price list', confidence: 0.95 }) };
        }
      };
      const moderator = new ModeratorAgent(gemini, memory, { knowledge, toolRegistry: registry, persona: { knowledgeMode: 'direct_read' } });
      const message = { id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: 'الباقة بكام؟', timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
      memory.addMessage(message);
      memory.setChatMode(CHAT, 'autopilot');
      return moderator.processInboundMessage(message);
    };

    const backed = await runReadTurn('الباقة الذهبية بـ 5000 جنيه');
    expect(backed.decision.action).toBe('reply');
    expect(backed.decision.grounding?.state).toBe('evidence');
    expect(backed.decision.grounding?.consultFirst).toBe(false);

    const invented = await runReadTurn('الباقة الذهبية بـ 3000 جنيه');
    expect(invented.decision.action).toBe('draft');
    expect(invented.decision.reasoning).toContain('[Claim gate: 3000 جنيه');
  });

  it('records one ledger entry per consult', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'price-list', content: 'الباقة 5000 جنيه.', authority: 'official' });
    const ledger = new GroundingConsultLedger();
    const harness = moderatorHarness({ knowledge, ledger });
    await runModeratorTurn(harness, 'الباقة بكام؟');
    expect(ledger.summary('default').total).toBe(1);
    expect(ledger.summary('default').byState.evidence).toBe(1);
  });
});

describe('sales agent shares the grounding renderer (#455)', () => {
  it('injects the same grounding block and backs KB-stated prices', async () => {
    const knowledge = new BrandKnowledgeStore({ dbPath: ':memory:' });
    closables.push(knowledge);
    await knowledge.ingest({ brandId: 'default', type: 'text', locator: 'delivery', content: 'رسوم التوصيل 150 جنيه داخل القاهرة.', authority: 'official' });
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    closables.push(catalog, pipeline);
    catalog.upsertItem('default', { sku: 'GOLD', name: 'الباقة الذهبية', category: 'packages', priceCents: 500000, currency: 'EGP', stockCount: 5, benefits: [] });
    const prompts: string[] = [];
    const model: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async (contents) => {
        prompts.push(contents.flatMap((content) => content.parts.map((part) => part.text ?? '')).join('\n'));
        return { text: JSON.stringify({ replyText: 'الباقة بـ 5000 جنيه والتوصيل 150 جنيه', nextStage: 'value_framing', recommendedSkus: ['GOLD'], appliedDiscountPct: 0, needsHumanApproval: false }) };
      }
    };
    const sales = new SalesAgent({ model, catalog, pipeline, knowledge });
    const result = await sales.handleTurn({
      brandId: 'default',
      message: { id: 's1', chatId: CHAT, sender: CHAT, text: 'عايز الباقة الذهبية، التوصيل بكام؟', timestamp: Date.now(), isFromMe: false, type: 'text' }
    });
    expect(prompts[0]).toContain('BRAND KNOWLEDGE GROUNDING');
    expect(prompts[0]).toContain('150 جنيه');
    expect(result.decision.action).toBe('reply');
  });
});
