import type {
  LossCategory,
  LossReason,
  PipelineSettings,
  RecurringPeriod,
  SalesStage
} from './types';
import { isSalesStage } from './types';

/**
 * #465 pipeline intelligence — pure math over deal snapshots.
 * Inspiration: DeskcommCRM lib/leads/previsao.ts (per-currency weighted
 * forecast, explicit unknown buckets, recurring never added to one-off),
 * lib/metrics/perdas.ts (losses by reason x category x stage x currency),
 * lib/leads/radar-de-risco.ts (cooling windows, no-next-step, expired
 * proposals) and its suggest-only win-rate calibration.
 */

export const OPEN_STAGES: readonly SalesStage[] = ['discovery', 'value_framing', 'objection_handling', 'closing'];
export const UNKNOWN_CURRENCY = 'UNKNOWN';

export const DEFAULT_LOSS_REASONS: readonly LossReason[] = [
  { code: 'price_too_high', category: 'price', label: 'Price too high', active: true },
  { code: 'budget_cut', category: 'price', label: 'Budget cut / no budget', active: true },
  { code: 'poor_fit', category: 'fit', label: 'Poor fit', active: true },
  { code: 'missing_feature', category: 'fit', label: 'Missing feature', active: true },
  { code: 'trust_concern', category: 'fit', label: 'Trust concern', active: true },
  { code: 'bad_timing', category: 'timing', label: 'Bad timing', active: true },
  { code: 'chose_competitor', category: 'competitor', label: 'Chose a competitor', active: true },
  { code: 'no_response', category: 'no_response', label: 'No response', active: true },
  { code: 'ghosted', category: 'no_response', label: 'Ghosted after interest', active: true },
  { code: 'disqualified', category: 'disqualified', label: 'Disqualified (not a real prospect)', active: true },
  { code: 'other', category: 'other', label: 'Other', active: true }
];

export function isLossCategory(value: unknown): value is LossCategory {
  return value === 'price' || value === 'fit' || value === 'timing' || value === 'competitor' ||
    value === 'no_response' || value === 'disqualified' || value === 'other';
}

export function defaultPipelineSettings(brandId: string): PipelineSettings {
  return {
    brandId,
    stageProbabilities: { discovery: 10, value_framing: 25, objection_handling: 35, closing: 60, post_sale: 100, lost: 0 },
    probabilitySource: 'stage',
    calibrationWindowDays: 180,
    calibrationSampleFloor: 5,
    coolingDays: { discovery: 7, value_framing: 5, objection_handling: 4, closing: 3 },
    monthlyGoalCents: undefined,
    monthlyGoalCurrency: undefined,
    quoteValidityDays: 7,
    stageChecklists: {},
    // #465 remainder: executive radar alerts stay off until the owner opts
    // in, so an upgrade never starts messaging the CEO unasked.
    radarAlerts: { enabled: false, minSeverityScore: 3, cooldownMinutes: 1440 },
    updatedAt: 0
  };
}

/** The deal fields the forecast/radar math reads; SalesDealState satisfies this. */
export interface ForecastDeal {
  chatId: string;
  stage: SalesStage;
  intentScore: number;
  valueCents?: number;
  quotedTotalCents?: number;
  currency?: string;
  expectedCloseAt?: number;
  probabilityPct?: number;
  recurringValueCents?: number;
  recurringPeriod?: RecurringPeriod;
  stageEnteredAt: number;
  outcomeAt?: number;
  nextActionState: 'none' | 'open' | 'done' | 'proposed';
  nextActionDueAt?: number;
  quoteExpiresAt?: number;
}

export function normalizeCurrency(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(cleaned) ? cleaned : UNKNOWN_CURRENCY;
}

export function monthlyEquivalentCents(valueCents: number, period: RecurringPeriod | undefined): number {
  switch (period) {
    case 'weekly': return Math.round((valueCents * 52) / 12);
    case 'quarterly': return Math.round(valueCents / 3);
    case 'yearly': return Math.round(valueCents / 12);
    default: return valueCents;
  }
}

