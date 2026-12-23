import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateFlywheelSchema } from './flywheel-schema';
import { openDatabase } from '../persistence/sqlite/datastore';
import { existingDataFilePath } from '../persistence/sqlite/data-files';
import {
  scrubFlywheelText,
  type FlywheelDimension,
  type FlywheelLesson,
  type FlywheelProposal,
  type FlywheelVerdict,
  type LessonAuditEntry,
  type LessonFailureStats,
  type LessonState,
  type GroundingTrace,
  type HandoffOutcome,
  type HandoffStats,
  type ProposalState,
  type RetrievalObservation,
  type RouteQualityStat,
  type RouteRecord,
  type StageStats,
  type TurnEvent,
} from './types';
import {
  type AuditRow,
  type LessonRow,
  type ProposalRow,
  type RouteRow,
  type TraceRow,
  type TurnEventRow,
  type VerdictRow,
  auditFromRow,
  lessonFromRow,
  proposalFromRow,
  routeFromRow,
  traceFromRow,
  turnEventFromRow,
  verdictFromRow,
} from './flywheel-rows';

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
    migrateFlywheelSchema(this.db);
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
