import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { existingDataFilePath } from '../persistence/sqlite/data-files';
import {
  scrubFlywheelText,
  type FlywheelDimension,
  type FlywheelLesson,
  type FlywheelProposal,
  type FlywheelVerdict,
  type LessonAuditAction,
  type LessonAuditEntry,
  type LessonFailureStats,
  type LessonMechanism,
  type LessonState,
  type GroundingTrace,
  type HandoffOutcome,
  type HandoffStats,
  type ProposalScope,
  type ProposalState,
  type ProposalTargetSurface,
  type RetrievalObservation,
  type RouteOutcome,
  type RouteQualityStat,
  type RouteRecord,
  type RouteTier,
  type RouterPreference,
  type StageStats,
  type TurnEvent,
} from './types';

interface VerdictRow {
  id: string; brand_id: string; turn_id: string; inbound_message_id: string | null; chat_id: string; dimension: string;
  verdict: string; labels_json: string; evidence_excerpt: string; failure_class: string | null;
  judged_at: number; model_calls: number;
}

interface ProposalRow {
  id: string; brand_id: string; failure_class: string; scope: string; target_surface: string;
  target_ref: string | null; bullet: string; expected_effect: string; risk: string;
  evidence_turn_ids_json: string; state: string; bullet_hash: string; created_at: number;
  reviewed_at: number | null; review_note: string | null;
}

function checkedDimension(value: string): FlywheelDimension {
  if (value === 'memory_hygiene' || value === 'grounding' || value === 'tone' || value === 'claim_safety' || value === 'handoff_quality') return value;
  throw new Error('Invalid persisted flywheel dimension');
}

function checkedVerdict(value: string): FlywheelVerdict['verdict'] {
  if (value === 'yes' || value === 'no' || value === 'unknown') return value;
  throw new Error('Invalid persisted flywheel verdict');
}

function checkedScope(value: string): ProposalScope {
  if (value === 'brand' || value === 'agent') return value;
  throw new Error('Invalid persisted proposal scope');
}

function checkedSurface(value: string): ProposalTargetSurface {
  if (value === 'brand_memory' || value === 'prompt' || value === 'knowledge' || value === 'router' || value === 'tone') return value;
  throw new Error('Invalid persisted proposal target surface');
}

function checkedState(value: string): ProposalState {
  if (value === 'proposed' || value === 'reviewed' || value === 'rejected' || value === 'applied') return value;
  throw new Error('Invalid persisted proposal state');
}

function checkedMechanism(value: string): LessonMechanism {
  if (value === 'prompt_version' || value === 'workbook_rule' || value === 'knowledge_entry' || value === 'router_preference') return value;
  throw new Error('Invalid persisted lesson mechanism');
}

function checkedLessonState(value: string): LessonState {
  if (value === 'active' || value === 'reverted' || value === 'superseded') return value;
  throw new Error('Invalid persisted lesson state');
}

function checkedAuditAction(value: string): LessonAuditAction {
  if (
    value === 'applied' || value === 'reverted' || value === 'superseded' || value === 'gate_blocked'
    || value === 'gate_overridden' || value === 'regression_flagged' || value === 'review_due' || value === 'manual'
  ) return value;
  throw new Error('Invalid persisted lesson audit action');
}

interface LessonRow {
  id: string; brand_id: string; proposal_id: string; failure_class: string; scope: string;
  target_surface: string; mechanism: string; bullet: string; state: string; applied_by: string;
  applied_at: number; review_by: number; prompt_version_id: string | null; previous_version_id: string | null;
  workbook_rule: string | null; knowledge_source_id: string | null; router_preference_json: string | null; baseline_judged: number;
  baseline_failures: number; gate_json: string; evidence_turn_ids_json: string;
  regression_suspected_at: number | null; review_due_at: number | null;
  reverted_at: number | null; reverted_by: string | null;
}

interface AuditRow {
  id: string; brand_id: string; proposal_id: string; lesson_id: string | null;
  action: string; actor: string; detail: string; at: number;
}

interface RouteRow {
  id: string; brand_id: string; inbound_message_id: string; chat_id: string;
  tier: string; role: string; selected_model: string; source: string;
  confidence: number; router_latency_ms: number; turn_latency_ms: number;
  outcome: string; preference_applied: number; decided_at: number;
}

interface TurnEventRow {
  id: string; brand_id: string; chat_id: string; kind: string;
  from_stage: string | null; to_stage: string | null; source: string | null;
  inbound_message_id: string | null; reason: string | null;
  outcome: string | null; resolved_at: number | null; at: number;
}

interface TraceRow {
  id: string; brand_id: string; chat_id: string; inbound_message_id: string;
  reply_message_id: string | null; consult_state: string; consult_hits: number;
  consult_truncated: number; knowledge_source_ids_json: string;
  fact_refs_json: string; lesson_ids_json: string; prompt_version_id: string | null;
  reply_hash: string; recorded_at: number;
}

function checkedTier(value: string): RouteTier {
  if (value === 'trivial' || value === 'standard' || value === 'complex') return value;
  throw new Error('Invalid persisted route tier');
}

function checkedOutcome(value: string): RouteOutcome {
  if (value === 'matched' || value === 'no_match' || value === 'failed') return value;
  throw new Error('Invalid persisted route outcome');
}

function checkedHandoffOutcome(value: string): HandoffOutcome {
  if (value === 'human_replied' || value === 'agent_resumed' || value === 'abandoned') return value;
  throw new Error('Invalid persisted handoff outcome');
}

function parseRouterPreferenceJson(json: string): RouterPreference {
  const value: unknown = JSON.parse(json);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = Object.fromEntries(Object.entries(value));
    const tier = record.tier;
    if ((record.kind === 'tier_floor' || record.kind === 'tier_ceiling')
      && (tier === 'trivial' || tier === 'standard' || tier === 'complex')) {
      return { kind: record.kind, tier };
    }
  }
  throw new Error('Invalid persisted router preference');
}

