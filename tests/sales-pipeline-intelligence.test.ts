import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  atRiskRadar,
  buildForecast,
  calibrateStages,
  defaultPipelineSettings,
  intentCalibration,
  lossAnalytics,
  monthlyEquivalentCents,
  resolveProbability,
  routeNextAction,
  timeInStage,
  DEFAULT_LOSS_REASONS,
  type ForecastDeal
} from '../src/sales/pipeline-intelligence';
import {
  LossReasonRequiredError,
  SalesPipelineStore,
  type DealWriteInput
} from '../src/sales/pipeline-store';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { isRecord } from '../src/mcp/records';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesAgent } from '../src/sales/sales-agent';
import type { SalesDealState } from '../src/sales/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0); // 2026-12-16

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('expected a value');
  return value;
}
const DAY = 86_400_000;

function deal(over: Partial<ForecastDeal> = {}): ForecastDeal {
  return {
    chatId: 'c1',
    stage: 'closing',
    intentScore: 80,
    stageEnteredAt: NOW - DAY,
    nextActionState: 'open',
    nextActionDueAt: NOW + DAY,
    ...over
  };
}

describe('#465 forecast math', () => {
  const settings = defaultPipelineSettings('b');

  test('never sums currencies; buckets by expected-close month', () => {
    const f = buildForecast([
      deal({ chatId: 'a', currency: 'EGP', valueCents: 100_000, expectedCloseAt: Date.UTC(2026, 11, 20) }),
      deal({ chatId: 'b', currency: 'USD', valueCents: 50_000, expectedCloseAt: Date.UTC(2027, 0, 5) }),
      deal({ chatId: 'c', currency: 'EGP', valueCents: 200_000, expectedCloseAt: Date.UTC(2026, 11, 28) })
    ], settings, NOW);
    expect(f.currencies.map((c) => c.currency)).toEqual(['EGP', 'USD']);
    const egp = must(f.currencies[0]);
    expect(egp.openValueCents).toBe(300_000);
    expect(egp.weightedCents).toBe(180_000); // closing = 60%
    expect(egp.buckets).toEqual([{ month: '2026-12', deals: 2, valueCents: 300_000, weightedCents: 180_000, recurringMonthlyCents: 0, recurringWeightedMonthlyCents: 0 }]);
    expect(must(must(f.currencies[1]).buckets[0]).month).toBe('2027-01');
  });

  test('missing probability and missing date land in explicit buckets, never silently weighted', () => {
    const noProb = { ...settings, stageProbabilities: { discovery: 10 } };
    const f = buildForecast([
      deal({ chatId: 'a', currency: 'EGP', valueCents: 10_000, expectedCloseAt: NOW + DAY }),
      deal({ chatId: 'b', stage: 'discovery', currency: 'EGP', valueCents: 20_000 })
    ], noProb, NOW);
    const egp = must(f.currencies[0]);
    expect(egp.semProbabilidade).toEqual({ deals: 1, valueCents: 10_000 });
    expect(egp.semData).toEqual({ deals: 1, valueCents: 20_000, weightedCents: 2_000 });
    expect(egp.weightedCents).toBe(2_000);
  });

  test('currency-less and value-less deals are explicit, quoted total is the value fallback', () => {
    const f = buildForecast([
      deal({ chatId: 'a', quotedTotalCents: 7_500, expectedCloseAt: NOW + DAY }),
      deal({ chatId: 'b', currency: 'EGP' })
    ], settings, NOW);
    const unknown = must(f.currencies.find((c) => c.currency === 'UNKNOWN'));
    expect(unknown.openValueCents).toBe(7_500);
    expect(must(f.currencies.find((c) => c.currency === 'EGP')).semValor.deals).toBe(1);
  });

  test('recurring is normalized monthly and reported side-by-side, never added to one-off', () => {
    expect(monthlyEquivalentCents(12_000, 'yearly')).toBe(1_000);
    expect(monthlyEquivalentCents(3_000, 'quarterly')).toBe(1_000);
    expect(monthlyEquivalentCents(1_000, 'weekly')).toBe(4_333);
    const f = buildForecast([
      deal({ chatId: 'a', currency: 'EGP', valueCents: 100_000, recurringValueCents: 12_000, recurringPeriod: 'yearly', expectedCloseAt: NOW + DAY })
    ], settings, NOW);
    const egp = must(f.currencies[0]);
    expect(egp.openValueCents).toBe(100_000);
    expect(egp.recurringMonthlyCents).toBe(1_000);
    expect(egp.recurringWeightedMonthlyCents).toBe(600);
  });

  test('closed deals are excluded; explicit probability beats stage; intent source is opt-in', () => {
    const f = buildForecast([
      deal({ chatId: 'a', stage: 'post_sale', currency: 'EGP', valueCents: 999 }),
      deal({ chatId: 'b', stage: 'lost', currency: 'EGP', valueCents: 999 }),
      deal({ chatId: 'c', currency: 'EGP', valueCents: 10_000, probabilityPct: 25, expectedCloseAt: NOW + DAY })
    ], settings, NOW);
    expect(f.currencies).toHaveLength(1);
    expect(must(f.currencies[0]).weightedCents).toBe(2_500);
    expect(resolveProbability(deal({ intentScore: 42 }), { ...settings, probabilitySource: 'intent_when_present' })).toEqual({ pct: 42, source: 'intent' });
    expect(resolveProbability(deal({ intentScore: 42 }), settings)).toEqual({ pct: 60, source: 'stage' });
  });

  test('intent drift disables intent weighting instead of silently trusting it', () => {
    const driftSettings = { ...settings, probabilitySource: 'intent_when_present' as const };
    const f = buildForecast([deal({ currency: 'EGP', valueCents: 10_000, intentScore: 90, expectedCloseAt: NOW + DAY })], driftSettings, NOW, { intentDriftFlagged: true });
    expect(must(f.currencies[0]).weightedCents).toBe(6_000); // stage 60%, not intent 90%
    expect(f.warnings).toContain('intent_drift_flagged_stage_probabilities_used');
  });

  test('monthly goal progress counts won-this-month plus weighted forecast for the month', () => {
    const goalSettings = { ...settings, monthlyGoalCents: 100_000, monthlyGoalCurrency: 'EGP' };
    const f = buildForecast([
      deal({ chatId: 'a', currency: 'EGP', valueCents: 100_000, expectedCloseAt: Date.UTC(2026, 11, 20) }),
      deal({ chatId: 'b', stage: 'post_sale', currency: 'EGP', valueCents: 40_000, outcomeAt: Date.UTC(2026, 11, 3) })
    ], goalSettings, NOW);
    const goal = must(must(f.currencies[0]).goal);
    expect(goal.wonThisMonthCents).toBe(40_000);
    expect(goal.forecastThisMonthWeightedCents).toBe(60_000);
    expect(goal.progressPct).toBe(100);
  });
});