export type ProbabilitySourceUsed = 'explicit' | 'stage' | 'intent' | 'none';

export function resolveProbability(
  deal: Pick<ForecastDeal, 'stage' | 'intentScore' | 'probabilityPct'>,
  settings: PipelineSettings,
  opts: { intentDriftFlagged?: boolean } = {}
): { pct: number | null; source: ProbabilitySourceUsed } {
  if (deal.probabilityPct !== undefined) {
    return { pct: Math.max(0, Math.min(100, Math.round(deal.probabilityPct))), source: 'explicit' };
  }
  if (settings.probabilitySource === 'intent_when_present' && !opts.intentDriftFlagged) {
    return { pct: Math.max(0, Math.min(100, Math.round(deal.intentScore))), source: 'intent' };
  }
  const stagePct = settings.stageProbabilities[deal.stage];
  return stagePct === undefined ? { pct: null, source: 'none' } : { pct: stagePct, source: 'stage' };
}

export interface ForecastMonthBucket {
  month: string;
  deals: number;
  valueCents: number;
  weightedCents: number;
  recurringMonthlyCents: number;
  recurringWeightedMonthlyCents: number;
}

export interface CurrencyForecast {
  currency: string;
  openDeals: number;
  openValueCents: number;
  weightedCents: number;
  recurringMonthlyCents: number;
  recurringWeightedMonthlyCents: number;
  buckets: ForecastMonthBucket[];
  /** Deskcomm "sem_probabilidade": value with no probability — counted, never weighted. */
  semProbabilidade: { deals: number; valueCents: number };
  /** Deskcomm "sem_data": weighted value with no expected-close month. */
  semData: { deals: number; valueCents: number; weightedCents: number };
  semValor: { deals: number };
  goal?: {
    goalCents: number;
    wonThisMonthCents: number;
    forecastThisMonthWeightedCents: number;
    progressPct: number;
  };
}

export interface PipelineForecast {
  generatedAt: number;
  currencies: CurrencyForecast[];
  warnings: string[];
}

