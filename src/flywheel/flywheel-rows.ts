import {
  type FlywheelDimension,
  type FlywheelLesson,
  type FlywheelProposal,
  type FlywheelVerdict,
  type LessonAuditAction,
  type LessonAuditEntry,
  type LessonMechanism,
  type LessonState,
  type GroundingTrace,
  type HandoffOutcome,
  type ProposalScope,
  type ProposalState,
  type ProposalTargetSurface,
  type RouteOutcome,
  type RouteRecord,
  type RouteTier,
  type RouterPreference,
  type TurnEvent,
} from './types';

/** Row shapes, checked enum readers and row mappers for FlywheelStore. Split out of flywheel-store.ts for #270. */

export interface VerdictRow {
  id: string; brand_id: string; turn_id: string; inbound_message_id: string | null; chat_id: string; dimension: string;
  verdict: string; labels_json: string; evidence_excerpt: string; failure_class: string | null;
  judged_at: number; model_calls: number;
}

export interface ProposalRow {
  id: string; brand_id: string; failure_class: string; scope: string; target_surface: string;
  target_ref: string | null; bullet: string; expected_effect: string; risk: string;
  evidence_turn_ids_json: string; state: string; bullet_hash: string; created_at: number;
  reviewed_at: number | null; review_note: string | null;
}

export function checkedDimension(value: string): FlywheelDimension {
  if (value === 'memory_hygiene' || value === 'grounding' || value === 'tone' || value === 'claim_safety' || value === 'handoff_quality') return value;
  throw new Error('Invalid persisted flywheel dimension');
}

export function checkedVerdict(value: string): FlywheelVerdict['verdict'] {
  if (value === 'yes' || value === 'no' || value === 'unknown') return value;
  throw new Error('Invalid persisted flywheel verdict');
}

export function checkedScope(value: string): ProposalScope {
  if (value === 'brand' || value === 'agent') return value;
  throw new Error('Invalid persisted proposal scope');
}

export function checkedSurface(value: string): ProposalTargetSurface {
  if (value === 'brand_memory' || value === 'prompt' || value === 'knowledge' || value === 'router' || value === 'tone') return value;
  throw new Error('Invalid persisted proposal target surface');
}

export function checkedState(value: string): ProposalState {
  if (value === 'proposed' || value === 'reviewed' || value === 'rejected' || value === 'applied') return value;
  throw new Error('Invalid persisted proposal state');
}

export function checkedMechanism(value: string): LessonMechanism {
  if (value === 'prompt_version' || value === 'workbook_rule' || value === 'knowledge_entry' || value === 'router_preference') return value;
  throw new Error('Invalid persisted lesson mechanism');
}

export function checkedLessonState(value: string): LessonState {
  if (value === 'active' || value === 'reverted' || value === 'superseded') return value;
  throw new Error('Invalid persisted lesson state');
}

export function checkedAuditAction(value: string): LessonAuditAction {
  if (
    value === 'applied' || value === 'reverted' || value === 'superseded' || value === 'gate_blocked'
    || value === 'gate_overridden' || value === 'regression_flagged' || value === 'review_due' || value === 'manual'
  ) return value;
  throw new Error('Invalid persisted lesson audit action');
}

export interface LessonRow {
  id: string; brand_id: string; proposal_id: string; failure_class: string; scope: string;
  target_surface: string; mechanism: string; bullet: string; state: string; applied_by: string;
  applied_at: number; review_by: number; prompt_version_id: string | null; previous_version_id: string | null;
  workbook_rule: string | null; knowledge_source_id: string | null; router_preference_json: string | null; baseline_judged: number;
  baseline_failures: number; gate_json: string; evidence_turn_ids_json: string;
  regression_suspected_at: number | null; review_due_at: number | null;
  reverted_at: number | null; reverted_by: string | null;
}

export interface AuditRow {
  id: string; brand_id: string; proposal_id: string; lesson_id: string | null;
  action: string; actor: string; detail: string; at: number;
}

export interface RouteRow {
  id: string; brand_id: string; inbound_message_id: string; chat_id: string;
  tier: string; role: string; selected_model: string; source: string;
  confidence: number; router_latency_ms: number; turn_latency_ms: number;
  outcome: string; preference_applied: number; decided_at: number;
}

export interface TurnEventRow {
  id: string; brand_id: string; chat_id: string; kind: string;
  from_stage: string | null; to_stage: string | null; source: string | null;
  inbound_message_id: string | null; reason: string | null;
  outcome: string | null; resolved_at: number | null; at: number;
}

export interface TraceRow {
  id: string; brand_id: string; chat_id: string; inbound_message_id: string;
  reply_message_id: string | null; consult_state: string; consult_hits: number;
  consult_truncated: number; knowledge_source_ids_json: string;
  fact_refs_json: string; lesson_ids_json: string; prompt_version_id: string | null;
  reply_hash: string; recorded_at: number;
}

export function checkedTier(value: string): RouteTier {
  if (value === 'trivial' || value === 'standard' || value === 'complex') return value;
  throw new Error('Invalid persisted route tier');
}

export function checkedOutcome(value: string): RouteOutcome {
  if (value === 'matched' || value === 'no_match' || value === 'failed') return value;
  throw new Error('Invalid persisted route outcome');
}

export function checkedHandoffOutcome(value: string): HandoffOutcome {
  if (value === 'human_replied' || value === 'agent_resumed' || value === 'abandoned') return value;
  throw new Error('Invalid persisted handoff outcome');
}

export function parseRouterPreferenceJson(json: string): RouterPreference {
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

export function routeFromRow(row: RouteRow): RouteRecord {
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

export function turnEventFromRow(row: TurnEventRow): TurnEvent {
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

export function parseFactRefs(json: string): Array<{ key: string; valueHash: string }> {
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

export function traceFromRow(row: TraceRow): GroundingTrace {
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

export function parseGate(json: string): FlywheelLesson['gate'] {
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

export function lessonFromRow(row: LessonRow): FlywheelLesson {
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

export function auditFromRow(row: AuditRow): LessonAuditEntry {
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

export function parseStringArray(json: string): string[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

export function verdictFromRow(row: VerdictRow): FlywheelVerdict {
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

export function proposalFromRow(row: ProposalRow): FlywheelProposal {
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
