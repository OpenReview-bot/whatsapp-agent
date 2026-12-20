import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { addColumnIfMissing, migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { isMetaTemplateName } from '../domain/meta-template-name';
import { logEvent } from '../observability/safe-log';
import { resolveFollowUpConfigWarning } from './followup-config-warning';
import { isRecord as isRecordValue, sqliteTransaction } from '../domain/sqlite-values';
import {
  isBuyingSignal,
  isNextActionState,
  isObjectionType,
  isRecurringPeriod,
  isSalesDialect,
  isSalesPersonaStyle,
  isSalesStage,
  type BuyingSignal,
  type DealChecklistItem,
  type DealEventType,
  type LossReason,
  type NextActionProposal,
  type PipelineSettings,
  type RadarAlertSettings,
  type SalesDealEvent,
  type SalesDealState,
  type SalesDialect,
  type SalesPersonaStyle,
  type SalesPipelineMetrics,
  type SalesPlaybookConfig,
  type SalesPlaybookConfigView,
  type SalesStage
} from './types';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import type { PromptStamp } from '../domain/types';
import type { PromptVersionStore } from '../prompts/prompt-versions';
import { resolveTurnPrompt, serializeSalesPrompt } from '../prompts/wiring';
import {
  assertConcreteNextAction,
  INITIAL_STAGE,
  InvalidQualificationError,
  isLegalTransition,
  isQualified,
  isTerminalStage,
  mergeQualification,
  parseQualification,
  StageTransitionError
} from './stage-machine';
import type { SalesQualification, SalesStageTransition } from './types';

export { StageTransitionError, VacuousNextActionError, InvalidQualificationError } from './stage-machine';

const STAGE_CHECK = `CHECK (stage IN ('discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost'))`;
const STAGE_SANITIZE = `CASE WHEN stage IN ('discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost') THEN stage ELSE 'discovery' END`;
import {
  atRiskRadar,
  buildForecast,
  calibrateStages,
  defaultPipelineSettings,
  intentCalibration,
  isLossCategory,
  lossAnalytics,
  normalizeCurrency,
  routeNextAction,
  timeInStage,
  DEFAULT_LOSS_REASONS,
  OPEN_STAGES,
  type AtRiskCode,
  type AtRiskEntry,
  type RadarAlertSeverity,
  type DealOutcomeHistory,
  type IntentCalibrationReport,
  type LossAnalyticsRow,
  type PipelineForecast,
  type StageCalibration,
  type TimeInStageResult
} from './pipeline-intelligence';

function safeParseSignals(raw: string): BuyingSignal[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isBuyingSignal) : [];
  } catch {
    return [];
  }
}