function monthKey(at: number): string {
  const d = new Date(at);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function buildForecast(
  deals: readonly ForecastDeal[],
  settings: PipelineSettings,
  now: number,
  opts: { intentDriftFlagged?: boolean } = {}
): PipelineForecast {
  const warnings: string[] = [];
  if (settings.probabilitySource === 'intent_when_present' && opts.intentDriftFlagged) {
    warnings.push('intent_drift_flagged_stage_probabilities_used');
  }
  const byCurrency = new Map<string, CurrencyForecast>();
  const bucketMaps = new Map<string, Map<string, ForecastMonthBucket>>();
  const ensure = (currency: string): CurrencyForecast => {
    let entry = byCurrency.get(currency);
    if (!entry) {
      entry = {
        currency,
        openDeals: 0,
        openValueCents: 0,
        weightedCents: 0,
        recurringMonthlyCents: 0,
        recurringWeightedMonthlyCents: 0,
        buckets: [],
        semProbabilidade: { deals: 0, valueCents: 0 },
        semData: { deals: 0, valueCents: 0, weightedCents: 0 },
        semValor: { deals: 0 }
      };
      byCurrency.set(currency, entry);
      bucketMaps.set(currency, new Map());
    }
    return entry;
  };

  for (const deal of deals) {
    if (!OPEN_STAGES.includes(deal.stage)) continue;
    const currency = normalizeCurrency(deal.currency);
    const entry = ensure(currency);
    entry.openDeals += 1;
    const value = deal.valueCents ?? deal.quotedTotalCents;
    if (value === undefined) {
      entry.semValor.deals += 1;
      continue;
    }
    entry.openValueCents += value;
    const { pct } = resolveProbability(deal, settings, opts);
    const recurringMonthly = deal.recurringValueCents !== undefined
      ? monthlyEquivalentCents(deal.recurringValueCents, deal.recurringPeriod)
      : 0;
    entry.recurringMonthlyCents += recurringMonthly;
    if (pct === null) {
      entry.semProbabilidade.deals += 1;
      entry.semProbabilidade.valueCents += value;
      continue;
    }
    const weighted = Math.round((value * pct) / 100);
    const recurringWeighted = Math.round((recurringMonthly * pct) / 100);
    entry.weightedCents += weighted;
    entry.recurringWeightedMonthlyCents += recurringWeighted;
    if (deal.expectedCloseAt === undefined) {
      entry.semData.deals += 1;
      entry.semData.valueCents += value;
      entry.semData.weightedCents += weighted;
      continue;
    }
    const buckets = bucketMaps.get(currency) ?? new Map<string, ForecastMonthBucket>();
    bucketMaps.set(currency, buckets);
    const key = monthKey(deal.expectedCloseAt);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { month: key, deals: 0, valueCents: 0, weightedCents: 0, recurringMonthlyCents: 0, recurringWeightedMonthlyCents: 0 };
      buckets.set(key, bucket);
    }
    bucket.deals += 1;
    bucket.valueCents += value;
    bucket.weightedCents += weighted;
    bucket.recurringMonthlyCents += recurringMonthly;
    bucket.recurringWeightedMonthlyCents += recurringWeighted;
  }

  const currencies = [...byCurrency.values()].toSorted((a, b) => a.currency.localeCompare(b.currency));
  for (const entry of currencies) {
    entry.buckets = [...(bucketMaps.get(entry.currency)?.values() ?? [])].toSorted((a, b) => a.month.localeCompare(b.month));
  }

  if (settings.monthlyGoalCents !== undefined && settings.monthlyGoalCurrency) {
    const goalCurrency = normalizeCurrency(settings.monthlyGoalCurrency);
    const entry = ensure(goalCurrency);
    if (!currencies.includes(entry)) currencies.push(entry);
    const thisMonth = monthKey(now);
    let wonThisMonthCents = 0;
    for (const deal of deals) {
      if (deal.stage !== 'post_sale' || deal.outcomeAt === undefined) continue;
      if (normalizeCurrency(deal.currency) !== goalCurrency) continue;
      if (monthKey(deal.outcomeAt) === thisMonth) wonThisMonthCents += deal.valueCents ?? deal.quotedTotalCents ?? 0;
    }
    const forecastThisMonthWeightedCents = entry.buckets.find((b) => b.month === thisMonth)?.weightedCents ?? 0;
    const goalCents = settings.monthlyGoalCents;
    entry.goal = {
      goalCents,
      wonThisMonthCents,
      forecastThisMonthWeightedCents,
      progressPct: goalCents > 0 ? Math.round(((wonThisMonthCents + forecastThisMonthWeightedCents) / goalCents) * 100) : 0
    };
    entry.buckets = [...(bucketMaps.get(entry.currency)?.values() ?? [])].toSorted((a, b) => a.month.localeCompare(b.month));
  }

  return { generatedAt: now, currencies, warnings };
}

// ---------------------------------------------------------------- calibration

export interface DealOutcomeHistory {
  stagesVisited: SalesStage[];
  outcome: 'won' | 'lost';
  closedAt: number;
}

export interface StageCalibration {
  stage: SalesStage;
  sampleSize: number;
  wins: number;
  winRatePct: number | null;
  currentPct: number | null;
  /** Suggest-only: the owner accepts a suggestion by saving settings; never auto-applied. */
  suggestedPct: number | null;
  suppressed: boolean;
}

export function calibrateStages(
  histories: readonly DealOutcomeHistory[],
  settings: PipelineSettings,
  now: number
): StageCalibration[] {
  const windowStart = now - settings.calibrationWindowDays * 86_400_000;
  const inWindow = histories.filter((h) => h.closedAt >= windowStart && h.closedAt <= now);
  const stages: SalesStage[] = ['discovery', 'value_framing', 'objection_handling', 'closing'];
  return stages.map((stage) => {
    const reached = inWindow.filter((h) => h.stagesVisited.includes(stage));
    const wins = reached.filter((h) => h.outcome === 'won').length;
    const sampleSize = reached.length;
    const suppressed = sampleSize < settings.calibrationSampleFloor;
    const winRatePct = suppressed || sampleSize === 0 ? null : Math.round((wins / sampleSize) * 100);
    return {
      stage,
      sampleSize,
      wins,
      winRatePct,
      currentPct: settings.stageProbabilities[stage] ?? null,
      suggestedPct: winRatePct,
      suppressed
    };
  });
}