function routeFromRow(row: RouteRow): RouteRecord {
  return {
    id: row.id,
    brandId: row.brand_id,
    inboundMessageId: row.inbound_message_id,
    chatId: row.chat_id,
    tier: checkedTier(row.tier),
    role: row.role,
    selectedModel: row.selected_model,
    source: row.source === 'jev_external' ? 'jev_external' : 'orchestrator',
    confidence: row.confidence,
    routerLatencyMs: row.router_latency_ms,
    turnLatencyMs: row.turn_latency_ms,
    outcome: checkedOutcome(row.outcome),
    preferenceApplied: row.preference_applied === 1,
    decidedAt: row.decided_at,
  };
}

function turnEventFromRow(row: TurnEventRow): TurnEvent {
  return {
    id: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    kind: row.kind === 'handoff_started' ? 'handoff_started' : 'stage_transition',
    ...(row.from_stage ? { fromStage: row.from_stage } : {}),
    ...(row.to_stage ? { toStage: row.to_stage } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(row.inbound_message_id ? { inboundMessageId: row.inbound_message_id } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.outcome ? { outcome: checkedHandoffOutcome(row.outcome) } : {}),
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
    at: row.at,
  };
}

function parseFactRefs(json: string): Array<{ key: string; valueHash: string }> {
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value)) return [];
  const refs: Array<{ key: string; valueHash: string }> = [];
  for (const entry of value) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = Object.fromEntries(Object.entries(entry));
      if (typeof record.key === 'string' && typeof record.valueHash === 'string') {
        refs.push({ key: record.key, valueHash: record.valueHash });
      }
    }
  }
  return refs;
}

function traceFromRow(row: TraceRow): GroundingTrace {
  const state = row.consult_state;
  return {
    id: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    inboundMessageId: row.inbound_message_id,
    ...(row.reply_message_id ? { replyMessageId: row.reply_message_id } : {}),
    consultState: state === 'evidence' || state === 'empty' || state === 'unavailable' ? state : 'not_consulted',
    consultHits: row.consult_hits,
    consultTruncated: row.consult_truncated === 1,
    knowledgeSourceIds: parseStringArray(row.knowledge_source_ids_json),
    factRefs: parseFactRefs(row.fact_refs_json),
    lessonIds: parseStringArray(row.lesson_ids_json),
    ...(row.prompt_version_id ? { promptVersionId: row.prompt_version_id } : {}),
    replyHash: row.reply_hash,
    recordedAt: row.recorded_at,
  };
}

function parseGate(json: string): FlywheelLesson['gate'] {
  const value: unknown = JSON.parse(json);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = Object.fromEntries(Object.entries(value));
    const outcome = record.outcome;
    if (outcome === 'pass' || outcome === 'regression' || outcome === 'inconclusive') {
      return {
        outcome,
        failingCaseIds: Array.isArray(record.failingCaseIds)
          ? record.failingCaseIds.filter((entry): entry is string => typeof entry === 'string')
          : [],
        detail: typeof record.detail === 'string' ? record.detail : '',
        overridden: record.overridden === true,
      };
    }
  }
  throw new Error('Invalid persisted lesson gate record');
}

function lessonFromRow(row: LessonRow): FlywheelLesson {
  return {
    id: row.id,
    brandId: row.brand_id,
    proposalId: row.proposal_id,
    failureClass: row.failure_class,
    scope: checkedScope(row.scope),
    targetSurface: checkedSurface(row.target_surface),
    mechanism: checkedMechanism(row.mechanism),
    bullet: row.bullet,
    state: checkedLessonState(row.state),
    appliedBy: row.applied_by,
    appliedAt: row.applied_at,
    reviewBy: row.review_by,
    ...(row.prompt_version_id ? { promptVersionId: row.prompt_version_id } : {}),
    ...(row.previous_version_id ? { previousVersionId: row.previous_version_id } : {}),
    ...(row.workbook_rule ? { workbookRule: row.workbook_rule } : {}),
    ...(row.knowledge_source_id ? { knowledgeSourceId: row.knowledge_source_id } : {}),
    ...(row.router_preference_json ? { routerPreference: parseRouterPreferenceJson(row.router_preference_json) } : {}),
    baseline: { judged: row.baseline_judged, failures: row.baseline_failures },
    gate: parseGate(row.gate_json),
    evidenceTurnIds: parseStringArray(row.evidence_turn_ids_json),
    ...(row.regression_suspected_at !== null ? { regressionSuspectedAt: row.regression_suspected_at } : {}),
    ...(row.review_due_at !== null ? { reviewDueAt: row.review_due_at } : {}),
    ...(row.reverted_at !== null ? { revertedAt: row.reverted_at } : {}),
    ...(row.reverted_by ? { revertedBy: row.reverted_by } : {}),
  };
}

function auditFromRow(row: AuditRow): LessonAuditEntry {
  return {
    id: row.id,
    brandId: row.brand_id,
    proposalId: row.proposal_id,
    ...(row.lesson_id ? { lessonId: row.lesson_id } : {}),
    action: checkedAuditAction(row.action),
    actor: row.actor,
    detail: row.detail,
    at: row.at,
  };
}