function safeParseSkus(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function checkedStage(raw: string): SalesStage {
  return isSalesStage(raw) ? raw : 'discovery';
}

interface RawDealRow {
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

interface RawTransitionRow {
  brand_id: string;
  chat_id: string;
  from_stage: string | null;
  to_stage: string;
  reason: string;
  actor: string;
  at: number;
}

function safeParseQualification(raw: string): SalesQualification {
  try {
    return parseQualification(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

interface RawConfigRow {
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
  updated_at: number;
}

interface RawEventRow {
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

interface RawProposalRow {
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

const DEAL_COLUMNS: readonly [string, string][] = [
  ['value_cents', 'value_cents INTEGER'],
  ['currency', 'currency TEXT'],
  ['expected_close_at', 'expected_close_at INTEGER'],
  ['stage_entered_at', 'stage_entered_at INTEGER'],
  ['created_at', 'created_at INTEGER'],
  ['lost_reason', 'lost_reason TEXT'],
  ['lost_from_stage', 'lost_from_stage TEXT'],
  ['won_reason', 'won_reason TEXT'],
  ['outcome_at', 'outcome_at INTEGER'],
  ['next_action_due_at', 'next_action_due_at INTEGER'],
  ['next_action_state', "next_action_state TEXT NOT NULL DEFAULT 'none'"],
  ['recurring_value_cents', 'recurring_value_cents INTEGER'],
  ['recurring_period', 'recurring_period TEXT'],
  ['probability_pct', 'probability_pct INTEGER'],
  ['quote_expires_at', 'quote_expires_at INTEGER']
];

interface RawRadarAlertRow {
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

interface RawRadarAlertEventRow {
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

function checkedRadarSeverity(raw: string): RadarAlertSeverity {
  return raw === 'critical' || raw === 'high' ? raw : 'medium';
}

function checkedAtRiskCode(raw: unknown): AtRiskCode | null {
  return raw === 'cooling' || raw === 'no_next_step' || raw === 'next_action_overdue' || raw === 'proposal_expired'
    ? raw
    : null;
}

function parseRadarRisks(raw: string): AtRiskEntry['risks'] {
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

function rowToRadarAlert(row: RawRadarAlertRow): RadarAlertRecord {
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

function rowToRadarAlertEvent(row: RawRadarAlertEventRow): RadarAlertEventRecord {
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

function rowToDeal(row: RawDealRow): SalesDealState {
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

function rowToProposal(row: RawProposalRow): NextActionProposal {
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

function checkCentsField(field: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new InvalidDealFieldError(field, 'must be a non-negative integer (cents)');
  }
}

const DEAL_EVENT_TYPES: readonly DealEventType[] = [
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

export class SalesPipelineStore {
  private readonly db: Database;
  /** #459: when wired, sales text lives in campaign prompt versions; edits become drafts. */
  private promptVersions?: PromptVersionStore;
  private lastCampaignDraftId?: string;

  setPromptVersionStore(store: PromptVersionStore): void {
    this.promptVersions = store;
  }

  /** #459: the prompt stamp a sales turn for this brand runs under, when versions are wired. */
  promptStampFor(brandId: string): PromptStamp | undefined {
    if (!this.promptVersions) return undefined;
    this.ensureCampaignSeeded(brandId, this.readConfigRow(brandId));
    return resolveTurnPrompt(this.promptVersions, brandId, { platformText: '' }).stamp;
  }

  /** #459: the campaign draft the last saveConfig created, for operator surfaces. */
  getCampaignDraftId(): string | undefined {
    return this.lastCampaignDraftId;
  }

  private ensureCampaignSeeded(brandId: string, config: SalesPlaybookConfig): void {
    if (!this.promptVersions) return;
    if (this.promptVersions.listVersions(brandId, 'campaign').length > 0) return;
    const version = this.promptVersions.createVersion({
      scopeId: brandId,
      layer: 'campaign',
      content: serializeSalesPrompt(config),
    });
    this.promptVersions.movePointer({ scopeId: brandId, layer: 'campaign', versionId: version.id });
  }

  constructor({ dbPath = dataFilePath('salesPipeline') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.pipeline', [
      { version: 1, name: 'baseline', up: () => this.createBaselineSchema() },
      { version: 2, name: 'stage-machine', up: () => this.createStageMachineSchema() },
      { version: 3, name: 'pipeline-intelligence', up: () => this.createIntelligenceSchema() },
      { version: 4, name: 'radar-alerts', up: () => this.createRadarAlertsSchema() }
    ]);
  }

  /**
   * #460: rebuild sales_deals with a stage CHECK backstop (the transition graph
   * in stage-machine.ts stays the enforcement layer) and BANT qualification
   * storage, plus the append-only stage-transition history. Legacy rows with a
   * stage outside the enum land at discovery, matching checkedStage reads.
   */
  private createStageMachineSchema() {
    this.db.run('ALTER TABLE sales_deals RENAME TO sales_deals_v1');
    this.db.run(`
      CREATE TABLE sales_deals (
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        stage TEXT NOT NULL ${STAGE_CHECK},
        intent_score INTEGER NOT NULL,
        detected_signals_json TEXT NOT NULL,
        active_objection TEXT,
        recommended_skus_json TEXT NOT NULL,
        quoted_total_cents INTEGER,
        discount_applied_pct INTEGER NOT NULL DEFAULT 0,
        next_best_action TEXT NOT NULL,
        qualification_json TEXT NOT NULL DEFAULT '{}',
        turn_count INTEGER NOT NULL DEFAULT 1,
        last_updated_at INTEGER NOT NULL,
        PRIMARY KEY (brand_id, chat_id)
      )
    `);
    this.db.run(`
      INSERT INTO sales_deals (
        brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
        recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
        qualification_json, turn_count, last_updated_at
      )
      SELECT brand_id, chat_id, ${STAGE_SANITIZE}, intent_score, detected_signals_json, active_objection,
        recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
        '{}', turn_count, last_updated_at
      FROM sales_deals_v1
    `);
    this.db.run('DROP TABLE sales_deals_v1');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_deals_brand ON sales_deals(brand_id, last_updated_at DESC)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_stage_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        from_stage TEXT,
        to_stage TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT 'system',
        at INTEGER NOT NULL
      )
    `);
    this.db.run(
      'CREATE INDEX IF NOT EXISTS idx_sales_stage_transitions_deal ON sales_stage_transitions(brand_id, chat_id, at)'
    );
    this.db.run(`
      INSERT INTO sales_stage_transitions (brand_id, chat_id, from_stage, to_stage, reason, actor, at)
      SELECT brand_id, chat_id, NULL, stage, 'backfilled at schema v2', 'system', last_updated_at FROM sales_deals
    `);
  }

  /** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
  private createBaselineSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_deals (
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        intent_score INTEGER NOT NULL,
        detected_signals_json TEXT NOT NULL,
        active_objection TEXT,
        recommended_skus_json TEXT NOT NULL,
        quoted_total_cents INTEGER,
        discount_applied_pct INTEGER NOT NULL DEFAULT 0,
        next_best_action TEXT NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 1,
        last_updated_at INTEGER NOT NULL,
        PRIMARY KEY (brand_id, chat_id)
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_deals_brand ON sales_deals(brand_id, last_updated_at DESC)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_configs (
        brand_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        persona_style TEXT NOT NULL,
        dialect TEXT NOT NULL,
        max_discount_pct INTEGER NOT NULL,
        require_approval_above_cents INTEGER NOT NULL,
        auto_followup_hours INTEGER NOT NULL,
        value_proposition TEXT NOT NULL,
        guarantee_statement TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        followup_template TEXT NOT NULL DEFAULT ''
      )
    `);
    addColumnIfMissing(this.db, 'sales_configs', 'followup_template', "followup_template TEXT NOT NULL DEFAULT ''");
  }

  /**
   * #465: deal value/dates/outcome/next-action columns, the append-only
   * sales_deal_events ledger, per-brand pipeline settings, custom loss
   * reasons, the owner next-action inbox, and stage checklists. Written with
   * addColumnIfMissing / IF NOT EXISTS so it composes with PR #474's v2
   * stage-machine migration in either merge order (renumber to v3 if #474
   * lands first).
   */
  private createIntelligenceSchema() {
    for (const [column, definition] of DEAL_COLUMNS) {
      addColumnIfMissing(this.db, 'sales_deals', column, definition);
    }
    this.db.run('UPDATE sales_deals SET stage_entered_at = last_updated_at WHERE stage_entered_at IS NULL');
    this.db.run('UPDATE sales_deals SET created_at = last_updated_at WHERE created_at IS NULL');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_deal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        type TEXT NOT NULL,
        from_stage TEXT,
        to_stage TEXT,
        stage_snapshot TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT 'system',
        at INTEGER NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}'
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_deal_events_deal ON sales_deal_events(brand_id, chat_id, at, id)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_pipeline_settings (
        brand_id TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_loss_reasons (
        brand_id TEXT NOT NULL,
        code TEXT NOT NULL,
        category TEXT NOT NULL,
        label TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (brand_id, code)
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_next_action_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand_id TEXT NOT NULL,
        chat_id TEXT,
        kind TEXT NOT NULL DEFAULT 'next_action',
        text TEXT NOT NULL,
        due_at INTEGER,
        proposed_reason TEXT,
        status TEXT NOT NULL DEFAULT 'proposed',
        inbox_reason TEXT,
        actor TEXT NOT NULL DEFAULT 'system',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolved_by TEXT
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_proposals_brand ON sales_next_action_proposals(brand_id, status, id)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_deal_checklist_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        item TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        entry_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        done_at INTEGER
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_checklist_deal ON sales_deal_checklist_items(brand_id, chat_id, entry_seq)');
    // Backfill one stage event per pre-existing deal so time-in-stage and
    // calibration have a starting snapshot; marked backfilled in the payload.
    this.db.run(`
      INSERT INTO sales_deal_events (brand_id, chat_id, type, from_stage, to_stage, stage_snapshot, actor, at, payload_json)
      SELECT brand_id, chat_id, 'stage_changed', NULL, stage, stage, 'system', last_updated_at, '{"backfilled":true}'
      FROM sales_deals
      WHERE NOT EXISTS (
        SELECT 1 FROM sales_deal_events e WHERE e.brand_id = sales_deals.brand_id AND e.chat_id = sales_deals.chat_id
      )
    `);
  }

  /**
   * #465 remainder: durable radar-alert state (one row per deal) and the
   * append-only decision ledger. Both tables hold metadata only — risk
   * codes, days, scores — so alerting survives restarts without ever
   * storing customer text.
   */
  private createRadarAlertsSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_radar_alerts (
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
        severity TEXT NOT NULL,
        severity_score REAL NOT NULL,
        peak_severity_score REAL NOT NULL,
        risks_json TEXT NOT NULL DEFAULT '[]',
        stage TEXT NOT NULL,
        first_raised_at INTEGER NOT NULL,
        last_evaluated_at INTEGER NOT NULL,
        last_alerted_at INTEGER,
        alert_count INTEGER NOT NULL DEFAULT 0,
        next_due_at INTEGER,
        resolved_at INTEGER,
        resolved_reason TEXT,
        PRIMARY KEY (brand_id, chat_id)
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_radar_alerts_brand_status ON sales_radar_alerts(brand_id, status, severity_score DESC)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_radar_alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        severity_score REAL NOT NULL,
        rules_json TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_radar_alert_events_deal ON sales_radar_alert_events(brand_id, chat_id, at, id)');
  }

  getConfig(brandId: string): SalesPlaybookConfig {
    const config = this.readConfigRow(brandId);
    if (!this.promptVersions) return config;
    // #459: the text the model reads is the published campaign version. The row
    // keeps the numeric guardrails, which code enforces deterministically and
    // which are therefore settings, not prompt text.
    this.ensureCampaignSeeded(brandId, config);
    const campaign = resolveTurnPrompt(this.promptVersions, brandId, { platformText: '' }).campaign;
    if (!campaign) return config;
    return {
      ...config,
      personaStyle: isSalesPersonaStyle(campaign.personaStyle) ? campaign.personaStyle : config.personaStyle,
      dialect: isSalesDialect(campaign.dialect) ? campaign.dialect : config.dialect,
      valueProposition: campaign.valueProposition,
      guaranteeStatement: campaign.guaranteeStatement,
    };
  }

  private readConfigRow(brandId: string): SalesPlaybookConfig {
    const row = this.db
      .query<RawConfigRow, [string]>('SELECT * FROM sales_configs WHERE brand_id=? LIMIT 1')
      .get(brandId);
    if (!row) return defaultPlaybookConfig(brandId);
    const style: SalesPersonaStyle = isSalesPersonaStyle(row.persona_style) ? row.persona_style : 'consultative_closer';
    const dialect: SalesDialect = isSalesDialect(row.dialect) ? row.dialect : 'ar-EG';
    return {
      brandId: row.brand_id,
      enabled: row.enabled === 1,
      personaStyle: style,
      dialect,
      maxDiscountPct: row.max_discount_pct,
      requireApprovalAboveCents: row.require_approval_above_cents,
      autoFollowUpHours: row.auto_followup_hours,
      followUpTemplate: row.followup_template,
      valueProposition: row.value_proposition,
      guaranteeStatement: row.guarantee_statement,
      updatedAt: row.updated_at
    };
  }

  /** Stored config plus its derived #509 follow-up warning, as owner-facing surfaces see it. */
  getConfigView(brandId: string): SalesPlaybookConfigView {
    const config = this.getConfig(brandId);
    return { ...config, followUpConfigWarning: resolveFollowUpConfigWarning(config) };
  }

  saveConfig(brandId: string, patch: Partial<Omit<SalesPlaybookConfig, 'brandId' | 'updatedAt'>>): SalesPlaybookConfigView {
    // An empty (or whitespace-only) name clears the setting; any other value
    // must be a Meta template name. Enabling without a template still saves:
    // the returned view carries the #509 warning instead of failing the save.
    const followUpTemplate = patch.followUpTemplate?.trim();
    if (followUpTemplate && !isMetaTemplateName(followUpTemplate)) {
      throw new InvalidSalesConfigError('followUpTemplate must be a Meta template name');
    }
    const current = this.getConfig(brandId);
    const next: SalesPlaybookConfig = {
      ...current,
      ...patch,
      ...(followUpTemplate !== undefined ? { followUpTemplate } : {}),
      brandId,
      maxDiscountPct: Math.max(0, Math.min(50, Math.round(patch.maxDiscountPct ?? current.maxDiscountPct))),
      requireApprovalAboveCents: Math.max(0, Math.round(patch.requireApprovalAboveCents ?? current.requireApprovalAboveCents)),
      autoFollowUpHours: Math.max(1, Math.min(168, Math.round(patch.autoFollowUpHours ?? current.autoFollowUpHours))),
      updatedAt: Date.now()
    };
    if (this.promptVersions) {
      // #459 shim: sales text edits become campaign drafts; the row keeps the
      // published text until the draft passes the gate and its pointer moves.
      const nextText = serializeSalesPrompt(next);
      if (nextText !== serializeSalesPrompt(current)) {
        const versions = this.promptVersions.listVersions(brandId, 'campaign');
        const newest = versions[versions.length - 1];
        try {
          const draft = this.promptVersions.createDraft({
            scopeId: brandId,
            layer: 'campaign',
            content: nextText,
            ...(newest ? { baseVersionId: newest.id } : {}),
          });
          this.lastCampaignDraftId = draft.id;
        } catch (error) {
          if (newest && newest.content === nextText) this.lastCampaignDraftId = newest.id;
          else throw error;
        }
      }
      next.personaStyle = current.personaStyle;
      next.dialect = current.dialect;
      next.valueProposition = current.valueProposition;
      next.guaranteeStatement = current.guaranteeStatement;
    }
    this.db
      .query(
        `INSERT INTO sales_configs (
          brand_id, enabled, persona_style, dialect, max_discount_pct,
          require_approval_above_cents, auto_followup_hours, followup_template, value_proposition, guarantee_statement, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(brand_id) DO UPDATE SET
          enabled=excluded.enabled,
          persona_style=excluded.persona_style,
          dialect=excluded.dialect,
          max_discount_pct=excluded.max_discount_pct,
          require_approval_above_cents=excluded.require_approval_above_cents,
          auto_followup_hours=excluded.auto_followup_hours,
          followup_template=excluded.followup_template,
          value_proposition=excluded.value_proposition,
          guarantee_statement=excluded.guarantee_statement,
          updated_at=excluded.updated_at`
      )
      .run(
        next.brandId,
        next.enabled ? 1 : 0,
        next.personaStyle,
        next.dialect,
        next.maxDiscountPct,
        next.requireApprovalAboveCents,
        next.autoFollowUpHours,
        next.followUpTemplate,
        next.valueProposition,
        next.guaranteeStatement,
        next.updatedAt
      );
    // #509: log warning transitions at the single write path, so the API,
    // MCP and fable-patch saves all surface the same raised/cleared events.
    const previousWarning = resolveFollowUpConfigWarning(current);
    const followUpConfigWarning = resolveFollowUpConfigWarning(next);
    if (followUpConfigWarning && followUpConfigWarning.code !== previousWarning?.code) {
      logEvent('warn', 'sales_followup_config_warning_raised', {
        brand: brandId,
        code: followUpConfigWarning.code,
        reason: followUpConfigWarning.reason,
        field: followUpConfigWarning.field
      });
    } else if (!followUpConfigWarning && previousWarning) {
      logEvent('warn', 'sales_followup_config_warning_cleared', {
        brand: brandId,
        code: previousWarning.code,
        reason: previousWarning.reason,
        field: previousWarning.field
      });
    }
    return { ...next, followUpConfigWarning };
  }

  // ---------------------------------------------------------- pipeline settings

  getPipelineSettings(brandId: string): PipelineSettings {
    const row = this.db
      .query<{ settings_json: string }, [string]>('SELECT settings_json FROM sales_pipeline_settings WHERE brand_id=? LIMIT 1')
      .get(brandId);
    const defaults = defaultPipelineSettings(brandId);
    if (!row) return defaults;
    const parsed = safeParseJson(row.settings_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    const raw = parsed as Partial<PipelineSettings>;
    return {
      ...defaults,
      ...raw,
      brandId,
      stageProbabilities: { ...defaults.stageProbabilities, ...raw.stageProbabilities },
      coolingDays: { ...defaults.coolingDays, ...raw.coolingDays },
      stageChecklists: raw.stageChecklists ?? {},
      // Settings written before radar alerts existed carry no radarAlerts
      // key; the quiet defaults fill in instead of failing the load.
      radarAlerts: { ...defaults.radarAlerts, ...raw.radarAlerts }
    };
  }

  savePipelineSettings(brandId: string, patch: PipelineSettingsPatch): PipelineSettings {
    const current = this.getPipelineSettings(brandId);
    const next: PipelineSettings = {
      ...current,
      ...patch,
      brandId,
      stageProbabilities: { ...current.stageProbabilities, ...patch.stageProbabilities },
      coolingDays: { ...current.coolingDays, ...patch.coolingDays },
      stageChecklists: patch.stageChecklists ?? current.stageChecklists,
      radarAlerts: { ...current.radarAlerts, ...patch.radarAlerts },
      monthlyGoalCurrency: patch.monthlyGoalCurrency ? normalizeCurrency(patch.monthlyGoalCurrency) : patch.monthlyGoalCurrency === undefined ? current.monthlyGoalCurrency : undefined,
      updatedAt: Date.now()
    };
    if (patch.monthlyGoalCurrency && next.monthlyGoalCurrency === 'UNKNOWN') {
      throw new InvalidPipelineSettingsError('monthlyGoalCurrency', 'must be a 3-letter currency code');
    }
    for (const [stage, pct] of Object.entries(next.stageProbabilities)) {
      if (!isSalesStage(stage) || typeof pct !== 'number' || !Number.isSafeInteger(pct) || pct < 0 || pct > 100) {
        throw new InvalidPipelineSettingsError(`stageProbabilities.${stage}`, 'must be an integer 0-100');
      }
    }
    for (const [stage, days] of Object.entries(next.coolingDays)) {
      if (!isSalesStage(stage) || typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1 || days > 365) {
        throw new InvalidPipelineSettingsError(`coolingDays.${stage}`, 'must be an integer 1-365');
      }
    }
    if (!Number.isSafeInteger(next.calibrationSampleFloor) || next.calibrationSampleFloor < 1 || next.calibrationSampleFloor > 1000) {
      throw new InvalidPipelineSettingsError('calibrationSampleFloor', 'must be an integer 1-1000');
    }
    if (!Number.isSafeInteger(next.calibrationWindowDays) || next.calibrationWindowDays < 7 || next.calibrationWindowDays > 730) {
      throw new InvalidPipelineSettingsError('calibrationWindowDays', 'must be an integer 7-730');
    }
    if (next.monthlyGoalCents !== undefined && (!Number.isSafeInteger(next.monthlyGoalCents) || next.monthlyGoalCents < 0)) {
      throw new InvalidPipelineSettingsError('monthlyGoalCents', 'must be a non-negative integer');
    }
    if (!Number.isSafeInteger(next.quoteValidityDays) || next.quoteValidityDays < 1 || next.quoteValidityDays > 90) {
      throw new InvalidPipelineSettingsError('quoteValidityDays', 'must be an integer 1-90');
    }
    for (const [stage, items] of Object.entries(next.stageChecklists)) {
      if (!isSalesStage(stage) || !Array.isArray(items) || items.length > 20 || items.some((i) => typeof i !== 'string' || !i.trim() || i.length > 120)) {
        throw new InvalidPipelineSettingsError(`stageChecklists.${stage}`, 'must be up to 20 items of 1-120 chars');
      }
    }
    if (typeof next.radarAlerts.enabled !== 'boolean') {
      throw new InvalidPipelineSettingsError('radarAlerts.enabled', 'must be a boolean');
    }
    if (typeof next.radarAlerts.minSeverityScore !== 'number' || !Number.isFinite(next.radarAlerts.minSeverityScore) ||
        next.radarAlerts.minSeverityScore < 0 || next.radarAlerts.minSeverityScore > 30) {
      throw new InvalidPipelineSettingsError('radarAlerts.minSeverityScore', 'must be a number 0-30');
    }
    next.radarAlerts.minSeverityScore = Math.round(next.radarAlerts.minSeverityScore * 10) / 10;
    if (!Number.isSafeInteger(next.radarAlerts.cooldownMinutes) || next.radarAlerts.cooldownMinutes < 15 || next.radarAlerts.cooldownMinutes > 10_080) {
      throw new InvalidPipelineSettingsError('radarAlerts.cooldownMinutes', 'must be an integer 15-10080');
    }
    this.db
      .query('INSERT INTO sales_pipeline_settings (brand_id, settings_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(brand_id) DO UPDATE SET settings_json=excluded.settings_json, updated_at=excluded.updated_at')
      .run(brandId, JSON.stringify(next), next.updatedAt);
    return next;
  }

  // ---------------------------------------------------------- radar alerts

  /** Every brand the radar evaluation must visit: brands with deals, plus brands holding alert state. */
  listRadarBrandIds(): string[] {
    return this.db
      .query<{ brand_id: string }, []>(
        `SELECT brand_id FROM (
           SELECT DISTINCT brand_id FROM sales_deals
           UNION
           SELECT DISTINCT brand_id FROM sales_radar_alerts
         ) ORDER BY brand_id`
      )
      .all()
      .map((row) => row.brand_id);
  }

  getRadarAlert(brandId: string, chatId: string): RadarAlertRecord | null {
    const row = this.db
      .query<RawRadarAlertRow, [string, string]>('SELECT * FROM sales_radar_alerts WHERE brand_id=? AND chat_id=? LIMIT 1')
      .get(brandId, chatId);
    return row ? rowToRadarAlert(row) : null;
  }

  listRadarAlerts(brandId: string): RadarAlertRecord[] {
    return this.db
      .query<RawRadarAlertRow, [string]>('SELECT * FROM sales_radar_alerts WHERE brand_id=? ORDER BY severity_score DESC, chat_id')
      .all(brandId)
      .map(rowToRadarAlert);
  }

  /** Active alerts whose deal is still open; a just-closed deal drops out at read time, before the next evaluation writes its resolution. */
  listActiveRadarAlerts(brandId: string): RadarAlertRecord[] {
    return this.db
      .query<RawRadarAlertRow, [string]>(
        `SELECT a.* FROM sales_radar_alerts a
         JOIN sales_deals d ON d.brand_id = a.brand_id AND d.chat_id = a.chat_id
         WHERE a.brand_id=? AND a.status='active' AND d.stage IN ('discovery', 'value_framing', 'objection_handling', 'closing')
         ORDER BY a.severity_score DESC, a.chat_id`
      )
      .all(brandId)
      .map(rowToRadarAlert);
  }

  listRadarAlertEvents(brandId: string, chatId?: string, limit = 50): RadarAlertEventRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = chatId
      ? this.db.query<RawRadarAlertEventRow, [string, string, number]>(
          'SELECT * FROM sales_radar_alert_events WHERE brand_id=? AND chat_id=? ORDER BY at DESC, id DESC LIMIT ?'
        ).all(brandId, chatId, bounded)
      : this.db.query<RawRadarAlertEventRow, [string, number]>(
          'SELECT * FROM sales_radar_alert_events WHERE brand_id=? ORDER BY at DESC, id DESC LIMIT ?'
        ).all(brandId, bounded);
    return rows.map(rowToRadarAlertEvent);
  }

  /** Alerts resolved inside (sinceMs, untilMs]; the CEO digest reports these as closed. */
  resolvedRadarAlertsSince(brandId: string, sinceMs: number, untilMs: number): RadarAlertRecord[] {
    return this.db
      .query<RawRadarAlertRow, [string, number, number]>(
        `SELECT * FROM sales_radar_alerts
         WHERE brand_id=? AND status='resolved' AND resolved_at > ? AND resolved_at <= ?
         ORDER BY resolved_at DESC, chat_id`
      )
      .all(brandId, sinceMs, untilMs)
      .map(rowToRadarAlert);
  }

  /**
   * Persist one alert decision: the deal's alert state and its audit event
   * commit together, so a crash never leaves state without its reason.
   */
  commitRadarAlert(
    alert: RadarAlertRecord,
    event: { kind: RadarAlertEventKind; severity: RadarAlertSeverity; severityScore: number; rules: AtRiskCode[]; reason: string; at: number }
  ): void {
    sqliteTransaction(this.db, 'immediate', () => {
      this.db
        .query(
          `INSERT INTO sales_radar_alerts (
            brand_id, chat_id, status, severity, severity_score, peak_severity_score, risks_json, stage,
            first_raised_at, last_evaluated_at, last_alerted_at, alert_count, next_due_at, resolved_at, resolved_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(brand_id, chat_id) DO UPDATE SET
            status=excluded.status, severity=excluded.severity, severity_score=excluded.severity_score,
            peak_severity_score=excluded.peak_severity_score, risks_json=excluded.risks_json, stage=excluded.stage,
            first_raised_at=excluded.first_raised_at, last_evaluated_at=excluded.last_evaluated_at,
            last_alerted_at=excluded.last_alerted_at, alert_count=excluded.alert_count, next_due_at=excluded.next_due_at,
            resolved_at=excluded.resolved_at, resolved_reason=excluded.resolved_reason`
        )
        .run(
          alert.brandId,
          alert.chatId,
          alert.status,
          alert.severity,
          alert.severityScore,
          alert.peakSeverityScore,
          JSON.stringify(alert.risks),
          alert.stage,
          alert.firstRaisedAt,
          alert.lastEvaluatedAt,
          alert.lastAlertedAt ?? null,
          alert.alertCount,
          alert.nextDueAt ?? null,
          alert.resolvedAt ?? null,
          alert.resolvedReason ?? null
        );
      this.db
        .query('INSERT INTO sales_radar_alert_events (brand_id, chat_id, kind, severity, severity_score, rules_json, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(alert.brandId, alert.chatId, event.kind, event.severity, event.severityScore, JSON.stringify(event.rules), event.reason.slice(0, 200), event.at);
    });
  }

  /** Refresh an active alert's observed score without recording a decision (cooldown evaluations). */
  refreshRadarAlert(alert: RadarAlertRecord): void {
    this.db
      .query(
        `UPDATE sales_radar_alerts
         SET severity=?, severity_score=?, peak_severity_score=?, risks_json=?, stage=?, last_evaluated_at=?
         WHERE brand_id=? AND chat_id=? AND status='active'`
      )
      .run(
        alert.severity,
        alert.severityScore,
        alert.peakSeverityScore,
        JSON.stringify(alert.risks),
        alert.stage,
        alert.lastEvaluatedAt,
        alert.brandId,
        alert.chatId
      );
  }

  // -------------------------------------------------------------- loss taxonomy

  listLossReasons(brandId: string): LossReason[] {
    const rows = this.db
      .query<{ code: string; category: string; label: string; active: number }, [string]>(
        'SELECT code, category, label, active FROM sales_loss_reasons WHERE brand_id=? ORDER BY code'
      )
      .all(brandId);
    const merged = new Map<string, LossReason>(DEFAULT_LOSS_REASONS.map((r) => [r.code, { ...r }]));
    for (const row of rows) {
      merged.set(row.code, {
        code: row.code,
        category: isLossCategory(row.category) ? row.category : 'other',
        label: row.label,
        active: row.active === 1
      });
    }
    return [...merged.values()].toSorted((a, b) => a.code.localeCompare(b.code));
  }

  upsertLossReason(brandId: string, reason: LossReason): LossReason {
    if (!/^[a-z0-9_]{2,40}$/.test(reason.code)) throw new InvalidDealFieldError('lostReason', 'code must be 2-40 chars of a-z, 0-9, _');
    if (!isLossCategory(reason.category)) throw new InvalidDealFieldError('lostReason', 'unknown loss category');
    const label = reason.label.trim().slice(0, 120);
    if (!label) throw new InvalidDealFieldError('lostReason', 'label is required');
    this.db
      .query('INSERT INTO sales_loss_reasons (brand_id, code, category, label, active) VALUES (?, ?, ?, ?, ?) ON CONFLICT(brand_id, code) DO UPDATE SET category=excluded.category, label=excluded.label, active=excluded.active')
      .run(brandId, reason.code, reason.category, label, reason.active ? 1 : 0);
    return { ...reason, label };
  }

  private activeLossReason(brandId: string, code: string | undefined): LossReason | undefined {
    if (!code) return undefined;
    return this.listLossReasons(brandId).find((r) => r.code === code && r.active);
  }

  // -------------------------------------------------------------------- deals

  getDeal(brandId: string, chatId: string): SalesDealState | null {
    const row = this.db
      .query<RawDealRow, [string, string]>('SELECT * FROM sales_deals WHERE brand_id=? AND chat_id=? LIMIT 1')
      .get(brandId, chatId);
    return row ? rowToDeal(row) : null;
  }

  private validateDealFields(deal: DealWriteInput): void {
    checkCentsField('valueCents', deal.valueCents);
    checkCentsField('quotedTotalCents', deal.quotedTotalCents);
    checkCentsField('recurringValueCents', deal.recurringValueCents);
    if (deal.currency !== undefined && !/^[A-Za-z]{3}$/.test(deal.currency.trim())) {
      throw new InvalidDealFieldError('currency', 'must be a 3-letter currency code');
    }
    if (deal.probabilityPct !== undefined && (!Number.isSafeInteger(deal.probabilityPct) || deal.probabilityPct < 0 || deal.probabilityPct > 100)) {
      throw new InvalidDealFieldError('probabilityPct', 'must be an integer 0-100');
    }
    for (const [field, value] of [
      ['expectedCloseAt', deal.expectedCloseAt],
      ['nextActionDueAt', deal.nextActionDueAt],
      ['quoteExpiresAt', deal.quoteExpiresAt],
      ['outcomeAt', deal.outcomeAt]
    ] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new InvalidDealFieldError(field, 'must be a non-negative epoch-ms timestamp');
      }
    }
    if (deal.recurringValueCents !== undefined && deal.recurringPeriod !== undefined && !isRecurringPeriod(deal.recurringPeriod)) {
      throw new InvalidDealFieldError('recurringPeriod', 'must be weekly, monthly, quarterly or yearly');
    }
    if (deal.nextActionState !== undefined && !isNextActionState(deal.nextActionState)) {
      throw new InvalidDealFieldError('nextActionState', 'must be none, open, done or proposed');
    }
  }

  /**
   * The only deal writer. #465: validates forecast fields, requires a
   * taxonomy loss reason on the transition into `lost`, stamps
   * stageEnteredAt/outcomeAt, appends deal events, and auto-applies the
   * stage checklist on entry — all in one transaction.
   */
  upsertDeal(deal: DealWriteInput, opts: { actor?: string; reason?: string } = {}): SalesDealState {
    this.validateDealFields(deal);
    assertConcreteNextAction(deal.nextBestAction);
    const qualificationPatch = parseQualification(deal.qualification);
    if (qualificationPatch === null) throw new InvalidQualificationError();
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(deal.brandId, deal.chatId);
      const fromStage = existing?.stage ?? INITIAL_STAGE;
      if (!isLegalTransition(fromStage, deal.stage)) throw new StageTransitionError(fromStage, deal.stage);
      const qualification = mergeQualification(existing?.qualification ?? {}, qualificationPatch);
      const enteringLost = deal.stage === 'lost' && existing?.stage !== 'lost';
      const lostReason = deal.lostReason ?? (existing?.stage === 'lost' ? existing.lostReason : undefined);
      if (enteringLost || (deal.stage === 'lost' && deal.lostReason !== undefined)) {
        if (!this.activeLossReason(deal.brandId, lostReason)) {
          throw new LossReasonRequiredError(this.listLossReasons(deal.brandId).filter((r) => r.active).map((r) => r.code));
        }
      }
      const now = Date.now();
      const stageChanged = !existing || existing.stage !== deal.stage;
      const next: SalesDealState = {
        ...deal,
        qualification,
        qualified: isQualified(qualification),
        currency: deal.currency ? deal.currency.trim().toUpperCase() : undefined,
        intentScore: Math.max(0, Math.min(100, Math.round(deal.intentScore))),
        lostReason: deal.stage === 'lost' ? lostReason : undefined,
        lostFromStage: deal.stage === 'lost' ? (enteringLost ? existing?.stage ?? 'discovery' : existing?.lostFromStage ?? deal.lostFromStage) : undefined,
        wonReason: deal.stage === 'post_sale' ? deal.wonReason ?? existing?.wonReason : undefined,
        outcomeAt: deal.stage === 'lost' || deal.stage === 'post_sale'
          ? (stageChanged ? now : existing?.outcomeAt ?? deal.outcomeAt ?? now)
          : undefined,
        stageEnteredAt: stageChanged || !existing ? now : existing.stageEnteredAt,
        createdAt: existing?.createdAt ?? now,
        nextActionState: deal.nextActionState ?? existing?.nextActionState ?? (deal.nextActionDueAt !== undefined ? 'open' : 'none'),
        turnCount: deal.turnCount ?? (existing ? existing.turnCount + 1 : 1),
        lastUpdatedAt: now
      };
      this.db
        .query(
          `INSERT INTO sales_deals (
            brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
            recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action, qualification_json, turn_count, last_updated_at,
            value_cents, currency, expected_close_at, stage_entered_at, created_at, lost_reason, lost_from_stage,
            won_reason, outcome_at, next_action_due_at, next_action_state, recurring_value_cents, recurring_period,
            probability_pct, quote_expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(brand_id, chat_id) DO UPDATE SET
            stage=excluded.stage,
            intent_score=excluded.intent_score,
            detected_signals_json=excluded.detected_signals_json,
            active_objection=excluded.active_objection,
            recommended_skus_json=excluded.recommended_skus_json,
            quoted_total_cents=excluded.quoted_total_cents,
            discount_applied_pct=excluded.discount_applied_pct,
            next_best_action=excluded.next_best_action,
            qualification_json=excluded.qualification_json,
            turn_count=excluded.turn_count,
            last_updated_at=excluded.last_updated_at,
            value_cents=excluded.value_cents,
            currency=excluded.currency,
            expected_close_at=excluded.expected_close_at,
            stage_entered_at=excluded.stage_entered_at,
            created_at=excluded.created_at,
            lost_reason=excluded.lost_reason,
            lost_from_stage=excluded.lost_from_stage,
            won_reason=excluded.won_reason,
            outcome_at=excluded.outcome_at,
            next_action_due_at=excluded.next_action_due_at,
            next_action_state=excluded.next_action_state,
            recurring_value_cents=excluded.recurring_value_cents,
            recurring_period=excluded.recurring_period,
            probability_pct=excluded.probability_pct,
            quote_expires_at=excluded.quote_expires_at`
        )
        .run(
          next.brandId,
          next.chatId,
          next.stage,
          next.intentScore,
          JSON.stringify([...new Set(next.detectedSignals)].slice(0, 16)),
          next.activeObjection ?? null,
          JSON.stringify([...new Set(next.recommendedSkus)].slice(0, 20)),
          next.quotedTotalCents ?? null,
          Math.max(0, Math.min(90, Math.round(next.discountAppliedPct))),
          next.nextBestAction,
          JSON.stringify(next.qualification),
          next.turnCount,
          next.lastUpdatedAt,
          next.valueCents ?? null,
          next.currency ?? null,
          next.expectedCloseAt ?? null,
          next.stageEnteredAt,
          next.createdAt,
          next.lostReason ?? null,
          next.lostFromStage ?? null,
          next.wonReason ?? null,
          next.outcomeAt ?? null,
          next.nextActionDueAt ?? null,
          next.nextActionState,
          next.recurringValueCents ?? null,
          next.recurringPeriod ?? null,
          next.probabilityPct ?? null,
          next.quoteExpiresAt ?? null
        );
      if (stageChanged) this.recordTransition(next.brandId, next.chatId, existing?.stage ?? null, next.stage, opts);
      this.recordDealEvents(existing, next, opts.actor ?? 'system', now, false);
      if (stageChanged) this.applyStageChecklist(next, now);
      return next;
    });
  }

  private recordTransition(
    brandId: string,
    chatId: string,
    fromStage: SalesStage | null,
    toStage: SalesStage,
    opts: { actor?: string; reason?: string }
  ): void {
    this.db
      .query(
        'INSERT INTO sales_stage_transitions (brand_id, chat_id, from_stage, to_stage, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(brandId, chatId, fromStage, toStage, (opts.reason ?? '').slice(0, 300), opts.actor ?? 'system', Date.now());
  }

  listStageTransitions(brandId: string, chatId: string, limit = 100): SalesStageTransition[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawTransitionRow, [string, string, number]>(
        'SELECT * FROM sales_stage_transitions WHERE brand_id=? AND chat_id=? ORDER BY at ASC, id ASC LIMIT ?'
      )
      .all(brandId, chatId, bounded);
    return rows.map((row) => ({
      brandId: row.brand_id,
      chatId: row.chat_id,
      fromStage: row.from_stage && isSalesStage(row.from_stage) ? row.from_stage : null,
      toStage: checkedStage(row.to_stage),
      reason: row.reason,
      actor: row.actor,
      at: row.at
    }));
  }

  private recordDealEvents(existing: SalesDealState | null, next: SalesDealState, actor: string, now: number, reopened: boolean): void {
    const snapshot = {
      intentScore: next.intentScore,
      valueCents: next.valueCents ?? next.quotedTotalCents ?? null,
      currency: next.currency ?? null
    };
    const add = (type: DealEventType, payload: Record<string, unknown> = {}) =>
      this.insertEvent(next.brandId, next.chatId, type, existing?.stage ?? null, next.stage, actor, now, { ...snapshot, ...payload });
    if (!existing) {
      add('created');
      add('stage_changed');
      return;
    }
    if (reopened) add('reopened', { previousOutcome: existing.stage });
    if (existing.stage !== next.stage) {
      add('stage_changed');
      if (next.stage === 'lost') add('outcome_lost', { lostReason: next.lostReason, lostFromStage: next.lostFromStage });
      if (next.stage === 'post_sale') add('outcome_won', { wonReason: next.wonReason ?? null });
    }
    if ((existing.valueCents ?? existing.quotedTotalCents) !== (next.valueCents ?? next.quotedTotalCents) || existing.currency !== next.currency) {
      add('value_changed', { from: existing.valueCents ?? existing.quotedTotalCents ?? null, to: next.valueCents ?? next.quotedTotalCents ?? null });
    }
    if (existing.expectedCloseAt !== next.expectedCloseAt) add('expected_close_changed', { from: existing.expectedCloseAt ?? null, to: next.expectedCloseAt ?? null });
    if (existing.probabilityPct !== next.probabilityPct) add('probability_changed', { from: existing.probabilityPct ?? null, to: next.probabilityPct ?? null });
    if (existing.quoteExpiresAt !== next.quoteExpiresAt || existing.quotedTotalCents !== next.quotedTotalCents) {
      add('quote_changed', { quoteExpiresAt: next.quoteExpiresAt ?? null });
    }
    if (existing.nextBestAction !== next.nextBestAction || existing.nextActionDueAt !== next.nextActionDueAt || existing.nextActionState !== next.nextActionState) {
      add('next_action_changed', { text: next.nextBestAction.slice(0, 300), dueAt: next.nextActionDueAt ?? null, state: next.nextActionState });
    }
  }

  private insertEvent(
    brandId: string,
    chatId: string,
    type: DealEventType,
    fromStage: SalesStage | null,
    toStage: SalesStage | null,
    actor: string,
    at: number,
    payload: Record<string, unknown>
  ): number {
    const info = this.db
      .query('INSERT INTO sales_deal_events (brand_id, chat_id, type, from_stage, to_stage, stage_snapshot, actor, at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(brandId, chatId, type, fromStage, toStage, toStage ?? fromStage ?? '', actor.slice(0, 64), at, JSON.stringify(payload));
    return Number(info.lastInsertRowid);
  }

  private applyStageChecklist(deal: SalesDealState, now: number): void {
    const items = this.getPipelineSettings(deal.brandId).stageChecklists[deal.stage] ?? [];
    if (items.length === 0) return;
    const entrySeq = this.insertEvent(deal.brandId, deal.chatId, 'checklist_applied', null, deal.stage, 'system', now, { items: items.length });
    for (const item of items) {
      this.db
        .query('INSERT INTO sales_deal_checklist_items (brand_id, chat_id, stage, item, done, entry_seq, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
        .run(deal.brandId, deal.chatId, deal.stage, item, entrySeq, now);
    }
  }

  /** Owner partial update: forecast fields without a stage move or a turn bump. */
  updateDealFields(
    brandId: string,
    chatId: string,
    patch: Partial<Pick<SalesDealState, 'valueCents' | 'currency' | 'expectedCloseAt' | 'probabilityPct' | 'recurringValueCents' | 'recurringPeriod' | 'quoteExpiresAt' | 'nextBestAction' | 'nextActionDueAt' | 'nextActionState' | 'quotedTotalCents' | 'wonReason'>>,
    actor = 'owner'
  ): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      return this.upsertDeal({ ...existing, ...patch, turnCount: existing.turnCount }, { actor });
    });
  }

  confirmLost(brandId: string, chatId: string, reasonCode: string, actor = 'owner'): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!this.activeLossReason(brandId, reasonCode)) {
        throw new InvalidDealFieldError('lostReason', `unknown loss reason: ${reasonCode}`);
      }
      const lost = this.upsertDeal(
        { ...existing, stage: 'lost', lostReason: reasonCode, turnCount: existing.turnCount },
        { actor }
      );
      this.db
        .query("UPDATE sales_next_action_proposals SET status='applied', resolved_at=?, resolved_by=? WHERE brand_id=? AND chat_id=? AND kind='loss_confirmation' AND status='proposed'")
        .run(Date.now(), actor, brandId, chatId);
      return lost;
    });
  }

  confirmWon(brandId: string, chatId: string, wonReason?: string, actor = 'owner'): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      return this.upsertDeal(
        { ...existing, stage: 'post_sale', wonReason: wonReason?.slice(0, 200), turnCount: existing.turnCount },
        { actor }
      );
    });
  }

  /** Only the owner-facing reopen command may leave a terminal stage. */
  reopenDeal(brandId: string, chatId: string, reason: string, actor = 'owner'): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!isTerminalStage(existing.stage)) throw new StageTransitionError(existing.stage, INITIAL_STAGE);
      const now = Date.now();
      this.db.query(
        `UPDATE sales_deals SET stage=?, stage_entered_at=?, last_updated_at=?, lost_reason=NULL,
         lost_from_stage=NULL, won_reason=NULL, outcome_at=NULL WHERE brand_id=? AND chat_id=?`
      ).run(INITIAL_STAGE, now, now, brandId, chatId);
      const next = this.getDeal(brandId, chatId);
      if (!next) throw new Error('Sales deal disappeared during reopen');
      this.recordTransition(brandId, chatId, existing.stage, INITIAL_STAGE, { actor, reason });
      this.recordDealEvents(existing, next, actor, now, true);
      this.applyStageChecklist(next, now);
      return next;
    });
  }

  listPipeline(brandId: string, limit = 100): SalesDealState[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawDealRow, [string, number]>(
        'SELECT * FROM sales_deals WHERE brand_id=? ORDER BY last_updated_at DESC LIMIT ?'
      )
      .all(brandId, bounded);
    return rows.map(rowToDeal);
  }

  listDealEvents(brandId: string, chatId: string, limit = 200): SalesDealEvent[] {
    const bounded = Math.max(1, Math.min(limit, 1000));
    const rows = this.db
      .query<RawEventRow, [string, string, number]>(
        'SELECT * FROM sales_deal_events WHERE brand_id=? AND chat_id=? ORDER BY at ASC, id ASC LIMIT ?'
      )
      .all(brandId, chatId, bounded);
    return rows.map((row) => {
      const payload = safeParseJson(row.payload_json);
      return {
        id: row.id,
        seq: row.id,
        brandId: row.brand_id,
        chatId: row.chat_id,
        type: DEAL_EVENT_TYPES.find((t) => t === row.type) ?? 'stage_changed',
        fromStage: row.from_stage && isSalesStage(row.from_stage) ? row.from_stage : null,
        toStage: row.to_stage && isSalesStage(row.to_stage) ? row.to_stage : null,
        stageSnapshot: row.stage_snapshot,
        actor: row.actor,
        at: row.at,
        payload: isRecordValue(payload) ? payload : {}
      };
    });
  }

  private stageTimeline(brandId: string, chatId: string): { fromStage: SalesStage | null; toStage: SalesStage; at: number }[] {
    // The v2 transition ledger is already authoritative; the CRM event stream mirrors moves.
    return this.db.query<{ from_stage: string | null; to_stage: string; at: number }, [string, string]>(
      'SELECT from_stage, to_stage, at FROM sales_stage_transitions WHERE brand_id=? AND chat_id=? ORDER BY at ASC, id ASC'
    ).all(brandId, chatId).flatMap(row => isSalesStage(row.to_stage) ? [{
      fromStage: isSalesStage(row.from_stage) ? row.from_stage : null,
      toStage: row.to_stage,
      at: row.at
    }] : []);
  }

  getTimeInStage(brandId: string, chatId: string, now = Date.now()): TimeInStageResult {
    return timeInStage(this.stageTimeline(brandId, chatId), now);
  }

  // ------------------------------------------------------- next-action inbox

  proposeNextAction(
    brandId: string,
    input: { candidateChatIds: string[]; text: string; dueAt?: number; actor?: string }
  ): NextActionProposal {
    const text = input.text.trim().slice(0, 300);
    if (!text) throw new InvalidDealFieldError('nextBestAction', 'text is required');
    if (input.dueAt !== undefined && (!Number.isFinite(input.dueAt) || input.dueAt < 0)) {
      throw new InvalidDealFieldError('nextActionDueAt', 'must be a non-negative epoch-ms timestamp');
    }
    return sqliteTransaction(this.db, 'immediate', () => {
      const candidates = input.candidateChatIds
        .slice(0, 50)
        .map((chatId) => this.getDeal(brandId, chatId))
        .filter((d): d is SalesDealState => d !== null)
        .map((d) => ({ chatId: d.chatId, stage: d.stage }));
      const routing = routeNextAction(candidates);
      const now = Date.now();
      const info = this.db
        .query('INSERT INTO sales_next_action_proposals (brand_id, chat_id, kind, text, due_at, proposed_reason, status, inbox_reason, actor, created_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          brandId,
          routing.status === 'applied' ? routing.chatId : null,
          'next_action',
          text,
          input.dueAt ?? null,
          null,
          routing.status === 'applied' ? 'applied' : 'proposed',
          routing.status === 'inbox' ? routing.reason : null,
          (input.actor ?? 'agent').slice(0, 64),
          now,
          routing.status === 'applied' ? now : null,
          routing.status === 'applied' ? (input.actor ?? 'agent').slice(0, 64) : null
        );
      const id = Number(info.lastInsertRowid);
      if (routing.status === 'applied') {
        this.updateDealFields(brandId, routing.chatId, {
          nextBestAction: text,
          nextActionDueAt: input.dueAt,
          nextActionState: 'open'
        }, input.actor ?? 'agent');
      }
      return this.requireProposal(brandId, id);
    });
  }

  proposeLossConfirmation(brandId: string, chatId: string, proposedReason: string, actor = 'agent'): NextActionProposal {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!OPEN_STAGES.includes(existing.stage)) throw new InvalidDealFieldError('chatId', 'deal is not an open pipeline deal');
      const reason = this.activeLossReason(brandId, proposedReason)?.code ?? 'other';
      const pending = this.db.query<RawProposalRow, [string, string]>(
        "SELECT * FROM sales_next_action_proposals WHERE brand_id=? AND chat_id=? AND kind='loss_confirmation' AND status='proposed' ORDER BY id LIMIT 1"
      ).get(brandId, chatId);
      if (pending) return rowToProposal(pending);
      const now = Date.now();
      const info = this.db
        .query('INSERT INTO sales_next_action_proposals (brand_id, chat_id, kind, text, due_at, proposed_reason, status, inbox_reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(brandId, chatId, 'loss_confirmation', `Confirm loss: ${reason}`, null, reason, 'proposed', 'owner_confirmation', actor.slice(0, 64), now);
      return this.requireProposal(brandId, Number(info.lastInsertRowid));
    });
  }

  private requireProposal(brandId: string, id: number): NextActionProposal {
    const proposal = this.getProposal(brandId, id);
    if (!proposal) throw new Error('Proposal not found');
    return proposal;
  }

  private getProposal(brandId: string, id: number): NextActionProposal | null {
    const row = this.db
      .query<RawProposalRow, [string, number]>('SELECT * FROM sales_next_action_proposals WHERE brand_id=? AND id=? LIMIT 1')
      .get(brandId, id);
    return row ? rowToProposal(row) : null;
  }

  listNextActionInbox(brandId: string, limit = 100): NextActionProposal[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawProposalRow, [string, number]>(
        "SELECT * FROM sales_next_action_proposals WHERE brand_id=? AND status='proposed' ORDER BY id ASC LIMIT ?"
      )
      .all(brandId, bounded);
    return rows.map(rowToProposal);
  }

  resolveNextAction(
    brandId: string,
    proposalId: number,
    resolution: { chatId?: string; dismiss?: boolean; actor?: string }
  ): NextActionProposal {
    return sqliteTransaction(this.db, 'immediate', () => {
      const proposal = this.getProposal(brandId, proposalId);
      if (!proposal) throw new Error('Proposal not found');
      if (proposal.status !== 'proposed') throw new Error('Proposal already resolved');
      const actor = (resolution.actor ?? 'owner').slice(0, 64);
      const now = Date.now();
      if (resolution.dismiss) {
        this.db.query("UPDATE sales_next_action_proposals SET status='dismissed', resolved_at=?, resolved_by=? WHERE id=?").run(now, actor, proposalId);
        return this.requireProposal(brandId, proposalId);
      }
      if (proposal.kind === 'loss_confirmation') {
        if (!proposal.chatId) throw new Error('Loss proposal has no deal');
        this.confirmLost(brandId, proposal.chatId, proposal.proposedReason ?? 'other', actor);
        return this.requireProposal(brandId, proposalId);
      }
      const chatId = resolution.chatId ?? proposal.chatId;
      if (!chatId) throw new InvalidDealFieldError('chatId', 'choose the deal this next action belongs to');
      const deal = this.getDeal(brandId, chatId);
      if (!deal || !OPEN_STAGES.includes(deal.stage)) throw new InvalidDealFieldError('chatId', 'deal is not an open pipeline deal');
      this.updateDealFields(brandId, chatId, {
        nextBestAction: proposal.text,
        nextActionDueAt: proposal.dueAt,
        nextActionState: 'open'
      }, actor);
      this.db.query("UPDATE sales_next_action_proposals SET status='applied', chat_id=?, resolved_at=?, resolved_by=? WHERE id=?").run(chatId, now, actor, proposalId);
      return this.requireProposal(brandId, proposalId);
    });
  }

  // ---------------------------------------------------------------- checklist

  listChecklist(brandId: string, chatId: string): DealChecklistItem[] {
    const rows = this.db
      .query<{ id: number; stage: string; item: string; done: number; entry_seq: number; created_at: number; done_at: number | null }, [string, string, string, string]>(
        `SELECT id, stage, item, done, entry_seq, created_at, done_at FROM sales_deal_checklist_items
         WHERE brand_id=? AND chat_id=? AND entry_seq = (SELECT MAX(entry_seq) FROM sales_deal_checklist_items WHERE brand_id=? AND chat_id=?)
         ORDER BY id ASC`
      )
      .all(brandId, chatId, brandId, chatId);
    return rows.map((row) => ({
      id: row.id,
      brandId,
      chatId,
      stage: checkedStage(row.stage),
      item: row.item,
      done: row.done === 1,
      entrySeq: row.entry_seq,
      createdAt: row.created_at,
      doneAt: row.done_at ?? undefined
    }));
  }

  toggleChecklistItem(brandId: string, chatId: string, itemId: number, done: boolean): DealChecklistItem {
    return sqliteTransaction(this.db, 'immediate', () => {
      const now = Date.now();
      const info = this.db
        .query(`UPDATE sales_deal_checklist_items SET done=?, done_at=? WHERE brand_id=? AND chat_id=? AND id=?
          AND entry_seq = (SELECT MAX(entry_seq) FROM sales_deal_checklist_items WHERE brand_id=? AND chat_id=?)`)
        .run(done ? 1 : 0, done ? now : null, brandId, chatId, itemId, brandId, chatId);
      if (info.changes === 0) throw new Error('Checklist item not found');
      const item = this.listChecklist(brandId, chatId).find((i) => i.id === itemId);
      if (!item) throw new Error('Checklist item not found');
      return item;
    });
  }

  // -------------------------------------------------------------- intelligence

  private outcomeHistories(brandId: string): { histories: DealOutcomeHistory[]; intentSamples: { intentScore: number; outcome: 'won' | 'lost'; closedAt: number }[] } {
    const deals = this.listPipeline(brandId, 500);
    const histories: DealOutcomeHistory[] = [];
    const intentSamples: { intentScore: number; outcome: 'won' | 'lost'; closedAt: number }[] = [];
    for (const deal of deals) {
      // Only the current, measured episode can train calibration. A legacy
      // terminal row without a recorded outcome or an open reopen is not a label.
      if ((deal.stage !== 'post_sale' && deal.stage !== 'lost') || deal.outcomeAt === undefined) continue;
      const outcome = deal.stage === 'post_sale' ? 'won' : 'lost';
      const event = this.db.query<{ payload_json: string }, [string, string, string, number]>(
        'SELECT payload_json FROM sales_deal_events WHERE brand_id=? AND chat_id=? AND type=? AND at=? ORDER BY id DESC LIMIT 1'
      ).get(brandId, deal.chatId, outcome === 'won' ? 'outcome_won' : 'outcome_lost', deal.outcomeAt);
      if (!event) continue;
      const timeline = this.stageTimeline(brandId, deal.chatId);
      const episode = timeline.findLastIndex(step => step.fromStage !== null && isTerminalStage(step.fromStage) && OPEN_STAGES.includes(step.toStage));
      const visited = [...new Set(timeline.slice(Math.max(episode, 0)).map(step => step.toStage))];
      histories.push({ stagesVisited: visited.length ? visited : [deal.stage], outcome, closedAt: deal.outcomeAt });
      const snapshot = safeParseJson(event.payload_json);
      if (isRecordValue(snapshot) && typeof snapshot.intentScore === 'number') {
        intentSamples.push({ intentScore: snapshot.intentScore, outcome, closedAt: deal.outcomeAt });
      }
    }
    return { histories, intentSamples };
  }

  getIntelligence(brandId: string, now = Date.now()): PipelineIntelligence {
    const settings = this.getPipelineSettings(brandId);
    const deals = this.listPipeline(brandId, 500);
    const { histories, intentSamples } = this.outcomeHistories(brandId);
    const intentReport = intentCalibration(intentSamples, { sampleFloor: settings.calibrationSampleFloor, windowDays: settings.calibrationWindowDays }, now);
    const radarAlerts = this.listActiveRadarAlerts(brandId);
    const alertByChat = new Map(radarAlerts.map((alert) => [alert.chatId, alert]));
    const atRisk: AtRiskEntryWithAlert[] = atRiskRadar(deals, settings, now).map((entry) => {
      const alert = alertByChat.get(entry.chatId);
      if (!alert) return entry;
      return {
        chatId: entry.chatId,
        stage: entry.stage,
        risks: entry.risks,
        severityScore: entry.severityScore,
        alert: {
          severity: alert.severity,
          severityScore: alert.severityScore,
          alertCount: alert.alertCount,
          ...(alert.lastAlertedAt !== undefined ? { lastAlertedAt: alert.lastAlertedAt } : {}),
          ...(alert.nextDueAt !== undefined ? { nextDueAt: alert.nextDueAt } : {})
        }
      };
    });
    return {
      forecast: buildForecast(deals, settings, now, { intentDriftFlagged: intentReport.driftFlagged }),
      calibration: calibrateStages(histories, settings, now),
      intentCalibration: intentReport,
      losses: lossAnalytics(deals.filter((d) => d.stage === 'lost'), this.listLossReasons(brandId)),
      atRisk,
      radarAlerts,
      settings,
      lossReasons: this.listLossReasons(brandId),
      inbox: this.listNextActionInbox(brandId)
    };
  }

  getMetrics(brandId: string): SalesPipelineMetrics {
    const deals = this.listPipeline(brandId, 500);
    const byStage: Record<SalesStage, number> = {
      discovery: 0,
      value_framing: 0,
      objection_handling: 0,
      closing: 0,
      post_sale: 0,
      lost: 0
    };
    let scoreSum = 0;
    let totalQuotedCents = 0;
    let qualifiedDeals = 0;

    for (const deal of deals) {
      byStage[deal.stage] += 1;
      scoreSum += deal.intentScore;
      if (deal.qualified) qualifiedDeals += 1;
      if (deal.quotedTotalCents && deal.stage !== 'lost') {
        totalQuotedCents += deal.quotedTotalCents;
      }
    }

    const settings = this.getPipelineSettings(brandId);
    const forecast = buildForecast(deals, settings, Date.now());
    const weightedCentsByCurrency: Record<string, number> = {};
    for (const entry of forecast.currencies) weightedCentsByCurrency[entry.currency] = entry.weightedCents;

    return {
      totalDeals: deals.length,
      avgIntentScore: deals.length ? Math.round(scoreSum / deals.length) : 0,
      totalQuotedCents,
      byStage,
      qualifiedDeals,
      qualificationRate: deals.length ? qualifiedDeals / deals.length : 0,
      openDeals: deals.filter((d) => OPEN_STAGES.includes(d.stage)).length,
      atRiskCount: atRiskRadar(deals, settings, Date.now()).length,
      radarAlertCount: this.listActiveRadarAlerts(brandId).length,
      weightedCentsByCurrency
    };
  }

  close(): void {
    this.db.close();
  }
}