export interface IntentDecile {
  decile: number;
  rangeLabel: string;
  sampleSize: number;
  wins: number;
  actualRatePct: number | null;
  expectedMidpointPct: number;
  drift: boolean;
}

export interface IntentCalibrationReport {
  deciles: IntentDecile[];
  driftFlagged: boolean;
  sampleSize: number;
}

export function intentCalibration(
  samples: readonly { intentScore: number; outcome: 'won' | 'lost'; closedAt: number }[],
  opts: { sampleFloor: number; windowDays: number },
  now: number
): IntentCalibrationReport {
  const windowStart = now - opts.windowDays * 86_400_000;
  const inWindow = samples.filter((s) => s.closedAt >= windowStart && s.closedAt <= now);
  const deciles: IntentDecile[] = Array.from({ length: 10 }, (_, decile) => {
    const inDecile = inWindow.filter((s) => Math.min(9, Math.floor(Math.max(0, Math.min(100, s.intentScore)) / 10)) === decile);
    const wins = inDecile.filter((s) => s.outcome === 'won').length;
    const sampleSize = inDecile.length;
    const expectedMidpointPct = decile * 10 + 5;
    const actualRatePct = sampleSize >= opts.sampleFloor ? Math.round((wins / sampleSize) * 100) : null;
    return {
      decile,
      rangeLabel: decile === 9 ? '90-100' : `${decile * 10}-${decile * 10 + 9}`,
      sampleSize,
      wins,
      actualRatePct,
      expectedMidpointPct,
      drift: actualRatePct !== null && Math.abs(actualRatePct - expectedMidpointPct) > 20
    };
  });
  return { deciles, driftFlagged: deciles.some((d) => d.drift), sampleSize: inWindow.length };
}

// ------------------------------------------------------------------- losses

export interface LossAnalyticsRow {
  reason: string;
  category: LossCategory;
  lostFromStage: SalesStage;
  currency: string;
  deals: number;
  valueCents: number;
}

export function lossAnalytics(
  losses: readonly { lostReason?: string; lostFromStage?: SalesStage; currency?: string; valueCents?: number; quotedTotalCents?: number }[],
  taxonomy: readonly LossReason[]
): LossAnalyticsRow[] {
  const byCode = new Map(taxonomy.map((r) => [r.code, r]));
  const rows = new Map<string, LossAnalyticsRow>();
  for (const loss of losses) {
    const reason = loss.lostReason ?? 'other';
    const category = byCode.get(reason)?.category ?? 'other';
    const lostFromStage = loss.lostFromStage && isSalesStage(loss.lostFromStage) ? loss.lostFromStage : 'discovery';
    const currency = normalizeCurrency(loss.currency);
    const key = `${reason}|${lostFromStage}|${currency}`;
    let row = rows.get(key);
    if (!row) {
      row = { reason, category, lostFromStage, currency, deals: 0, valueCents: 0 };
      rows.set(key, row);
    }
    row.deals += 1;
    row.valueCents += loss.valueCents ?? loss.quotedTotalCents ?? 0;
  }
  return [...rows.values()].toSorted((a, b) => b.deals - a.deals || a.reason.localeCompare(b.reason));
}

// -------------------------------------------------------------------- radar

export type AtRiskCode = 'cooling' | 'no_next_step' | 'next_action_overdue' | 'proposal_expired';

export interface AtRiskEntry {
  chatId: string;
  stage: SalesStage;
  risks: { code: AtRiskCode; days: number; severity: 'medium' | 'high' }[];
  severityScore: number;
}

const DAY_MS = 86_400_000;