describe('#465 calibration', () => {
  test('stage win rates are suggest-only and suppressed below the sample floor', () => {
    const settings = { ...defaultPipelineSettings('b'), calibrationSampleFloor: 5, calibrationWindowDays: 180 };
    const histories = [
      ...Array.from({ length: 6 }, (_, i) => ({ stagesVisited: ['discovery', 'closing'] as const, outcome: 'won' as const, closedAt: NOW - i * DAY })),
      ...Array.from({ length: 4 }, (_, i) => ({ stagesVisited: ['discovery', 'closing'] as const, outcome: 'lost' as const, closedAt: NOW - i * DAY })),
      { stagesVisited: ['value_framing'] as const, outcome: 'lost' as const, closedAt: NOW - DAY },
      { stagesVisited: ['closing'] as const, outcome: 'won' as const, closedAt: NOW - 400 * DAY } // outside window
    ];
    const rows = calibrateStages(histories.map((h) => ({ stagesVisited: [...h.stagesVisited], outcome: h.outcome, closedAt: h.closedAt })), settings, NOW);
    const closing = must(rows.find((r) => r.stage === 'closing'));
    expect(closing).toMatchObject({ sampleSize: 10, wins: 6, winRatePct: 60, suggestedPct: 60, suppressed: false, currentPct: 60 });
    const framing = must(rows.find((r) => r.stage === 'value_framing'));
    expect(framing).toMatchObject({ sampleSize: 1, suggestedPct: null, suppressed: true });
  });

  test('intentScore deciles expose drift instead of hiding it', () => {
    const samples = [
      ...Array.from({ length: 10 }, () => ({ intentScore: 95, outcome: 'lost' as const, closedAt: NOW - DAY })),
      ...Array.from({ length: 10 }, () => ({ intentScore: 55, outcome: 'won' as const, closedAt: NOW - DAY }))
    ];
    const report = intentCalibration(samples, { sampleFloor: 5, windowDays: 180 }, NOW);
    expect(report.deciles.find((d) => d.decile === 9)).toMatchObject({ sampleSize: 10, wins: 0, actualRatePct: 0, drift: true });
    expect(report.deciles.find((d) => d.decile === 5)).toMatchObject({ sampleSize: 10, wins: 10, actualRatePct: 100, drift: true });
    expect(report.driftFlagged).toBe(true);
    const thin = intentCalibration(samples.slice(0, 3), { sampleFloor: 5, windowDays: 180 }, NOW);
    expect(thin.driftFlagged).toBe(false);
    expect(thin.deciles.every((d) => d.sampleSize < 5 ? d.actualRatePct === null : true)).toBe(true);
  });
});

