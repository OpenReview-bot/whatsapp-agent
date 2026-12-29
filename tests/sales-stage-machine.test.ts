import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SalesAgent,
  SalesCatalogStore,
  SalesPipelineStore,
  analyzeSalesSignals,
  clampToLegalAdvance,
  isLegalTransition,
  isQualified,
  isVacuousNextAction,
  parseQualification,
  StageTransitionError,
  STAGE_TRANSITIONS,
  validNextStages,
  type SalesDealState,
  type SalesStage
} from '../src/sales';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { registerSalesTools } from '../src/sales/sales-tools';
import { testDataDir } from './helpers/test-data-dir';
import { isRecord } from '../src/mcp/records';
import { Hono } from 'hono';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const STAGES: SalesStage[] = ['discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost'];

function recordOut(output: unknown): Record<string, unknown> {
  if (!isRecord(output)) throw new Error('expected a record tool output');
  return output;
}

function dealInput(stage: SalesStage, overrides: Partial<SalesDealState> = {}) {
  return {
    brandId: 'brand-a',
    chatId: 'chat-1',
    stage,
    intentScore: 50,
    detectedSignals: [],
    recommendedSkus: [],
    discountAppliedPct: 0,
    nextBestAction: 'Send the starter bundle quote with delivery date',
    qualification: {},
    ...overrides
  };
}

function makeMessage(text: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: overrides.id ?? `msg-${Date.now()}`,
    chatId: overrides.chatId ?? 'chat-1',
    sender: overrides.sender ?? 'chat-1',
    text,
    timestamp: overrides.timestamp ?? Date.now(),
    isFromMe: overrides.isFromMe ?? false,
    type: overrides.type ?? 'text'
  };
}

describe('#460 stage transition graph', () => {
  test('graph matrix: every from x to pair matches the code-owned graph', () => {
    const expected: Record<SalesStage, SalesStage[]> = {
      discovery: ['value_framing', 'lost'],
      value_framing: ['objection_handling', 'closing', 'lost'],
      objection_handling: ['value_framing', 'closing', 'lost'],
      closing: ['post_sale', 'lost'],
      post_sale: [],
      lost: []
    };
    for (const from of STAGES) {
      expect(validNextStages(from).toSorted()).toEqual(expected[from].toSorted());
      expect([...STAGE_TRANSITIONS[from]].toSorted()).toEqual(expected[from].toSorted());
      for (const to of STAGES) {
        // Same-stage is a no-op success; everything else must be in the graph.
        expect(isLegalTransition(from, to)).toBe(from === to || expected[from].includes(to));
      }
    }
  });

  test('clamp walks the graph to the nearest legal advance and holds at terminal stages', () => {
    expect(clampToLegalAdvance('discovery', 'post_sale')).toBe('value_framing');
    expect(clampToLegalAdvance('discovery', 'closing')).toBe('value_framing');
    expect(clampToLegalAdvance('discovery', 'objection_handling')).toBe('value_framing');
    expect(clampToLegalAdvance('value_framing', 'post_sale')).toBe('closing');
    expect(clampToLegalAdvance('closing', 'objection_handling')).toBe('closing');
    expect(clampToLegalAdvance('value_framing', 'discovery')).toBe('value_framing');
    expect(clampToLegalAdvance('lost', 'closing')).toBe('lost');
    expect(clampToLegalAdvance('post_sale', 'discovery')).toBe('post_sale');
    expect(clampToLegalAdvance('objection_handling', 'value_framing')).toBe('value_framing');
  });

  test('signal detector clamps instead of jumping stages', () => {
    const ready = analyzeSalesSignals('عايز اطلب دلوقتي', 'discovery');
    expect(ready.recommendedStage).toBe('value_framing');
    const objectionAtClosing = analyzeSalesSignals('غالي أوي', 'closing');
    expect(objectionAtClosing.recommendedStage).toBe('closing');
    const lostStays = analyzeSalesSignals('عايز اطلب دلوقتي', 'lost');
    expect(lostStays.recommendedStage).toBe('lost');
  });
});