export function atRiskRadar(
  deals: readonly ForecastDeal[],
  settings: PipelineSettings,
  now: number
): AtRiskEntry[] {
  const entries: AtRiskEntry[] = [];
  for (const deal of deals) {
    if (!OPEN_STAGES.includes(deal.stage)) continue;
    const risks: AtRiskEntry['risks'] = [];
    const coolingDays = settings.coolingDays[deal.stage];
    const stageAgeMs = now - deal.stageEnteredAt;
    if (coolingDays !== undefined && stageAgeMs > coolingDays * DAY_MS) {
      const days = Math.floor(stageAgeMs / DAY_MS);
      risks.push({ code: 'cooling', days, severity: days >= coolingDays * 2 ? 'high' : 'medium' });
    }
    if (deal.nextActionState !== 'open' || deal.nextActionDueAt === undefined) {
      risks.push({ code: 'no_next_step', days: Math.max(0, Math.floor(stageAgeMs / DAY_MS)), severity: 'medium' });
    } else if (deal.nextActionDueAt < now) {
      const days = Math.floor((now - deal.nextActionDueAt) / DAY_MS);
      risks.push({ code: 'next_action_overdue', days, severity: days >= 2 ? 'high' : 'medium' });
    }
    if (deal.quoteExpiresAt !== undefined && deal.quoteExpiresAt < now) {
      risks.push({ code: 'proposal_expired', days: Math.floor((now - deal.quoteExpiresAt) / DAY_MS), severity: 'high' });
    }
    if (risks.length === 0) continue;
    const severityScore = risks.reduce((sum, r) => sum + (r.severity === 'high' ? 3 : 1) + Math.min(r.days, 30) / 10, 0);
    entries.push({ chatId: deal.chatId, stage: deal.stage, risks, severityScore: Math.round(severityScore * 10) / 10 });
  }
  return entries.toSorted((a, b) => b.severityScore - a.severityScore || a.chatId.localeCompare(b.chatId));
}

/**
 * #465 remainder: the alert severity band for a radar score. One high risk
 * (3 points) reaches 'high'; two stacked high risks or a long-rotting deal
 * reach 'critical'. A band increase re-alerts inside the cooldown.
 */
export type RadarAlertSeverity = 'medium' | 'high' | 'critical';

export function radarSeverityBand(severityScore: number): RadarAlertSeverity {
  if (severityScore >= 6) return 'critical';
  if (severityScore >= 3) return 'high';
  return 'medium';
}

export function radarSeverityRank(severity: RadarAlertSeverity): number {
  return severity === 'critical' ? 2 : severity === 'high' ? 1 : 0;
}

// ------------------------------------------------------- next-action routing

export type NextActionRouting =
  | { status: 'applied'; chatId: string }
  | { status: 'inbox'; reason: 'no_active_deal' | 'ambiguous_active_deals' };

export function routeNextAction(candidates: readonly { chatId: string; stage: SalesStage }[]): NextActionRouting {
  const active = candidates.filter((c) => OPEN_STAGES.includes(c.stage));
  const only = active[0];
  if (active.length === 1 && only) return { status: 'applied', chatId: only.chatId };
  return { status: 'inbox', reason: active.length === 0 ? 'no_active_deal' : 'ambiguous_active_deals' };
}

// ------------------------------------------------------------- time in stage

export interface TimeInStageResult {
  perStageMs: Partial<Record<SalesStage, number>>;
  currentStage: SalesStage | null;
  currentStageAgeMs: number;
  enteredAt: number | null;
}

export function timeInStage(
  timeline: readonly { toStage: SalesStage; at: number }[],
  now: number
): TimeInStageResult {
  const sorted = [...timeline].toSorted((a, b) => a.at - b.at);
  const perStageMs: Partial<Record<SalesStage, number>> = {};
  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i];
    if (!entry) continue;
    const end = sorted[i + 1]?.at ?? now;
    perStageMs[entry.toStage] = (perStageMs[entry.toStage] ?? 0) + Math.max(0, end - entry.at);
  }
  const last = sorted[sorted.length - 1];
  return {
    perStageMs,
    currentStage: last?.toStage ?? null,
    currentStageAgeMs: last ? Math.max(0, now - last.at) : 0,
    enteredAt: last?.at ?? null
  };
}