describe('#465 loss taxonomy and radar', () => {
  test('loss analytics group by reason x category x stage-where-lost x currency', () => {
    const rows = lossAnalytics([
      { lostReason: 'price_too_high', lostFromStage: 'closing', currency: 'EGP', valueCents: 10_000 },
      { lostReason: 'price_too_high', lostFromStage: 'closing', currency: 'EGP', valueCents: 5_000 },
      { lostReason: 'price_too_high', lostFromStage: 'closing', currency: 'USD', valueCents: 7_000 },
      { lostReason: 'no_response', lostFromStage: 'discovery', currency: undefined, valueCents: undefined }
    ], DEFAULT_LOSS_REASONS);
    expect(rows).toContainEqual({ reason: 'price_too_high', category: 'price', lostFromStage: 'closing', currency: 'EGP', deals: 2, valueCents: 15_000 });
    expect(rows).toContainEqual({ reason: 'no_response', category: 'no_response', lostFromStage: 'discovery', currency: 'UNKNOWN', deals: 1, valueCents: 0 });
  });

  test('radar flags cooling, no-next-step, overdue actions and expired proposals at boundaries', () => {
    const settings = defaultPipelineSettings('b'); // closing cooling = 3 days
    const radar = atRiskRadar([
      deal({ chatId: 'cold', stageEnteredAt: NOW - 3 * DAY - 1 }),
      deal({ chatId: 'edge', stageEnteredAt: NOW - 3 * DAY }),
      deal({ chatId: 'nostep', nextActionState: 'none', nextActionDueAt: undefined }),
      deal({ chatId: 'overdue', nextActionDueAt: NOW - 1 }),
      deal({ chatId: 'expired', quoteExpiresAt: NOW - 1 }),
      deal({ chatId: 'won', stage: 'post_sale', stageEnteredAt: NOW - 90 * DAY })
    ], settings, NOW);
    const byChat = new Map(radar.map((r) => [r.chatId, r.risks.map((x) => x.code)]));
    expect(byChat.get('cold')).toContain('cooling');
    expect(byChat.has('edge')).toBe(false);
    expect(byChat.get('nostep')).toContain('no_next_step');
    expect(byChat.get('overdue')).toContain('next_action_overdue');
    expect(byChat.get('expired')).toContain('proposal_expired');
    expect(byChat.has('won')).toBe(false);
  });

  test('next-action routing applies to the single active deal and inboxes ambiguity', () => {
    expect(routeNextAction([{ chatId: 'a', stage: 'closing' }])).toEqual({ status: 'applied', chatId: 'a' });
    expect(routeNextAction([])).toEqual({ status: 'inbox', reason: 'no_active_deal' });
    expect(routeNextAction([
      { chatId: 'a', stage: 'closing' },
      { chatId: 'b', stage: 'discovery' },
      { chatId: 'c', stage: 'lost' }
    ])).toEqual({ status: 'inbox', reason: 'ambiguous_active_deals' });
  });

  test('time-in-stage reconstructs from events with stage snapshots', () => {
    const result = timeInStage([
      { toStage: 'discovery', at: NOW - 10 * DAY },
      { toStage: 'value_framing', at: NOW - 6 * DAY },
      { toStage: 'closing', at: NOW - 1 * DAY }
    ], NOW);
    expect(result.perStageMs.discovery).toBe(4 * DAY);
    expect(result.perStageMs.value_framing).toBe(5 * DAY);
    expect(result.currentStage).toBe('closing');
    expect(result.currentStageAgeMs).toBe(DAY);
  });
});

