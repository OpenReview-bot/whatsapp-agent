import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { planRetrievalIntent } from '../src/ai/retrieval-intent-planner';
import { ContextTierEngine, computeHotnessFactor, computeTimeDecayFactor } from '../src/domain/context-tier-engine';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { registerContextHarnessTools } from '../src/agent/context-harness-tools';
import { extendedMcpToolMap } from '../src/mcp/tools';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected object result');
  }
  return Object.fromEntries(Object.entries(value));
}

function createTempStore(): MemoryStore {
  return new MemoryStore({ dbPath: ':memory:' });
}

describe('RetrievalIntentPlanner (OpenViking-inspired QueryPlanner)', () => {
  it('skips retrieval on trivial Arabic and English greetings and acknowledgments', () => {
    for (const text of ['السلام عليكم', 'صباح الخير', 'تمام', 'شكراً', 'hi', 'ok', '👍']) {
      const plan = planRetrievalIntent(text);
      expect(plan.shouldRetrieve).toBe(false);
      expect(plan.queries).toEqual([]);
    }
  });

  it('activates retrieval on quoted replies even when text is short', () => {
    const plan = planRetrievalIntent('تمام', { hasQuotedReply: true });
    expect(plan.shouldRetrieve).toBe(true);
    expect(plan.queries.length).toBeGreaterThan(0);
  });

  it('emits typed queries for pricing, support, and commitment intents', () => {
    const pricing = planRetrievalIntent('بكام البكج الشهري وهل في خصم؟');
    expect(pricing.shouldRetrieve).toBe(true);
    expect(pricing.intentClass).toBe('pricing_or_offer');
    expect(pricing.queries.some((q) => q.contextType === 'memory')).toBe(true);

    const support = planRetrievalIntent('عندي مشكلة في الطلب وحصل تأخير');
    expect(support.shouldRetrieve).toBe(true);
    expect(support.intentClass).toBe('support_or_objection');
    expect(support.queries[0]?.contextType).toBe('experience');
  });
});

describe('ExperienceEvolutionLedger (cases, trajectories, explicit read attribution)', () => {
  it('records experiences, scrubs credentials, and attributes outcomes only to explicit reads', () => {
    const store = createTempStore();
    try {
      const ledger = store.getExperienceLedger();
      const fakeSecret = ['sk', 'live', '99887766554433221100'].join('-');

      const exp1 = ledger.recordExperienceCase({
        brandId: 'default',
        taskSignature: 'price_objection_vip',
        intent: 'pricing_or_offer',
        title: 'VIP Price Objection Recovery',
        strategy: `Acknowledge value first, offer 10% loyalty bundle instead of flat discount. Never leak ${fakeSecret}`,
        tags: ['pricing', 'vip', 'objection'],
      });

      expect(exp1.uri).toBe('ctx://brands/default/experiences/price_objection_vip');
      expect(exp1.strategyL2).not.toContain(fakeSecret);
      expect(exp1.abstractL0.length).toBeLessThanOrEqual(140);

      // Passive injection must NOT increment outcome counts
      ledger.recordTrajectory({
        brandId: 'default',
        chatId: '201001112222@s.whatsapp.net',
        taskSignature: 'other_task',
        intent: 'general_faq',
        injectedUris: [exp1.uri],
        explicitReadUris: [],
        outcome: 'failed',
      });

      const afterPassive = ledger.getOutcomeDistribution(exp1.uri);
      expect(afterPassive?.total).toBe(0);

      // Explicit read DOES attribute outcome
      ledger.recordTrajectory({
        brandId: 'default',
        chatId: '201001112222@s.whatsapp.net',
        taskSignature: 'price_objection_vip',
        intent: 'pricing_or_offer',
        explicitReadUris: [exp1.uri],
        toolsUsed: ['context.read', 'offer_lab.analyze_unit_economics'],
        outcome: 'success',
        durationMs: 420,
      });

      const dist = ledger.getOutcomeDistribution(exp1.uri);
      expect(dist?.success).toBe(1);
      expect(dist?.total).toBe(1);
      expect(dist?.successRate).toBe(1);

      const recalled = ledger.recallExperiences({
        brandId: 'default',
        query: 'VIP price objection discount',
        intent: 'pricing_or_offer',
      });
      expect(recalled.length).toBe(1);
      expect(recalled[0]?.record.uri).toBe(exp1.uri);
    } finally {
      store.close();
    }
  });
});