describe('#460 pipeline store enforcement', () => {
  test('RED: illegal jump discovery -> post_sale is rejected with a teaching error and stage is unchanged', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.upsertDeal(dealInput('discovery'));
    let caught: unknown;
    try {
      store.upsertDeal(dealInput('post_sale'));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StageTransitionError);
    if (!(caught instanceof StageTransitionError)) throw new Error('expected StageTransitionError');
    const teaching = caught.teaching;
    expect(teaching.code).toBe('illegal_stage_transition');
    expect(teaching.current).toBe('discovery');
    expect(teaching.attempted).toBe('post_sale');
    expect(teaching.validNext).toEqual(['value_framing', 'lost']);
    expect(teaching.message).toContain('discovery');
    expect(store.getDeal('brand-a', 'chat-1')?.stage).toBe('discovery');
    store.close();
  });

  test('new deal cannot be created mid-funnel past the first legal advance', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    expect(() => store.upsertDeal(dealInput('closing'))).toThrow(StageTransitionError);
    expect(store.getDeal('brand-a', 'chat-1')).toBeNull();
    const created = store.upsertDeal(dealInput('value_framing'));
    expect(created.stage).toBe('value_framing');
    store.close();
  });

  test('legal walk records append-only history; same-stage update adds no history row', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.upsertDeal(dealInput('discovery'));
    store.upsertDeal(dealInput('discovery', { intentScore: 60 }));
    store.upsertDeal(dealInput('value_framing'), { reason: 'price discussed' });
    store.upsertDeal(dealInput('closing'));
    store.upsertDeal(dealInput('post_sale'));
    const history = store.listStageTransitions('brand-a', 'chat-1');
    expect(history.map((h) => [h.fromStage, h.toStage])).toEqual([
      [null, 'discovery'],
      ['discovery', 'value_framing'],
      ['value_framing', 'closing'],
      ['closing', 'post_sale']
    ]);
    expect(history[1]?.reason).toBe('price discussed');
    expect(history.every((h) => typeof h.at === 'number' && h.at > 0)).toBe(true);
    store.close();
  });

  test('terminal stages are locked for model writes; owner reopen is the only way back', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.upsertDeal(dealInput('discovery'));
    store.confirmLost('brand-a', 'chat-1', 'other');
    expect(() => store.upsertDeal(dealInput('closing'))).toThrow(StageTransitionError);
    expect(() => store.upsertDeal(dealInput('discovery'))).toThrow(StageTransitionError);
    const reopened = store.reopenDeal('brand-a', 'chat-1', 'customer came back');
    expect(reopened.stage).toBe('discovery');
    const history = store.listStageTransitions('brand-a', 'chat-1');
    expect(history.at(-1)).toMatchObject({ fromStage: 'lost', toStage: 'discovery', actor: 'owner' });
    expect(() => store.reopenDeal('brand-a', 'chat-1', 'again')).toThrow(StageTransitionError);
    store.close();
  });

  test('vacuous nextBestAction is rejected in English and Arabic, diacritics ignored', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    expect(isVacuousNextAction('Respond to the customer')).toBe(true);
    expect(isVacuousNextAction('follow up')).toBe(true);
    expect(isVacuousNextAction('الرد على العميل')).toBe(true);
    expect(isVacuousNextAction('الرَّد على العميل')).toBe(true);
    expect(isVacuousNextAction('متابعة العميل')).toBe(true);
    expect(isVacuousNextAction('')).toBe(true);
    expect(isVacuousNextAction('Send the starter bundle quote with delivery date')).toBe(false);
    expect(isVacuousNextAction('Follow up with case study')).toBe(false);
    expect(isVacuousNextAction('ابعت عرض الباقة الأساسية مع ميعاد التوصيل')).toBe(false);
    expect(() => store.upsertDeal(dealInput('discovery', { nextBestAction: 'Respond to the customer' }))).toThrow(/nextBestAction/);
    expect(store.getDeal('brand-a', 'chat-1')).toBeNull();
    store.close();
  });

  test('qualification slots persist, merge, and drive the qualified metric', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    expect(isQualified({})).toBe(false);
    expect(isQualified({ budget: '5k EGP', authority: 'owner', need: 'automation', timeline: 'this week' })).toBe(true);
    expect(parseQualification({ budget: '5k', forged: 'x' })).toBeNull();
    expect(parseQualification({ budget: 'x'.repeat(500) })).toBeNull();
    expect(parseQualification('nope')).toBeNull();
    expect(parseQualification({ budget: '  5k EGP ', need: '' })).toEqual({ budget: '5k EGP' });

    store.upsertDeal(dealInput('discovery', { qualification: { budget: '5k EGP', need: 'automation' } }));
    const merged = store.upsertDeal(dealInput('value_framing', { qualification: { authority: 'owner', timeline: 'this week' } }));
    expect(merged.qualification).toEqual({ budget: '5k EGP', need: 'automation', authority: 'owner', timeline: 'this week' });
    expect(store.getDeal('brand-a', 'chat-1')?.qualified).toBe(true);
    const metrics = store.getMetrics('brand-a');
    expect(metrics.qualifiedDeals).toBe(1);
    expect(metrics.qualificationRate).toBe(1);
    store.close();
  });

  test('v2 through v5 migrate a v1.7.0 database in order and retain the stage CHECK', () => {
    const dir = testDataDir('sales-stage-machine');
    const dbPath = join(dir, 'sales-pipeline.sqlite');
    const fixture = readFileSync(join(import.meta.dir, 'fixtures', 'data-v1.7.0', 'sales-pipeline.sqlite.sql'), 'utf8');
    const seed = new Database(dbPath);
    seed.exec(fixture);
    seed.query(`INSERT INTO sales_deals (brand_id, chat_id, stage, intent_score, detected_signals_json, recommended_skus_json, next_best_action, last_updated_at)
      VALUES ('brand-a', 'chat-legacy', 'closing', 70, '[]', '[]', 'Send contract draft', 1000)`).run();
    seed.query(`INSERT INTO sales_deals (brand_id, chat_id, stage, intent_score, detected_signals_json, recommended_skus_json, next_best_action, last_updated_at)
      VALUES ('brand-a', 'chat-garbage', 'nonsense_stage', 10, '[]', '[]', 'Send contract draft', 1000)`).run();
    seed.close();

    const store = new SalesPipelineStore({ dbPath });
    expect(store.getDeal('brand-a', 'chat-legacy')?.stage).toBe('closing');
    expect(store.getDeal('brand-a', 'chat-garbage')?.stage).toBe('discovery');
    expect(store.getDeal('brand-a', 'chat-legacy')?.qualification).toEqual({});
    store.close();

    const raw = new Database(dbPath);
    const versions = raw.query<{ version: number }, []>(
      `SELECT version FROM schema_migrations WHERE store='sales.pipeline' ORDER BY version`
    ).all();
    expect(versions).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }]);
    const radarTables = raw.query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sales_radar_alerts', 'sales_radar_alert_events') ORDER BY name`
    ).all();
    expect(radarTables).toEqual([{ name: 'sales_radar_alert_events' }, { name: 'sales_radar_alerts' }]);
    expect(() =>
      raw.query(`INSERT INTO sales_deals (brand_id, chat_id, stage, intent_score, detected_signals_json, recommended_skus_json, next_best_action, last_updated_at)
        VALUES ('brand-a', 'chat-x', 'bogus', 1, '[]', '[]', 'x', 1)`).run()
    ).toThrow();
    raw.close();
  });
});