function baseDeal(over: Partial<SalesDealState> = {}): DealWriteInput {
  return {
    brandId: 'b1',
    chatId: 'chat-1',
    stage: 'discovery',
    intentScore: 50,
    detectedSignals: [],
    recommendedSkus: [],
    discountAppliedPct: 0,
    nextBestAction: 'ask about budget',
    ...over
  };
}

function moveToClosing(store: SalesPipelineStore, overrides: Partial<SalesDealState> = {}): SalesDealState {
  const seed = baseDeal(overrides);
  if (!store.getDeal(seed.brandId, seed.chatId)) store.upsertDeal({ ...seed, stage: 'discovery' });
  store.upsertDeal({ ...seed, stage: 'value_framing' });
  return store.upsertDeal({ ...seed, stage: 'closing' });
}

describe('#465 store: events, loss gate, checklists, inbox', () => {
  test('stage changes append events and stageEnteredAt only moves on stage change', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const first = store.upsertDeal(baseDeal({ valueCents: 10_000, currency: 'egp', expectedCloseAt: NOW + DAY }));
    expect(first.currency).toBe('EGP');
    expect(first.stageEnteredAt).toBe(first.createdAt);
    const sameStage = store.upsertDeal(baseDeal({ intentScore: 55 }));
    expect(sameStage.stageEnteredAt).toBe(first.stageEnteredAt);
    const moved = moveToClosing(store);
    expect(moved.stageEnteredAt).toBeGreaterThanOrEqual(first.stageEnteredAt);
    const events = store.listDealEvents('b1', 'chat-1');
    expect(events.map((e) => e.type)).toContain('created');
    const stageEvent = must(events.find((e) => e.type === 'stage_changed' && e.toStage === 'closing'));
    expect(stageEvent).toMatchObject({ fromStage: 'value_framing', toStage: 'closing', stageSnapshot: 'closing' });
    expect(store.getTimeInStage('b1', 'chat-1').currentStage).toBe('closing');
    store.close();
  });

  test('losing a deal requires a taxonomy reason; owner confirmation resolves the proposal', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    moveToClosing(store, { valueCents: 10_000, currency: 'EGP' });
    expect(() => store.upsertDeal(baseDeal({ stage: 'lost' }))).toThrow(LossReasonRequiredError);
    expect(must(store.getDeal('b1', 'chat-1')).stage).toBe('closing');
    expect(() => store.confirmLost('b1', 'chat-1', 'not_a_reason')).toThrow(/unknown loss reason/i);
    const proposal = store.proposeLossConfirmation('b1', 'chat-1', 'price_too_high', 'agent');
    expect(proposal.status).toBe('proposed');
    expect(store.proposeLossConfirmation('b1', 'chat-1', 'price_too_high', 'agent').id).toBe(proposal.id);
    expect(store.listNextActionInbox('b1')).toHaveLength(1);
    const lost = store.confirmLost('b1', 'chat-1', 'price_too_high');
    expect(lost).toMatchObject({ stage: 'lost', lostReason: 'price_too_high', lostFromStage: 'closing' });
    expect(store.listNextActionInbox('b1').find((p) => p.id === proposal.id)).toBeUndefined();
    const intel = store.getIntelligence('b1', Date.now());
    expect(intel.losses).toContainEqual(expect.objectContaining({ reason: 'price_too_high', category: 'price', deals: 1 }));
    store.close();
  });

  test('reopened deals count only their final outcome in calibration', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.savePipelineSettings('b1', { calibrationSampleFloor: 1 });
    moveToClosing(store);
    store.confirmLost('b1', 'chat-1', 'bad_timing');
    store.reopenDeal('b1', 'chat-1', 'customer returned');
    expect(store.getDeal('b1', 'chat-1')).toMatchObject({ stage: 'discovery', lostReason: undefined });
    expect(store.getIntelligence('b1').intentCalibration.sampleSize).toBe(0);
    expect(store.listDealEvents('b1', 'chat-1').filter(event => event.type === 'reopened')).toHaveLength(1);
    moveToClosing(store);
    store.confirmWon('b1', 'chat-1', 'signed');
    const intel = store.getIntelligence('b1', Date.now());
    const closing = must(intel.calibration.find((r) => r.stage === 'closing'));
    expect(closing).toMatchObject({ sampleSize: 1, wins: 1 });
    store.close();
  });

  test('stage checklists auto-apply on entry and toggle per entry', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.savePipelineSettings('b1', { stageChecklists: { closing: ['send payment link', 'confirm address'] } });
    store.upsertDeal(baseDeal());
    moveToClosing(store);
    const items = store.listChecklist('b1', 'chat-1');
    expect(items.map((i) => i.item)).toEqual(['send payment link', 'confirm address']);
    const toggled = store.toggleChecklistItem('b1', 'chat-1', must(items[0]).id, true);
    expect(toggled.done).toBe(true);
    store.close();
  });

  test('next-action proposals apply to one active deal and inbox ambiguity with seq identity', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.upsertDeal(baseDeal({ chatId: 'a' }));
    store.upsertDeal(baseDeal({ chatId: 'b' }));
    const applied = store.proposeNextAction('b1', { candidateChatIds: ['a'], text: 'send quote', dueAt: NOW + DAY, actor: 'agent' });
    expect(applied.status).toBe('applied');
    expect(store.getDeal('b1', 'a')).toMatchObject({ nextBestAction: 'send quote', nextActionState: 'open', nextActionDueAt: NOW + DAY });
    const ambiguous = store.proposeNextAction('b1', { candidateChatIds: ['a', 'b'], text: 'call them', actor: 'agent' });
    expect(ambiguous).toMatchObject({ status: 'proposed', inboxReason: 'ambiguous_active_deals' });
    expect(ambiguous.seq).toBeGreaterThan(applied.seq);
    const resolved = store.resolveNextAction('b1', ambiguous.id, { chatId: 'b', actor: 'owner' });
    expect(resolved.status).toBe('applied');
    expect(must(store.getDeal('b1', 'b')).nextBestAction).toBe('call them');
    store.close();
  });

  test('invalid deal fields fail closed with field codes', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    expect(() => store.upsertDeal(baseDeal({ currency: 'EGPX' }))).toThrow(/currency/);
    expect(() => store.upsertDeal(baseDeal({ valueCents: -1 }))).toThrow(/valueCents/);
    expect(() => store.upsertDeal(baseDeal({ probabilityPct: 101 }))).toThrow(/probabilityPct/);
    expect(store.getDeal('b1', 'chat-1')).toBeNull();
    store.close();
  });

  test('settings validation bounds probabilities, cooling windows and the goal', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    expect(() => store.savePipelineSettings('b1', { stageProbabilities: { closing: 140 } })).toThrow(/closing/);
    expect(() => store.savePipelineSettings('b1', { coolingDays: { closing: 0 } })).toThrow(/closing/);
    const saved = store.savePipelineSettings('b1', { monthlyGoalCents: 500_000, monthlyGoalCurrency: 'usd' });
    expect(saved.monthlyGoalCurrency).toBe('USD');
    expect(store.getPipelineSettings('b1').stageProbabilities.closing).toBe(60);
    store.close();
  });

  test('per-brand custom loss reasons join the taxonomy', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    store.upsertLossReason('b1', { code: 'stock_out', category: 'fit', label: 'Out of stock', active: true });
    expect(store.listLossReasons('b1').map((r) => r.code)).toContain('stock_out');
    moveToClosing(store);
    expect(store.confirmLost('b1', 'chat-1', 'stock_out').lostReason).toBe('stock_out');
    store.close();
  });
});

