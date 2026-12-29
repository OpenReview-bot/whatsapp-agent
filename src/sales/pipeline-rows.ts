import { isRecord as isRecordValue } from '../domain/sqlite-values';
import {
  isBuyingSignal,
  isNextActionState,
  isObjectionType,
  isRecurringPeriod,
  isSalesStage,
  type BuyingSignal,
  type DealEventType,
  type LossReason,
  type NextActionProposal,
  type PipelineSettings,
  type RadarAlertSettings,
  type SalesDealState,
  type SalesPlaybookConfig,
  type SalesStage
} from './types';
import {
  isQualified,
  parseQualification,
} from './stage-machine';
import type { SalesQualification } from './types';
import {
  type AtRiskCode,
  type AtRiskEntry,
  type RadarAlertSeverity,
  type IntentCalibrationReport,
  type LossAnalyticsRow,
  type PipelineForecast,
  type StageCalibration,
} from './pipeline-intelligence';

/** Row shapes, row parsers, errors and public types of the sales pipeline store. */

export function safeParseSignals(raw: string): BuyingSignal[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isBuyingSignal) : [];
  } catch {
    return [];
  }
}

export function safeParseSkus(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function checkedStage(raw: string): SalesStage {
  return isSalesStage(raw) ? raw : 'discovery';
}

export interface RawDealRow {
  brand_id: string;
  chat_id: string;
  stage: string;
  intent_score: number;
  detected_signals_json: string;
  active_objection: string | null;
  recommended_skus_json: string;
  quoted_total_cents: number | null;
  discount_applied_pct: number;
  next_best_action: string;
  qualification_json: string;
  turn_count: number;
  last_updated_at: number;
  value_cents: number | null;
  currency: string | null;
  expected_close_at: number | null;
  stage_entered_at: number | null;
  created_at: number | null;
  lost_reason: string | null;
  lost_from_stage: string | null;
  won_reason: string | null;
  outcome_at: number | null;
  next_action_due_at: number | null;
  next_action_state: string;
  recurring_value_cents: number | null;
  recurring_period: string | null;
  probability_pct: number | null;
  quote_expires_at: number | null;
}

export interface RawTransitionRow {
  brand_id: string;
  chat_id: string;
  from_stage: string | null;
  to_stage: string;
  reason: string;
  actor: string;
  at: number;
}

export function safeParseQualification(raw: string): SalesQualification {
  try {
    return parseQualification(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

export interface RawConfigRow {
  brand_id: string;
  enabled: number;
  persona_style: string;
  dialect: string;
  max_discount_pct: number;
  require_approval_above_cents: number;
  auto_followup_hours: number;
  followup_template: string;
  value_proposition: string;
  guarantee_statement: string;
  delivery_estimate_min_days: number | null;
  delivery_estimate_max_days: number | null;
  updated_at: number;
}

export interface RawEventRow {
  id: number;
  brand_id: string;
  chat_id: string;
  type: string;
  from_stage: string | null;
  to_stage: string | null;
  stage_snapshot: string;
  actor: string;
  at: number;
  payload_json: string;
}

export interface RawProposalRow {
  id: number;
  brand_id: string;
  chat_id: string | null;
  kind: string;
  text: string;
  due_at: number | null;
  proposed_reason: string | null;
  status: string;
  inbox_reason: string | null;
  actor: string;
  created_at: number;
  resolved_at: number | null;
  resolved_by: string | null;
}

export class InvalidSalesConfigError extends Error {}

/** #465: a deal field failed validation; `field` names the offending input. */
export class InvalidDealFieldError extends Error {
  readonly code = 'invalid_deal_field';
  constructor(readonly field: string, message: string) {
    super(`${field}: ${message}`);
  }
}

/** #465: losing a deal requires a taxonomy reason the owner confirms. */
export class LossReasonRequiredError extends Error {
  readonly code = 'loss_reason_required';
  constructor(readonly validReasons: string[]) {
    super(`loss_reason_required: moving a deal to lost requires a loss reason (${validReasons.join(', ')})`);
  }
}

export class InvalidPipelineSettingsError extends Error {
  readonly code = 'invalid_pipeline_settings';
  constructor(readonly field: string, message: string) {
    super(`${field}: ${message}`);
  }
}

export function defaultPlaybookConfig(brandId: string): SalesPlaybookConfig {
  return {
    brandId,
    enabled: false,
    personaStyle: 'consultative_closer',
    dialect: 'ar-EG',
    maxDiscountPct: 10,
    requireApprovalAboveCents: 500_000,
    autoFollowUpHours: 24,
    followUpTemplate: '',
    valueProposition: 'نساعدك تختار أنسب حل لاحتياجك بأعلى قيمة وأسرع تنفيذ.',
    guaranteeStatement: 'ضمان استبدال واسترجاع واضح لو المنتج مش مطابق للمواصفات.',
    updatedAt: 0
  };
}

/** #465 remainder: per-deal alert state shown beside a radar entry. */
export interface RadarAlertSummary {
  severity: RadarAlertSeverity;
  severityScore: number;
  alertCount: number;
  lastAlertedAt?: number;
  nextDueAt?: number;
}

export type AtRiskEntryWithAlert = AtRiskEntry & { alert?: RadarAlertSummary };

export interface PipelineIntelligence {
  forecast: PipelineForecast;
  calibration: StageCalibration[];
  intentCalibration: IntentCalibrationReport;
  losses: LossAnalyticsRow[];
  atRisk: AtRiskEntryWithAlert[];
  /** #465 remainder: deals with an active executive radar alert. */
  radarAlerts: RadarAlertRecord[];
  settings: PipelineSettings;
  lossReasons: LossReason[];
  inbox: NextActionProposal[];
}

/** Settings patch shape: radarAlerts merges field-by-field like the stage maps. */
export type PipelineSettingsPatch = Partial<Omit<PipelineSettings, 'brandId' | 'updatedAt' | 'radarAlerts'>> & {
  radarAlerts?: Partial<RadarAlertSettings>;
};

// ------------------------------------------------------- radar alerts (#465)

export type RadarAlertStatus = 'active' | 'resolved';
export type RadarAlertEventKind = 'raised' | 'reminded' | 'escalated' | 'resolved' | 'waited' | 'suppressed';

/**
 * Durable per-deal alert state. One row per deal; a resolved row re-raises
 * as a fresh episode (alertCount resets) while the event ledger keeps the
 * full history. Metadata only: risk codes, days and scores — never text.
 */
export interface RadarAlertRecord {
  brandId: string;
  chatId: string;
  status: RadarAlertStatus;
  severity: RadarAlertSeverity;
  severityScore: number;
  peakSeverityScore: number;
  risks: AtRiskEntry['risks'];
  stage: SalesStage;
  firstRaisedAt: number;
  lastEvaluatedAt: number;
  lastAlertedAt?: number;
  alertCount: number;
  nextDueAt?: number;
  resolvedAt?: number;
  resolvedReason?: string;
}

/** One append-only alert decision: deal id, score, rules fired, disposition reason. */
export interface RadarAlertEventRecord {
  id: number;
  brandId: string;
  chatId: string;
  kind: RadarAlertEventKind;
  severity: RadarAlertSeverity;
  severityScore: number;
  rules: AtRiskCode[];
  reason: string;
  at: number;
}

export interface RawRadarAlertRow {
  brand_id: string;
  chat_id: string;
  status: string;
  severity: string;
  severity_score: number;
  peak_severity_score: number;
  risks_json: string;
  stage: string;
  first_raised_at: number;
  last_evaluated_at: number;
  last_alerted_at: number | null;
  alert_count: number;
  next_due_at: number | null;
  resolved_at: number | null;
  resolved_reason: string | null;
}

export interface RawRadarAlertEventRow {
  id: number;
  brand_id: string;
  chat_id: string;
  kind: string;
  severity: string;
  severity_score: number;
  rules_json: string;
  reason: string;
  at: number;
}

export function checkedRadarSeverity(raw: string): RadarAlertSeverity {
  return raw === 'critical' || raw === 'high' ? raw : 'medium';
}

export function checkedAtRiskCode(raw: unknown): AtRiskCode | null {
  return raw === 'cooling' || raw === 'no_next_step' || raw === 'next_action_overdue' || raw === 'proposal_expired'
    ? raw
    : null;
}

export function parseRadarRisks(raw: string): AtRiskEntry['risks'] {
  const parsed = safeParseJson(raw);
  if (!Array.isArray(parsed)) return [];
  const risks: AtRiskEntry['risks'] = [];
  for (const item of parsed) {
    if (!isRecordValue(item)) continue;
    const code = checkedAtRiskCode(item.code);
    if (!code) continue;
    risks.push({
      code,
      days: typeof item.days === 'number' && Number.isFinite(item.days) ? Math.max(0, Math.floor(item.days)) : 0,
      severity: item.severity === 'high' ? 'high' : 'medium'
    });
  }
  return risks;
}

export function rowToRadarAlert(row: RawRadarAlertRow): RadarAlertRecord {
  return {
    brandId: row.brand_id,
    chatId: row.chat_id,
    status: row.status === 'resolved' ? 'resolved' : 'active',
    severity: checkedRadarSeverity(row.severity),
    severityScore: row.severity_score,
    peakSeverityScore: row.peak_severity_score,
    risks: parseRadarRisks(row.risks_json),
    stage: checkedStage(row.stage),
    firstRaisedAt: row.first_raised_at,
    lastEvaluatedAt: row.last_evaluated_at,
    ...(row.last_alerted_at !== null ? { lastAlertedAt: row.last_alerted_at } : {}),
    alertCount: row.alert_count,
    ...(row.next_due_at !== null ? { nextDueAt: row.next_due_at } : {}),
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
    ...(row.resolved_reason !== null ? { resolvedReason: row.resolved_reason } : {})
  };
}

export function rowToRadarAlertEvent(row: RawRadarAlertEventRow): RadarAlertEventRecord {
  const parsed = safeParseJson(row.rules_json);
  const rules = Array.isArray(parsed)
    ? parsed.map(checkedAtRiskCode).filter((code): code is AtRiskCode => code !== null)
    : [];
  const kind: RadarAlertEventKind =
    row.kind === 'raised' || row.kind === 'reminded' || row.kind === 'escalated' ||
    row.kind === 'resolved' || row.kind === 'waited' || row.kind === 'suppressed'
      ? row.kind
      : 'suppressed';
  return {
    id: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    kind,
    severity: checkedRadarSeverity(row.severity),
    severityScore: row.severity_score,
    rules,
    reason: row.reason,
    at: row.at
  };
}

export function rowToDeal(row: RawDealRow): SalesDealState {
  const qualification = safeParseQualification(row.qualification_json);
  return {
    brandId: row.brand_id,
    chatId: row.chat_id,
    stage: checkedStage(row.stage),
    intentScore: row.intent_score,
    detectedSignals: safeParseSignals(row.detected_signals_json),
    activeObjection: isObjectionType(row.active_objection) ? row.active_objection : undefined,
    recommendedSkus: safeParseSkus(row.recommended_skus_json),
    quotedTotalCents: row.quoted_total_cents ?? undefined,
    discountAppliedPct: row.discount_applied_pct,
    nextBestAction: row.next_best_action,
    qualification,
    qualified: isQualified(qualification),
    turnCount: row.turn_count,
    lastUpdatedAt: row.last_updated_at,
    valueCents: row.value_cents ?? undefined,
    currency: row.currency ?? undefined,
    expectedCloseAt: row.expected_close_at ?? undefined,
    stageEnteredAt: row.stage_entered_at ?? row.last_updated_at,
    createdAt: row.created_at ?? row.last_updated_at,
    lostReason: row.lost_reason ?? undefined,
    lostFromStage: row.lost_from_stage && isSalesStage(row.lost_from_stage) ? row.lost_from_stage : undefined,
    wonReason: row.won_reason ?? undefined,
    outcomeAt: row.outcome_at ?? undefined,
    nextActionDueAt: row.next_action_due_at ?? undefined,
    nextActionState: isNextActionState(row.next_action_state) ? row.next_action_state : 'none',
    recurringValueCents: row.recurring_value_cents ?? undefined,
    recurringPeriod: isRecurringPeriod(row.recurring_period) ? row.recurring_period : undefined,
    probabilityPct: row.probability_pct ?? undefined,
    quoteExpiresAt: row.quote_expires_at ?? undefined
  };
}

export function rowToProposal(row: RawProposalRow): NextActionProposal {
  return {
    id: row.id,
    seq: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    kind: row.kind === 'loss_confirmation' ? 'loss_confirmation' : 'next_action',
    text: row.text,
    dueAt: row.due_at ?? undefined,
    proposedReason: row.proposed_reason ?? undefined,
    status: row.status === 'applied' || row.status === 'dismissed' ? row.status : 'proposed',
    inboxReason: row.inbox_reason === 'no_active_deal' || row.inbox_reason === 'ambiguous_active_deals' || row.inbox_reason === 'owner_confirmation'
      ? row.inbox_reason
      : undefined,
    actor: row.actor,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
    resolvedBy: row.resolved_by ?? undefined
  };
}

export function checkCentsField(field: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new InvalidDealFieldError(field, 'must be a non-negative integer (cents)');
  }
}

export const DEAL_EVENT_TYPES: readonly DealEventType[] = [
  'created', 'stage_changed', 'value_changed', 'expected_close_changed', 'probability_changed',
  'quote_changed', 'next_action_changed', 'outcome_won', 'outcome_lost', 'reopened', 'checklist_applied'
];

export type DealWriteInput = Omit<SalesDealState, 'lastUpdatedAt' | 'turnCount' | 'stageEnteredAt' | 'createdAt' | 'nextActionState' | 'qualification' | 'qualified'> & {
  turnCount?: number;
  stageEnteredAt?: number;
  createdAt?: number;
  nextActionState?: SalesDealState['nextActionState'];
  qualification?: SalesQualification;
};