describe('#460 model and tool surfaces', () => {
  test('agent clamps an illegal model jump, teaches in reasoning, and ignores forged identity fields', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            replyText: 'تمام، نبدأ على طول؟',
            nextStage: 'post_sale',
            brandId: 'forged-brand',
            chatId: 'forged-chat',
            recommendedSkus: [],
            appliedDiscountPct: 0,
            needsHumanApproval: false,
            nextBestAction: 'Respond to the customer',
            qualification: { budget: '5k EGP', need: 'automation', authority: 'owner', timeline: 'this week', forged: 'x' }
          })
        })
      }),
      catalog,
      pipeline
    });
    const res = await agent.handleTurn({ brandId: 'default', agentMode: 'autopilot', message: makeMessage('عايز اطلب') });
    expect(res.deal.brandId).toBe('default');
    expect(res.deal.chatId).toBe('chat-1');
    expect(res.deal.stage).toBe('value_framing');
    expect(res.stageTeaching?.code).toBe('illegal_stage_transition');
    expect(res.stageTeaching?.validNext).toEqual(['value_framing', 'lost']);
    expect(res.decision.reasoning).toContain('illegal_stage_transition');
    expect(isVacuousNextAction(res.deal.nextBestAction)).toBe(false);
    // Forged qualification key rejects the whole qualification payload, not the turn.
    expect(res.deal.qualification).toEqual({});
    expect(pipeline.getDeal('default', 'chat-1')?.stage).toBe('value_framing');
    catalog.close();
    pipeline.close();
  });

  test('agent persists clean model qualification and reports qualified', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            replyText: 'أهلاً بك!',
            nextStage: 'value_framing',
            recommendedSkus: [],
            appliedDiscountPct: 0,
            needsHumanApproval: false,
            nextBestAction: 'Send the starter bundle quote with delivery date',
            qualification: { budget: '5k EGP', need: 'automation', authority: 'owner', timeline: 'this week' }
          })
        })
      }),
      catalog,
      pipeline
    });
    const res = await agent.handleTurn({ brandId: 'default', agentMode: 'autopilot', message: makeMessage('بكام؟') });
    expect(res.deal.qualified).toBe(true);
    expect(res.stageTeaching).toBeUndefined();
    catalog.close();
    pipeline.close();
  });

  test('sales.log_deal_stage enforces the strict whitelist and returns teaching errors', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const journal = new ActionJournal({ dbPath: ':memory:' });
    const registry = new ToolRegistry(journal);
    registerSalesTools({ registry, brandId: 'brand-a', catalog, pipeline });
    expect(registry.list('brand-a').map((t) => t.name)).toContain('sales.log_deal_stage');

    const base = { chatId: 'chat-1', stage: 'discovery', intentScore: 40, nextBestAction: 'Send the starter bundle quote' };
    let seq = 0;
    const run = (input: unknown) =>
      registry.run({ brandId: 'brand-a', toolName: 'sales.log_deal_stage', workflowId: 'wf-1', idempotencyKey: `k-${++seq}`, input });

    const expectInvalidTool = async (input: unknown) => {
      const outcome = await run(input).then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
      expect(outcome).toContain('Invalid tool');
    };
    await expectInvalidTool({ ...base, brandId: 'forged' });
    await expectInvalidTool(
      JSON.parse('{"chatId":"chat-1","stage":"discovery","intentScore":40,"nextBestAction":"Send quote now","__proto__":{}}')
    );
    await expectInvalidTool({ ...base, qualification: { budget: '5k', forged: 'x' } });

    const created = await run(base);
    expect(created.status).toBe('confirmed');
    const createdOut = recordOut(created.output);
    expect(createdOut.stage).toBe('discovery');
    expect(createdOut.validNextStages).toEqual(['value_framing', 'lost']);

    const illegal = await run({ ...base, stage: 'post_sale' });
    const illegalOut = recordOut(illegal.output);
    expect(illegalOut.ok).toBe(false);
    expect(illegalOut.code).toBe('illegal_stage_transition');
    expect(illegalOut.current).toBe('discovery');
    expect(illegalOut.validNext).toEqual(['value_framing', 'lost']);
    expect(pipeline.getDeal('brand-a', 'chat-1')?.stage).toBe('discovery');

    const vacuous = await run({ ...base, nextBestAction: 'متابعة العميل' });
    const vacuousOut = recordOut(vacuous.output);
    expect(vacuousOut.ok).toBe(false);
    expect(vacuousOut.code).toBe('vacuous_next_action');
    catalog.close();
    pipeline.close();
    journal.close();
  });

  test('owner routes expose transition history and reopen terminal deals with teaching conflicts', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.upsertDeal(dealInput('discovery'));
    pipeline.confirmLost('brand-a', 'chat-1', 'other');
    const app = new Hono();
    registerSalesRoutes(app, { catalog, pipeline });

    const history = await app.request('/api/brands/brand-a/sales/pipeline/chat-1/transitions');
    expect(history.status).toBe(200);
    const historyBody: unknown = await history.json();
    if (!isRecord(historyBody) || !Array.isArray(historyBody.transitions)) throw new Error('expected transitions');
    expect(historyBody.transitions.map((t) => (isRecord(t) ? t.toStage : null))).toEqual(['discovery', 'lost']);

    const reopened = await app.request('/api/brands/brand-a/sales/pipeline/chat-1/reopen', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'customer returned' })
    });
    expect(reopened.status).toBe(200);
    expect(pipeline.getDeal('brand-a', 'chat-1')?.stage).toBe('discovery');

    const conflict = await app.request('/api/brands/brand-a/sales/pipeline/chat-1/reopen', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(conflict.status).toBe(409);
    const conflictBody: unknown = await conflict.json();
    if (!isRecord(conflictBody) || !isRecord(conflictBody.error)) throw new Error('expected teaching error body');
    expect(conflictBody.error.code).toBe('illegal_stage_transition');
    expect(conflictBody.error.validNext).toEqual(['value_framing', 'lost']);

    const missing = await app.request('/api/brands/brand-a/sales/pipeline/nope/transitions');
    expect(missing.status).toBe(404);
    catalog.close();
    pipeline.close();
  });
});

test('holds the database write lock while reading the stage for a transition', () => {
  const dbPath = join(testDataDir('sales-stage-lock'), 'pipeline.sqlite');
  const pipeline = new SalesPipelineStore({ dbPath });
  const observer = new Database(dbPath);
  observer.exec('PRAGMA busy_timeout=0');
  try {
    pipeline.upsertDeal(dealInput('discovery'));
    const getDeal = pipeline.getDeal.bind(pipeline);
    let concurrentWriteAllowed = false;
    pipeline.getDeal = (brandId, chatId) => {
      const current = getDeal(brandId, chatId);
      try {
        observer.exec('BEGIN IMMEDIATE');
        concurrentWriteAllowed = true;
        observer.exec('ROLLBACK');
      } catch (error) {
        expect((error instanceof Error ? error.message : '')).toMatch(/locked|busy/i);
      }
      return current;
    };
    pipeline.upsertDeal(dealInput('value_framing'));
    expect(concurrentWriteAllowed).toBe(false);
  } finally {
    observer.close();
    pipeline.close();
  }
});