function parseStringArray(json: string): string[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function verdictFromRow(row: VerdictRow): FlywheelVerdict {
  return {
    id: row.id,
    brandId: row.brand_id,
    turnId: row.turn_id,
    ...(row.inbound_message_id ? { inboundMessageId: row.inbound_message_id } : {}),
    chatId: row.chat_id,
    dimension: checkedDimension(row.dimension),
    verdict: checkedVerdict(row.verdict),
    labels: parseStringArray(row.labels_json),
    evidenceExcerpt: row.evidence_excerpt,
    ...(row.failure_class ? { failureClass: row.failure_class } : {}),
    judgedAt: row.judged_at,
    modelCalls: row.model_calls,
  };
}

function proposalFromRow(row: ProposalRow): FlywheelProposal {
  return {
    id: row.id,
    brandId: row.brand_id,
    failureClass: row.failure_class,
    scope: checkedScope(row.scope),
    targetSurface: checkedSurface(row.target_surface),
    ...(row.target_ref ? { targetRef: row.target_ref } : {}),
    bullet: row.bullet,
    expectedEffect: row.expected_effect,
    risk: row.risk,
    evidenceTurnIds: parseStringArray(row.evidence_turn_ids_json),
    state: checkedState(row.state),
    bulletHash: row.bullet_hash,
    createdAt: row.created_at,
    ...(row.reviewed_at !== null ? { reviewedAt: row.reviewed_at } : {}),
    ...(row.review_note !== null ? { reviewNote: row.review_note } : {}),
  };
}

export function flywheelBulletHash(failureClass: string, bullet: string): string {
  return createHash('sha256').update(`${failureClass}\n${bullet}`).digest('hex');
}

/**
 * Durable flywheel state: verdicts deduped by (brand, turn, dimension) so a
 * turn is never re-judged or re-paid, proposals deduped by bullet hash +
 * failure class, retrieval observations for the gaps aggregator, and judge
 * run accounting for the budget caps.
 */
export class FlywheelStore {
  private db: Database;

  constructor({ dbPath = existingDataFilePath('flywheel') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'agent.flywheel', [{
      version: 1,
      name: 'flywheel-judge-baseline',
      up: (db) => {
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_verdicts(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, turn_id TEXT NOT NULL, chat_id TEXT NOT NULL,
          dimension TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('yes','no','unknown')),
          labels_json TEXT NOT NULL, evidence_excerpt TEXT NOT NULL, failure_class TEXT,
          judged_at INTEGER NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
          UNIQUE(brand_id, turn_id, dimension))`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_brand ON flywheel_verdicts(brand_id, judged_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_proposals(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, failure_class TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
          target_surface TEXT NOT NULL, target_ref TEXT, bullet TEXT NOT NULL,
          expected_effect TEXT NOT NULL, risk TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('proposed','reviewed','rejected')),
          bullet_hash TEXT NOT NULL, created_at INTEGER NOT NULL, reviewed_at INTEGER, review_note TEXT,
          UNIQUE(brand_id, bullet_hash))`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_proposals_brand ON flywheel_proposals(brand_id, state, created_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_retrieval_observations(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, best_candidate_score REAL NOT NULL,
          match_threshold REAL NOT NULL, evidence_count INTEGER NOT NULL, observed_at INTEGER NOT NULL)`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_obs_brand ON flywheel_retrieval_observations(brand_id, observed_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_judge_runs(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, started_at INTEGER NOT NULL,
          judged INTEGER NOT NULL, model_calls INTEGER NOT NULL, failures INTEGER NOT NULL,
          proposals_created INTEGER NOT NULL, budget_exhausted INTEGER NOT NULL)`);
      },
    }, {
      version: 2,
      name: 'flywheel-apply-lessons',
      up: (db) => {
        // #458 slice 2: proposals gain the 'applied' state; SQLite cannot
        // widen a CHECK in place, so rebuild the table preserving every row.
        db.run(`CREATE TABLE flywheel_proposals_v2(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, failure_class TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
          target_surface TEXT NOT NULL, target_ref TEXT, bullet TEXT NOT NULL,
          expected_effect TEXT NOT NULL, risk TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('proposed','reviewed','rejected','applied')),
          bullet_hash TEXT NOT NULL, created_at INTEGER NOT NULL, reviewed_at INTEGER, review_note TEXT,
          UNIQUE(brand_id, bullet_hash))`);
        db.run(`INSERT INTO flywheel_proposals_v2(id,brand_id,failure_class,scope,target_surface,target_ref,bullet,expected_effect,risk,evidence_turn_ids_json,state,bullet_hash,created_at,reviewed_at,review_note)
          SELECT id,brand_id,failure_class,scope,target_surface,target_ref,bullet,expected_effect,risk,evidence_turn_ids_json,state,bullet_hash,created_at,reviewed_at,review_note FROM flywheel_proposals`);
        db.run('DROP TABLE flywheel_proposals');
        db.run('ALTER TABLE flywheel_proposals_v2 RENAME TO flywheel_proposals');
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_proposals_brand ON flywheel_proposals(brand_id, state, created_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_lessons(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, proposal_id TEXT NOT NULL,
          failure_class TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
          target_surface TEXT NOT NULL,
          mechanism TEXT NOT NULL CHECK(mechanism IN ('prompt_version','workbook_rule','knowledge_entry')),
          bullet TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','reverted','superseded')),
          applied_by TEXT NOT NULL, applied_at INTEGER NOT NULL, review_by INTEGER NOT NULL,
          prompt_version_id TEXT, previous_version_id TEXT, workbook_rule TEXT, knowledge_source_id TEXT,
          baseline_judged INTEGER NOT NULL DEFAULT 0, baseline_failures INTEGER NOT NULL DEFAULT 0,
          gate_json TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
          regression_suspected_at INTEGER, review_due_at INTEGER, reverted_at INTEGER, reverted_by TEXT)`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_brand ON flywheel_lessons(brand_id, state, applied_at)');
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_proposal ON flywheel_lessons(proposal_id)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_lesson_audit(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, proposal_id TEXT NOT NULL, lesson_id TEXT,
          action TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL)`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_audit_proposal ON flywheel_lesson_audit(proposal_id, at)');
      },
    }, {
      version: 3,
      name: 'flywheel-router-traces',
      up: (db) => {
        // #458 slice 3: router accounting, stage/handoff producers, grounding
        // traces, router-preference lessons. Verdicts gain the inbound join
        // key; lessons gain the router_preference mechanism (table rebuild
        // widens the mechanism CHECK, preserving every row).
        db.run('ALTER TABLE flywheel_verdicts ADD COLUMN inbound_message_id TEXT');
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_inbound ON flywheel_verdicts(brand_id, inbound_message_id)');
        db.run(`CREATE TABLE flywheel_lessons_v3(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, proposal_id TEXT NOT NULL,
          failure_class TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
          target_surface TEXT NOT NULL,
          mechanism TEXT NOT NULL CHECK(mechanism IN ('prompt_version','workbook_rule','knowledge_entry','router_preference')),
          bullet TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','reverted','superseded')),
          applied_by TEXT NOT NULL, applied_at INTEGER NOT NULL, review_by INTEGER NOT NULL,
          prompt_version_id TEXT, previous_version_id TEXT, workbook_rule TEXT, knowledge_source_id TEXT,
          router_preference_json TEXT,
          baseline_judged INTEGER NOT NULL DEFAULT 0, baseline_failures INTEGER NOT NULL DEFAULT 0,
          gate_json TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
          regression_suspected_at INTEGER, review_due_at INTEGER, reverted_at INTEGER, reverted_by TEXT)`);
        db.run(`INSERT INTO flywheel_lessons_v3(id,brand_id,proposal_id,failure_class,scope,target_surface,mechanism,bullet,state,applied_by,applied_at,review_by,prompt_version_id,previous_version_id,workbook_rule,knowledge_source_id,baseline_judged,baseline_failures,gate_json,evidence_turn_ids_json,regression_suspected_at,review_due_at,reverted_at,reverted_by)
          SELECT id,brand_id,proposal_id,failure_class,scope,target_surface,mechanism,bullet,state,applied_by,applied_at,review_by,prompt_version_id,previous_version_id,workbook_rule,knowledge_source_id,baseline_judged,baseline_failures,gate_json,evidence_turn_ids_json,regression_suspected_at,review_due_at,reverted_at,reverted_by FROM flywheel_lessons`);
        db.run('DROP TABLE flywheel_lessons');
        db.run('ALTER TABLE flywheel_lessons_v3 RENAME TO flywheel_lessons');
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_brand ON flywheel_lessons(brand_id, state, applied_at)');
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_proposal ON flywheel_lessons(proposal_id)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_route_records(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, inbound_message_id TEXT NOT NULL,
          chat_id TEXT NOT NULL, tier TEXT NOT NULL CHECK(tier IN ('trivial','standard','complex')),
          role TEXT NOT NULL, selected_model TEXT NOT NULL, source TEXT NOT NULL,
          confidence REAL NOT NULL, router_latency_ms INTEGER NOT NULL, turn_latency_ms INTEGER NOT NULL,
          outcome TEXT NOT NULL CHECK(outcome IN ('matched','no_match','failed')),
          preference_applied INTEGER NOT NULL DEFAULT 0, decided_at INTEGER NOT NULL,
          UNIQUE(brand_id, inbound_message_id))`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_routes_brand ON flywheel_route_records(brand_id, decided_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_turn_events(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('stage_transition','handoff_started')),
          from_stage TEXT, to_stage TEXT, source TEXT, inbound_message_id TEXT,
          reason TEXT, outcome TEXT, resolved_at INTEGER, at INTEGER NOT NULL)`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_events_brand ON flywheel_turn_events(brand_id, kind, at)');
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_events_chat ON flywheel_turn_events(brand_id, chat_id, at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_grounding_traces(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL,
          inbound_message_id TEXT NOT NULL, reply_message_id TEXT,
          consult_state TEXT NOT NULL, consult_hits INTEGER NOT NULL, consult_truncated INTEGER NOT NULL DEFAULT 0,
          knowledge_source_ids_json TEXT NOT NULL, fact_refs_json TEXT NOT NULL,
          lesson_ids_json TEXT NOT NULL, prompt_version_id TEXT,
          reply_hash TEXT NOT NULL, recorded_at INTEGER NOT NULL,
          UNIQUE(brand_id, inbound_message_id))`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_traces_reply ON flywheel_grounding_traces(brand_id, reply_message_id)');
      },
    }]);
  }

  getVerdict(brandId: string, turnId: string, dimension: FlywheelDimension): FlywheelVerdict | undefined {
    const row = this.db.query<VerdictRow, [string, string, string]>(
      'SELECT * FROM flywheel_verdicts WHERE brand_id=? AND turn_id=? AND dimension=?',
    ).get(brandId, turnId, dimension);
    return row ? verdictFromRow(row) : undefined;
  }

  recordVerdict(input: Omit<FlywheelVerdict, 'id'>): { verdict: FlywheelVerdict; inserted: boolean } {
    const existing = this.getVerdict(input.brandId, input.turnId, input.dimension);
    if (existing) return { verdict: existing, inserted: false };
    const verdict: FlywheelVerdict = {
      ...input,
      id: randomUUID(),
      evidenceExcerpt: scrubFlywheelText(input.evidenceExcerpt),
      labels: input.labels.map((label) => scrubFlywheelText(label)).slice(0, 12),
    };
    this.db.query(`INSERT INTO flywheel_verdicts(id,brand_id,turn_id,inbound_message_id,chat_id,dimension,verdict,labels_json,evidence_excerpt,failure_class,judged_at,model_calls)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      verdict.id, verdict.brandId, verdict.turnId, verdict.inboundMessageId ?? null, verdict.chatId, verdict.dimension, verdict.verdict,
      JSON.stringify(verdict.labels), verdict.evidenceExcerpt, verdict.failureClass ?? null,
      verdict.judgedAt, verdict.modelCalls,
    );
    return { verdict, inserted: true };
  }

  listVerdicts(input: { brandId: string; dimension?: FlywheelDimension; limit?: number }): FlywheelVerdict[] {
    const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));
    const rows = input.dimension
      ? this.db.query<VerdictRow, [string, string, number]>(
        'SELECT * FROM flywheel_verdicts WHERE brand_id=? AND dimension=? ORDER BY judged_at DESC LIMIT ?',
      ).all(input.brandId, input.dimension, limit)
      : this.db.query<VerdictRow, [string, number]>(
        'SELECT * FROM flywheel_verdicts WHERE brand_id=? ORDER BY judged_at DESC LIMIT ?',
      ).all(input.brandId, limit);
    return rows.map(verdictFromRow);
  }

  recordProposal(input: Omit<FlywheelProposal, 'id' | 'state' | 'bulletHash'> & { createdAt: number }): { proposal: FlywheelProposal; inserted: boolean } {
    const bulletHash = flywheelBulletHash(input.failureClass, input.bullet);
    const existingRow = this.db.query<ProposalRow, [string, string]>(
      'SELECT * FROM flywheel_proposals WHERE brand_id=? AND bullet_hash=?',
    ).get(input.brandId, bulletHash);
    if (existingRow) {
      const existing = proposalFromRow(existingRow);
      const mergedEvidence = [...new Set([...existing.evidenceTurnIds, ...input.evidenceTurnIds])];
      if (mergedEvidence.length !== existing.evidenceTurnIds.length) {
        this.db.query('UPDATE flywheel_proposals SET evidence_turn_ids_json=? WHERE id=?')
          .run(JSON.stringify(mergedEvidence), existing.id);
        existing.evidenceTurnIds = mergedEvidence;
      }
      return { proposal: existing, inserted: false };
    }
    const proposal: FlywheelProposal = { ...input, id: randomUUID(), state: 'proposed', bulletHash };
    this.db.query(`INSERT INTO flywheel_proposals(id,brand_id,failure_class,scope,target_surface,target_ref,bullet,expected_effect,risk,evidence_turn_ids_json,state,bullet_hash,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      proposal.id, proposal.brandId, proposal.failureClass, proposal.scope, proposal.targetSurface,
      proposal.targetRef ?? null, proposal.bullet, proposal.expectedEffect, proposal.risk,
      JSON.stringify(proposal.evidenceTurnIds), proposal.state, proposal.bulletHash, proposal.createdAt,
    );
    return { proposal, inserted: true };
  }

  listProposals(input: { brandId: string; state?: ProposalState; limit?: number }): FlywheelProposal[] {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
    const rows = input.state
      ? this.db.query<ProposalRow, [string, string, number]>(
        'SELECT * FROM flywheel_proposals WHERE brand_id=? AND state=? ORDER BY created_at DESC LIMIT ?',
      ).all(input.brandId, input.state, limit)
      : this.db.query<ProposalRow, [string, number]>(
        'SELECT * FROM flywheel_proposals WHERE brand_id=? ORDER BY created_at DESC LIMIT ?',
      ).all(input.brandId, limit);
    return rows.map(proposalFromRow);
  }

  getProposal(id: string): FlywheelProposal | undefined {
    const row = this.db.query<ProposalRow, [string]>('SELECT * FROM flywheel_proposals WHERE id=?').get(id);
    return row ? proposalFromRow(row) : undefined;
  }

  reviewProposal(id: string, state: 'reviewed' | 'rejected', note?: string, now = Date.now()): FlywheelProposal | undefined {
    const existing = this.getProposal(id);
    if (!existing) return undefined;
    this.db.query('UPDATE flywheel_proposals SET state=?, reviewed_at=?, review_note=? WHERE id=?')
      .run(state, now, note ? scrubFlywheelText(note) : null, id);
    return this.getProposal(id);
  }

  markProposalApplied(id: string, now = Date.now()): FlywheelProposal | undefined {
    const existing = this.getProposal(id);
    if (!existing) return undefined;
    this.db.query('UPDATE flywheel_proposals SET state=?, reviewed_at=COALESCE(reviewed_at,?) WHERE id=?')
      .run('applied', now, id);
    return this.getProposal(id);
  }

  recordLesson(input: Omit<FlywheelLesson, 'id' | 'state'>): FlywheelLesson {
    const lesson: FlywheelLesson = { ...input, id: randomUUID(), state: 'active' };
    this.db.query(`INSERT INTO flywheel_lessons(id,brand_id,proposal_id,failure_class,scope,target_surface,mechanism,bullet,state,applied_by,applied_at,review_by,prompt_version_id,previous_version_id,workbook_rule,knowledge_source_id,router_preference_json,baseline_judged,baseline_failures,gate_json,evidence_turn_ids_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      lesson.id, lesson.brandId, lesson.proposalId, lesson.failureClass, lesson.scope, lesson.targetSurface,
      lesson.mechanism, lesson.bullet, lesson.state, lesson.appliedBy, lesson.appliedAt, lesson.reviewBy,
      lesson.promptVersionId ?? null, lesson.previousVersionId ?? null, lesson.workbookRule ?? null,
      lesson.knowledgeSourceId ?? null,
      lesson.routerPreference ? JSON.stringify(lesson.routerPreference) : null,
      lesson.baseline.judged, lesson.baseline.failures,
      JSON.stringify(lesson.gate), JSON.stringify(lesson.evidenceTurnIds),
    );
    return lesson;
  }

  getLesson(id: string): FlywheelLesson | undefined {
    const row = this.db.query<LessonRow, [string]>('SELECT * FROM flywheel_lessons WHERE id=?').get(id);
    return row ? lessonFromRow(row) : undefined;
  }

  listLessons(input: { brandId: string; state?: LessonState; limit?: number }): FlywheelLesson[] {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
    const rows = input.state
      ? this.db.query<LessonRow, [string, string, number]>(
        'SELECT * FROM flywheel_lessons WHERE brand_id=? AND state=? ORDER BY applied_at DESC LIMIT ?',
      ).all(input.brandId, input.state, limit)
      : this.db.query<LessonRow, [string, number]>(
        'SELECT * FROM flywheel_lessons WHERE brand_id=? ORDER BY applied_at DESC LIMIT ?',
      ).all(input.brandId, limit);
    return rows.map(lessonFromRow);
  }

  updateLesson(id: string, patch: {
    state?: LessonState;
    regressionSuspectedAt?: number;
    reviewDueAt?: number;
    revertedAt?: number;
    revertedBy?: string;
  }): FlywheelLesson | undefined {
    const existing = this.getLesson(id);
    if (!existing) return undefined;
    this.db.query(`UPDATE flywheel_lessons SET
      state=?, regression_suspected_at=?, review_due_at=?, reverted_at=?, reverted_by=? WHERE id=?`).run(
      patch.state ?? existing.state,
      patch.regressionSuspectedAt ?? existing.regressionSuspectedAt ?? null,
      patch.reviewDueAt ?? existing.reviewDueAt ?? null,
      patch.revertedAt ?? existing.revertedAt ?? null,
      patch.revertedBy ?? existing.revertedBy ?? null,
      id,
    );
    return this.getLesson(id);
  }

  recordLessonAudit(input: Omit<LessonAuditEntry, 'id'>): LessonAuditEntry {
    const entry: LessonAuditEntry = { ...input, id: randomUUID(), detail: scrubFlywheelText(input.detail) };
    this.db.query(`INSERT INTO flywheel_lesson_audit(id,brand_id,proposal_id,lesson_id,action,actor,detail,at)
      VALUES(?,?,?,?,?,?,?,?)`).run(
      entry.id, entry.brandId, entry.proposalId, entry.lessonId ?? null, entry.action, entry.actor, entry.detail, entry.at,
    );
    return entry;
  }

  listLessonAudit(input: { brandId: string; proposalId?: string; lessonId?: string; limit?: number }): LessonAuditEntry[] {
    const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));
    if (input.proposalId) {
      return this.db.query<AuditRow, [string, string, number]>(
        'SELECT * FROM flywheel_lesson_audit WHERE brand_id=? AND proposal_id=? ORDER BY at ASC LIMIT ?',
      ).all(input.brandId, input.proposalId, limit).map(auditFromRow);
    }
    if (input.lessonId) {
      return this.db.query<AuditRow, [string, string, number]>(
        'SELECT * FROM flywheel_lesson_audit WHERE brand_id=? AND lesson_id=? ORDER BY at ASC LIMIT ?',
      ).all(input.brandId, input.lessonId, limit).map(auditFromRow);
    }
    return this.db.query<AuditRow, [string, number]>(
      'SELECT * FROM flywheel_lesson_audit WHERE brand_id=? ORDER BY at DESC LIMIT ?',
    ).all(input.brandId, limit).map(auditFromRow);
  }

  /**
   * Failure-class stats in a window: failures are 'no' verdicts carrying the
   * class; judged is every verdict in the class's dimension. The class
   * prefix before the first dot names the dimension (distiller contract).
   */
  failureStats(input: { brandId: string; failureClass: string; since: number; until: number }): LessonFailureStats {
    const dimension = input.failureClass.split('.')[0] ?? '';
    const judgedRow = this.db.query<{ total: number }, [string, string, number, number]>(
      'SELECT COUNT(*) AS total FROM flywheel_verdicts WHERE brand_id=? AND dimension=? AND judged_at>=? AND judged_at<?',
    ).get(input.brandId, dimension, input.since, input.until);
    const failuresRow = this.db.query<{ total: number }, [string, string, number, number]>(
      "SELECT COUNT(*) AS total FROM flywheel_verdicts WHERE brand_id=? AND failure_class=? AND verdict='no' AND judged_at>=? AND judged_at<?",
    ).get(input.brandId, input.failureClass, input.since, input.until);
    return { judged: judgedRow?.total ?? 0, failures: failuresRow?.total ?? 0 };
  }

  recordRetrievalObservation(input: RetrievalObservation): void {
    this.db.query(`INSERT INTO flywheel_retrieval_observations(id,brand_id,best_candidate_score,match_threshold,evidence_count,observed_at)
      VALUES(?,?,?,?,?,?)`).run(randomUUID(), input.brandId, input.bestCandidateScore, input.matchThreshold, input.evidenceCount, input.observedAt);
  }

  listRetrievalObservations(input: { brandId: string; since?: number; limit?: number }): RetrievalObservation[] {
    const limit = Math.max(1, Math.min(input.limit ?? 1000, 5000));
    const rows = this.db.query<{ brand_id: string; best_candidate_score: number; match_threshold: number; evidence_count: number; observed_at: number }, [string, number, number]>(
      'SELECT * FROM flywheel_retrieval_observations WHERE brand_id=? AND observed_at>=? ORDER BY observed_at DESC LIMIT ?',
    ).all(input.brandId, input.since ?? 0, limit);
    return rows.map((row) => ({
      brandId: row.brand_id,
      bestCandidateScore: row.best_candidate_score,
      matchThreshold: row.match_threshold,
      evidenceCount: row.evidence_count,
      observedAt: row.observed_at,
    }));
  }

  recordJudgeRun(input: { brandId: string; startedAt: number; judged: number; modelCalls: number; failures: number; proposalsCreated: number; budgetExhausted: boolean }): void {
    this.db.query(`INSERT INTO flywheel_judge_runs(id,brand_id,started_at,judged,model_calls,failures,proposals_created,budget_exhausted)
      VALUES(?,?,?,?,?,?,?,?)`).run(
      randomUUID(), input.brandId, input.startedAt, input.judged, input.modelCalls,
      input.failures, input.proposalsCreated, input.budgetExhausted ? 1 : 0,
    );
  }

  // ---- #458 slice 3: router accounting ----

  recordRouteDecision(input: Omit<RouteRecord, 'id'>): { record: RouteRecord; inserted: boolean } {
    const existing = this.db.query<RouteRow, [string, string]>(
      'SELECT * FROM flywheel_route_records WHERE brand_id=? AND inbound_message_id=?',
    ).get(input.brandId, input.inboundMessageId);
    if (existing) return { record: routeFromRow(existing), inserted: false };
    const record: RouteRecord = { ...input, id: randomUUID() };
    this.db.query(`INSERT INTO flywheel_route_records(id,brand_id,inbound_message_id,chat_id,tier,role,selected_model,source,confidence,router_latency_ms,turn_latency_ms,outcome,preference_applied,decided_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      record.id, record.brandId, record.inboundMessageId, record.chatId, record.tier, record.role,
      record.selectedModel, record.source, record.confidence, record.routerLatencyMs, record.turnLatencyMs,
      record.outcome, record.preferenceApplied ? 1 : 0, record.decidedAt,
    );
    return { record, inserted: true };
  }

  getRouteRecord(input: { brandId: string; inboundMessageId: string }): RouteRecord | undefined {
    const row = this.db.query<RouteRow, [string, string]>(
      'SELECT * FROM flywheel_route_records WHERE brand_id=? AND inbound_message_id=?',
    ).get(input.brandId, input.inboundMessageId);
    return row ? routeFromRow(row) : undefined;
  }

  routerStats(input: { brandId: string; since?: number }): { matched: number; noMatch: number; failed: number } {
    const rows = this.db.query<{ outcome: string; total: number }, [string, number]>(
      'SELECT outcome, COUNT(*) AS total FROM flywheel_route_records WHERE brand_id=? AND decided_at>=? GROUP BY outcome',
    ).all(input.brandId, input.since ?? 0);
    const stats = { matched: 0, noMatch: 0, failed: 0 };
    for (const row of rows) {
      if (row.outcome === 'matched') stats.matched = row.total;
      else if (row.outcome === 'no_match') stats.noMatch = row.total;
      else if (row.outcome === 'failed') stats.failed = row.total;
    }
    return stats;
  }

  /**
   * Per-route quality: route records joined to verdicts on the inbound
   * message id. A turn counts judged once per route even when several
   * dimensions judged it; a failure is any 'no' verdict on the turn.
   */
  routeQuality(input: { brandId: string; since?: number }): RouteQualityStat[] {
    const routes = this.db.query<RouteRow, [string, number]>(
      'SELECT * FROM flywheel_route_records WHERE brand_id=? AND decided_at>=? ORDER BY decided_at ASC',
    ).all(input.brandId, input.since ?? 0).map(routeFromRow);
    const verdictRows = this.db.query<{ inbound_message_id: string; verdict: string }, [string]>(
      'SELECT inbound_message_id, verdict FROM flywheel_verdicts WHERE brand_id=? AND inbound_message_id IS NOT NULL',
    ).all(input.brandId);
    const verdictByInbound = new Map<string, { judged: boolean; failed: boolean }>();
    for (const row of verdictRows) {
      const entry = verdictByInbound.get(row.inbound_message_id) ?? { judged: false, failed: false };
      entry.judged = true;
      if (row.verdict === 'no') entry.failed = true;
      verdictByInbound.set(row.inbound_message_id, entry);
    }
    const byRoute = new Map<string, RouteQualityStat & { latencyTotal: number }>();
    for (const route of routes) {
      const key = `${route.tier}\n${route.selectedModel}`;
      const stat = byRoute.get(key) ?? {
        tier: route.tier, selectedModel: route.selectedModel,
        turns: 0, judged: 0, failures: 0, avgTurnLatencyMs: 0, latencyTotal: 0,
      };
      stat.turns += 1;
      stat.latencyTotal += route.turnLatencyMs;
      const verdict = verdictByInbound.get(route.inboundMessageId);
      if (verdict?.judged) stat.judged += 1;
      if (verdict?.failed) stat.failures += 1;
      byRoute.set(key, stat);
    }
    const quality: RouteQualityStat[] = [];
    for (const entry of byRoute.values()) {
      const stat: RouteQualityStat = {
        tier: entry.tier,
        selectedModel: entry.selectedModel,
        turns: entry.turns,
        judged: entry.judged,
        failures: entry.failures,
        avgTurnLatencyMs: entry.turns > 0 ? Math.round(entry.latencyTotal / entry.turns) : 0,
      };
      if (entry.judged > 0) stat.failureRate = entry.failures / entry.judged;
      quality.push(stat);
    }
    return quality.toSorted((a, b) => (b.failureRate ?? 0) - (a.failureRate ?? 0) || b.turns - a.turns);
  }

  // ---- #458 slice 3: stage / handoff producers ----

  recordTurnEvent(input: Omit<TurnEvent, 'id'>): { event: TurnEvent } {
    const event: TurnEvent = {
      ...input,
      id: randomUUID(),
      ...(input.reason ? { reason: scrubFlywheelText(input.reason) } : {}),
    };
    this.db.query(`INSERT INTO flywheel_turn_events(id,brand_id,chat_id,kind,from_stage,to_stage,source,inbound_message_id,reason,outcome,resolved_at,at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      event.id, event.brandId, event.chatId, event.kind,
      event.fromStage ?? null, event.toStage ?? null, event.source ?? null,
      event.inboundMessageId ?? null, event.reason ?? null,
      event.outcome ?? null, event.resolvedAt ?? null, event.at,
    );
    return { event };
  }

  listOpenHandoffs(input: { brandId: string; limit?: number }): TurnEvent[] {
    const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));
    return this.db.query<TurnEventRow, [string, number]>(
      "SELECT * FROM flywheel_turn_events WHERE brand_id=? AND kind='handoff_started' AND outcome IS NULL ORDER BY at ASC LIMIT ?",
    ).all(input.brandId, limit).map(turnEventFromRow);
  }

  resolveHandoff(eventId: string, outcome: HandoffOutcome, resolvedAt: number): TurnEvent | undefined {
    this.db.query("UPDATE flywheel_turn_events SET outcome=?, resolved_at=? WHERE id=? AND kind='handoff_started' AND outcome IS NULL")
      .run(outcome, resolvedAt, eventId);
    const row = this.db.query<TurnEventRow, [string]>('SELECT * FROM flywheel_turn_events WHERE id=?').get(eventId);
    return row ? turnEventFromRow(row) : undefined;
  }

  handoffForTurn(input: { brandId: string; chatId: string; inboundMessageId?: string; before: number }): TurnEvent | undefined {
    const row = input.inboundMessageId
      ? this.db.query<TurnEventRow, [string, string]>(
        "SELECT * FROM flywheel_turn_events WHERE brand_id=? AND kind='handoff_started' AND inbound_message_id=? ORDER BY at DESC LIMIT 1",
      ).get(input.brandId, input.inboundMessageId)
      : this.db.query<TurnEventRow, [string, string, number]>(
        "SELECT * FROM flywheel_turn_events WHERE brand_id=? AND kind='handoff_started' AND chat_id=? AND at<=? ORDER BY at DESC LIMIT 1",
      ).get(input.brandId, input.chatId, input.before);
    return row ? turnEventFromRow(row) : undefined;
  }

  handoffStats(input: { brandId: string; since?: number }): HandoffStats {
    const rows = this.db.query<TurnEventRow, [string, number]>(
      "SELECT * FROM flywheel_turn_events WHERE brand_id=? AND kind='handoff_started' AND at>=? ORDER BY at ASC",
    ).all(input.brandId, input.since ?? 0).map(turnEventFromRow);
    const stats: HandoffStats = { handoffs: rows.length, resolved: 0, open: 0, byOutcome: {}, byReason: {} };
    for (const row of rows) {
      if (row.outcome) {
        stats.resolved += 1;
        stats.byOutcome[row.outcome] = (stats.byOutcome[row.outcome] ?? 0) + 1;
      } else {
        stats.open += 1;
      }
      const reason = row.reason ?? 'unknown';
      stats.byReason[reason] = (stats.byReason[reason] ?? 0) + 1;
    }
    return stats;
  }

  stageStats(input: { brandId: string; since?: number }): StageStats {
    const rows = this.db.query<{ to_stage: string | null; total: number }, [string, number]>(
      "SELECT to_stage, COUNT(*) AS total FROM flywheel_turn_events WHERE brand_id=? AND kind='stage_transition' AND at>=? GROUP BY to_stage",
    ).all(input.brandId, input.since ?? 0);
    const stats: StageStats = { transitions: 0, byToStage: {} };
    for (const row of rows) {
      stats.transitions += row.total;
      if (row.to_stage) stats.byToStage[row.to_stage] = row.total;
    }
    return stats;
  }

  /** The stage a chat held at a moment: latest transition at or before it. */
  stageAt(input: { brandId: string; chatId: string; at: number }): string | undefined {
    const row = this.db.query<{ to_stage: string | null }, [string, string, number]>(
      "SELECT to_stage FROM flywheel_turn_events WHERE brand_id=? AND chat_id=? AND kind='stage_transition' AND at<=? ORDER BY at DESC LIMIT 1",
    ).get(input.brandId, input.chatId, input.at);
    return row?.to_stage ?? undefined;
  }

  listTurnEvents(input: { brandId: string; kind?: TurnEvent['kind']; limit?: number }): TurnEvent[] {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 1000));
    const rows = input.kind
      ? this.db.query<TurnEventRow, [string, string, number]>(
        'SELECT * FROM flywheel_turn_events WHERE brand_id=? AND kind=? ORDER BY at DESC LIMIT ?',
      ).all(input.brandId, input.kind, limit)
      : this.db.query<TurnEventRow, [string, number]>(
        'SELECT * FROM flywheel_turn_events WHERE brand_id=? ORDER BY at DESC LIMIT ?',
      ).all(input.brandId, limit);
    return rows.map(turnEventFromRow);
  }

  // ---- #458 slice 3: grounding traces ----

  recordGroundingTrace(input: Omit<GroundingTrace, 'id'>): { trace: GroundingTrace; inserted: boolean } {
    const existing = this.getGroundingTrace({ brandId: input.brandId, turnId: input.inboundMessageId });
    if (existing) return { trace: existing, inserted: false };
    const trace: GroundingTrace = { ...input, id: randomUUID() };
    this.db.query(`INSERT INTO flywheel_grounding_traces(id,brand_id,chat_id,inbound_message_id,reply_message_id,consult_state,consult_hits,consult_truncated,knowledge_source_ids_json,fact_refs_json,lesson_ids_json,prompt_version_id,reply_hash,recorded_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      trace.id, trace.brandId, trace.chatId, trace.inboundMessageId, trace.replyMessageId ?? null,
      trace.consultState, trace.consultHits, trace.consultTruncated ? 1 : 0,
      JSON.stringify(trace.knowledgeSourceIds.slice(0, 32)),
      JSON.stringify(trace.factRefs.slice(0, 64)),
      JSON.stringify(trace.lessonIds.slice(0, 32)),
      trace.promptVersionId ?? null, trace.replyHash, trace.recordedAt,
    );
    return { trace, inserted: true };
  }

  linkTraceReply(input: { brandId: string; inboundMessageId: string; replyMessageId: string }): void {
    this.db.query('UPDATE flywheel_grounding_traces SET reply_message_id=? WHERE brand_id=? AND inbound_message_id=? AND reply_message_id IS NULL')
      .run(input.replyMessageId, input.brandId, input.inboundMessageId);
  }

  /** Look a trace up by either the inbound id it was recorded under or the reply id linked later. */
  getGroundingTrace(input: { brandId: string; turnId: string }): GroundingTrace | undefined {
    const row = this.db.query<TraceRow, [string, string, string]>(
      'SELECT * FROM flywheel_grounding_traces WHERE brand_id=? AND (inbound_message_id=? OR reply_message_id=?) LIMIT 1',
    ).get(input.brandId, input.turnId, input.turnId);
    return row ? traceFromRow(row) : undefined;
  }

  close(): void {
    this.db.close();
  }

  judgeModelCallsSince(brandId: string, since: number): number {
    const row = this.db.query<{ total: number | null }, [string, number]>(
      'SELECT COALESCE(SUM(model_calls),0) AS total FROM flywheel_judge_runs WHERE brand_id=? AND started_at>=?',
    ).get(brandId, since);
    return row?.total ?? 0;
  }
}
