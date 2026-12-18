import { afterEach, describe, expect, it } from 'bun:test';
import type { LlmProvider } from '../src/ai/providers/llm-provider';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { MemoryStore } from '../src/domain/memory-store';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesAgent } from '../src/sales/sales-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #320: the whole way through the moderator, not just the seam. A real turn runs the tool loop,
// the official catalog tool answers, and the reply that restates what it returned is sent while a
// reply with a number the catalog never returned is drafted.
const CHAT = '201000000322@s.whatsapp.net';
const BRAND = 'default';

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const handle of open.splice(0)) handle.close();
});

/** A registry whose one official read tool answers with the catalog this turn. */
function catalogRegistry(catalog: unknown): ToolRegistry {
  const journal = new ActionJournal({ dbPath: ':memory:' });
  open.push(journal);
  const registry = new ToolRegistry(journal);
  registry.register(BRAND, {
    name: 'sales.catalog_search',
    kind: 'read',
    scope: 'sales',
    // #439: a customer-lane turn may only execute public-catalog reads.
    customerLane: 'public_catalog',
    description: 'Look up the price of a package',
    trust: 'official',
    validate: (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null,
    execute: async () => catalog,
  });
  return registry;
}

/** First model call asks for the catalog; every later one answers with the decision JSON. */
function loopGemini(replyText: string, action = 'reply'): { gemini: LlmProvider; calls: () => number } {
  let calls = 0;
  const gemini = llmProviderFromGeminiStub({
    generateContent: async () => {
      calls += 1;
      if (calls === 1) {
        return { text: '', functionCalls: [{ name: 'sales.catalog_search', args: { sku: 'gold' } }] };
      }
      return {
        text: JSON.stringify({ action, intent: 'general_faq', replyText, reasoning: 'answer', confidence: 0.95 }),
        functionCalls: [],
      };
    },
  });
  return { gemini, calls: () => calls };
}

async function runTurn(replyText: string, catalog: unknown, action = 'reply') {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  open.push(memory);
  const loop = loopGemini(replyText, action);
  const moderator = new ModeratorAgent(loop.gemini, memory, { toolRegistry: catalogRegistry(catalog), brandId: BRAND });
  const message = { id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: 'عايز أعرف سعر الباقة', timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
  memory.addMessage(message);
  memory.setChatMode(CHAT, 'autopilot');
  const result = await moderator.processInboundMessage(message);
  return { ...result, calls: loop.calls };
}

describe('commercial-claim gate through a real moderator tool loop (#320)', () => {
  const catalog = { items: [{ sku: 'PKG-GOLD', priceCents: 500_000, currency: 'EGP', active: true, stockCount: 5, source: 'manual' }] };

  it('sends a reply that restates the price the catalog tool returned this turn', async () => {
    const result = await runTurn('PKG-GOLD بـ 5000 EGP', catalog);

    expect(result.calls()).toBeGreaterThan(1);
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.claimGate?.evidence).toEqual(['sales.catalog_search: PKG-GOLD 5000 EGP']);
    expect(result.decision.claimGate?.unverified).toEqual([]);
  });

  it('drafts a reply with a price the catalog tool never returned', async () => {
    const result = await runTurn('PKG-GOLD بـ 3000 EGP', catalog);

    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.claimGate?.unverified).toEqual(['3000 EGP']);
    expect(result.draftCreated?.claimGate?.unverified).toEqual(['3000 EGP']);
  });

  it('drafts a discount even when the tool backed the price beside it', async () => {
    const result = await runTurn('PKG-GOLD بـ 5000 EGP بخصم 40%', catalog);

    expect(result.decision.action).toBe('draft');
    expect(result.decision.claimGate?.unverified).toEqual(['40%']);
    expect(result.decision.claimGate?.evidence).toEqual(['sales.catalog_search: PKG-GOLD 5000 EGP']);
  });

  it('drives both ModeratorAgent and SalesAgent priced-reply paths through AgentTurnCoordinator', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    const salesCatalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const salesPipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    open.push(memory, salesCatalog, salesPipeline);

    salesPipeline.saveConfig(BRAND, { enabled: true, maxDiscountPct: 10 });
    salesCatalog.upsertItem(BRAND, {
      sku: 'PKG-GOLD',
      name: 'Gold package',
      category: 'packages',
      priceCents: 500_000,
      currency: 'EGP',
      stockCount: 5,
      benefits: []
    });

    const moderatorLoop = loopGemini('PKG-GOLD بـ 5000 EGP');
    const moderator = new ModeratorAgent(moderatorLoop.gemini, memory, {
      toolRegistry: catalogRegistry(catalog),
      brandId: BRAND
    });
    const salesModel = llmProviderFromGeminiStub({
      generateContent: async () => ({
        text: JSON.stringify({
          replyText: 'PKG-GOLD بـ 3000 EGP',
          nextStage: 'closing',
          recommendedSkus: ['PKG-GOLD'],
          appliedDiscountPct: 0,
          needsHumanApproval: false
        })
      })
    });
    const salesAgent = new SalesAgent({ model: salesModel, catalog: salesCatalog, pipeline: salesPipeline });

    const coordinator = new AgentTurnCoordinator({
      moderator,
      memory,
      operator: { resolve: async () => ({ status: 'clarification', reply: '', evidence: [], workflowId: 'wf-test' }) },
      salesAgent,
      brandId: BRAND,
      enabled: false
    });

    memory.setChatMode(CHAT, 'autopilot');

    // SalesAgent path: unverified price is held as a draft and persisted.
    const salesMsg = {
      id: `m-${crypto.randomUUID()}`,
      chatId: CHAT,
      sender: CHAT,
      text: 'عايز اشتري الباقة الذهبية بس السعر غالي',
      timestamp: Date.now(),
      isFromMe: false,
      isGroup: false,
      type: 'text' as const
    };
    memory.addMessage(salesMsg);
    const salesTurn = await coordinator.processInboundMessage(salesMsg);
    expect(salesTurn.decision.action).toBe('draft');
    expect(salesTurn.shouldSendImmediately).toBe(false);
    expect(salesTurn.decision.claimGate?.unverified).toContain('3000 EGP');
    expect(salesTurn.draftCreated?.claimGate?.unverified).toContain('3000 EGP');

    // ModeratorAgent path (when salesAgent does not claim the turn): catalog-backed price sends.
    const modCoordinator = new AgentTurnCoordinator({
      moderator,
      memory,
      operator: { resolve: async () => ({ status: 'clarification', reply: '', evidence: [], workflowId: 'wf-test' }) },
      brandId: BRAND,
      enabled: false
    });
    const modMsg = {
      id: `m-${crypto.randomUUID()}`,
      chatId: CHAT,
      sender: CHAT,
      text: 'ممكن تفاصيل الباقة؟',
      timestamp: Date.now(),
      isFromMe: false,
      isGroup: false,
      type: 'text' as const
    };
    memory.addMessage(modMsg);
    const modTurn = await modCoordinator.processInboundMessage(modMsg);
    expect(modTurn.decision.action).toBe('reply');
    expect(modTurn.shouldSendImmediately).toBe(true);
    expect(modTurn.decision.claimGate?.unverified).toEqual([]);
  });
});