describe('ContextTierEngine (L0/L1/L2 progressive loading, time-decay, hotness)', () => {
  it('resolves ctx:// URIs across L0/L1/L2 and protects evergreen preferences from time-decay', async () => {
    const store = createTempStore();
    try {
      const chatId = '201009998888@s.whatsapp.net';
      store.saveDossier({
        chatId,
        name: 'Sara',
        stage: 'qualified',
        facts: ['Prefers evening delivery after 6pm'],
        commitments: ['Send updated catalog tomorrow'],
        updatedAt: Date.now(),
      });

      const pref = await store.consolidateMemory({
        brandId: 'default',
        scope: 'contact',
        scopeId: chatId,
        text: 'Customer prefers Arabic voice notes for complex quotes',
        category: 'preference',
      });

      const oldTimestamp = Date.now() - 60 * 24 * 60 * 60 * 1000;
      const now = Date.now();
      expect(computeTimeDecayFactor(oldTimestamp, 'preference', now, true)).toBe(1);
      expect(computeTimeDecayFactor(oldTimestamp, 'event', now, true)).toBeLessThan(0.5);
      expect(computeHotnessFactor(10)).toBeGreaterThan(computeHotnessFactor(0));

      const explicitReads: string[] = [];
      const engine = new ContextTierEngine({
        memoryStore: store,
        experienceLedger: store.getExperienceLedger(),
        onExplicitRead: (uri) => explicitReads.push(uri),
      });

      const dossierUri = `ctx://contacts/${encodeURIComponent(chatId)}/dossier`;
      const l0 = engine.abstract(dossierUri);
      const l1 = engine.overview(dossierUri);
      const l2 = engine.read(dossierUri);

      expect(l0).toContain('Stage: qualified');
      expect(l1).toContain('[Contact Dossier]');
      expect(l2).toContain('Prefers evening delivery after 6pm');
      expect(explicitReads).toEqual([dossierUri]);

      if (pref.memory) {
        const hits = await engine.find({
          brandId: 'default',
          chatId,
          query: 'Arabic voice notes',
          level: 1,
        });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]?.uri).toContain('/memories/');
        expect(hits[0]?.overviewL1).toBeDefined();
      }
    } finally {
      store.close();
    }
  });
});

describe('Agentic Harness & MCP Context-DB Tools', () => {
  it('executes context.* and experience.* tools in ToolRegistry and MCP tool map', async () => {
    const store = createTempStore();
    const journal = new ActionJournal({ dbPath: ':memory:' });
    try {
      const registry = new ToolRegistry(journal);
      const readEvents: string[] = [];
      registerContextHarnessTools(registry, 'default', {
        memoryStore: store,
        onExplicitRead: (uri) => readEvents.push(uri),
      });

      const ledger = store.getExperienceLedger();
      const exp = ledger.recordExperienceCase({
        brandId: 'default',
        taskSignature: 'delivery_delay_apology',
        intent: 'support_or_objection',
        title: 'Delivery Delay Empathy Protocol',
        strategy: 'Apologize warmly, provide live tracking ETA, and waive next shipping fee.',
      });

      const recallRun = await registry.run({
        brandId: 'default',
        toolName: 'experience.recall',
        input: { query: 'delivery delay tracking' },
        workflowId: 'wf-1',
        idempotencyKey: 'idem-1',
      });
      const recallRes = asRecord(recallRun.output);
      expect(recallRes.total).toBe(1);
      const recallItems = recallRes.items;
      expect(Array.isArray(recallItems)).toBe(true);
      if (Array.isArray(recallItems)) {
        const first = asRecord(recallItems[0]);
        expect(asRecord(first.record).uri).toBe(exp.uri);
      }

      const readRun = await registry.run({
        brandId: 'default',
        toolName: 'context.read',
        input: { uri: exp.uri },
        workflowId: 'wf-1',
        idempotencyKey: 'idem-2',
      });
      const readRes = asRecord(readRun.output);
      expect(readRes.content).toContain('Apologize warmly');
      expect(readEvents).toEqual([exp.uri]);

      const outcomeRun = await registry.run({
        brandId: 'default',
        toolName: 'experience.record_outcome',
        input: {
          chatId: '201001234567@s.whatsapp.net',
          taskSignature: 'delivery_delay_apology',
          intent: 'support_or_objection',
          outcome: 'success',
          explicitReadUris: [exp.uri],
        },
        workflowId: 'wf-1',
        idempotencyKey: 'idem-3',
      });
      const outcomeRes = asRecord(outcomeRun.output);
      expect(outcomeRes.recorded).toBe(true);

      // Verify MCP tools directly with a typed McpToolContext
      const moderator = new ModeratorAgent(
        llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }),
        store
      );
      const mcpCtx: McpToolContext = {
        memoryStore: store,
        whatsappClient: {
          getState: () => ({ state: 'connected', updatedAt: Date.now(), qr: null, phoneNumber: null, name: null }),
        },
        moderatorAgent: moderator,
        getDelivery: () => {
          throw new Error('not used');
        },
      };
      const planTool = extendedMcpToolMap.get('whatsapp_plan_retrieval');
      const statsTool = extendedMcpToolMap.get('whatsapp_experience_stats');
      expect(planTool).toBeDefined();
      expect(statsTool).toBeDefined();
      if (!planTool || !statsTool) throw new Error('Expected MCP tools to be registered');

      const planOut = asRecord(await planTool.handler({ messageText: 'السلام عليكم' }, mcpCtx));
      expect(planOut.shouldRetrieve).toBe(false);

      const statsOut = asRecord(await statsTool.handler({ experienceUri: exp.uri }, mcpCtx));
      expect(statsOut.found).toBe(true);
      const dist = asRecord(statsOut.distribution);
      expect(dist.success).toBe(1);
      expect(dist.total).toBe(1);
    } finally {
      journal.close();
      store.close();
    }
  });
});