describe('#465 routes and agent hold', () => {
  test('owner routes expose intelligence, deal updates, loss confirmation and settings', async () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    moveToClosing(pipeline, { brandId: 'brand-a', valueCents: 100_000, currency: 'EGP', expectedCloseAt: Date.now() + DAY });
    const app = new Hono();
    registerSalesRoutes(app, { catalog, pipeline });

    const intel = await app.request('/api/brands/brand-a/sales/pipeline/intelligence');
    expect(intel.status).toBe(200);
    const intelBody: unknown = await intel.json();
    if (!isRecord(intelBody) || !isRecord(intelBody.forecast) || !Array.isArray(intelBody.forecast.currencies)) throw new Error('expected intelligence body');
    expect(intelBody.forecast.currencies[0]).toMatchObject({ currency: 'EGP', weightedCents: 60_000 });

    const badLoss = await app.request('/api/brands/brand-a/sales/pipeline/chat-1/lost', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
    });
    expect(badLoss.status).toBe(400);

    const lost = await app.request('/api/brands/brand-a/sales/pipeline/chat-1/lost', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'chose_competitor' })
    });
    expect(lost.status).toBe(200);

    const events = await app.request('/api/brands/brand-a/sales/pipeline/chat-1/events');
    expect(events.status).toBe(200);
    const eventsBody: unknown = await events.json();
    if (!isRecord(eventsBody) || !Array.isArray(eventsBody.events)) throw new Error('expected events body');
    expect(eventsBody.events.map((e) => (isRecord(e) ? e.type : null))).toContain('outcome_lost');

    const settings = await app.request('/api/brands/brand-a/sales/pipeline/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stageProbabilities: { closing: 70 }, monthlyGoalCents: 200_000, monthlyGoalCurrency: 'EGP' })
    });
    expect(settings.status).toBe(200);
    pipeline.close();
    catalog.close();
  });

  test('sales agent proposes a loss reason and holds for owner confirmation instead of losing the deal', async () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    moveToClosing(pipeline, { brandId: 'default' });
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ replyText: 'تمام، شكراً لوقتك.', nextStage: 'lost', recommendedSkus: [], appliedDiscountPct: 0, nextBestAction: 'close politely' }) }) }),
      catalog,
      pipeline
    });
    const res = await agent.handleTurn({
      brandId: 'default',
      agentMode: 'autopilot',
      message: { id: 'm1', chatId: 'chat-1', sender: 'chat-1', text: 'غالي أوي، مش هكمل', timestamp: Date.now(), isFromMe: false, type: 'text' }
    });
    expect(res.decision.action).toBe('draft');
    expect(res.deal.stage).toBe('closing');
    expect(res.decision.reasoning).toContain('loss_confirmation');
    const inbox = pipeline.listNextActionInbox('default');
    expect(inbox).toContainEqual(expect.objectContaining({ kind: 'loss_confirmation', proposedReason: 'price_too_high' }));
    pipeline.close();
    catalog.close();
  });
});
