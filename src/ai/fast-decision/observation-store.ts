/**
 * #456: append-only fast-decision observation store + persisted lifecycle state.
 *
 * Data minimization: an observation holds verdicts, timing and cost only — never message
 * text, chat ids, or contact identifiers — so the ledger carries nothing about a contact.
 * Observations are insert-only; there is no update or delete path.
 */
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../../persistence/sqlite/migrations';
import { isRecord } from '../../domain/sqlite-values';
import {
  getFastDecisionTask,
  isLifecycleState,
  type FastDecisionCoverageReason,
  type FastDecisionLifecycleState,
} from './tasks';

export type FastDecisionObservationMode = 'observing' | 'deciding' | 'replay';

export interface FastDecisionObservationInput {
  taskId: string;
  mode: FastDecisionObservationMode;
  jevVerdict?: string;
  jevConfidence?: number;
  incumbentVerdict: string;
  effectiveOutcome: string;
  /** Agreement on the effective outcome; null when Jev produced no verdict (coverage). */
  agreed?: boolean | null;
  covered?: boolean;
  coverageReason?: FastDecisionCoverageReason;
  latencyMs?: number;
  costMicroUsd?: number;
  createdAt?: number;
}

export interface FastDecisionObservation extends Required<Omit<FastDecisionObservationInput, 'jevVerdict' | 'jevConfidence' | 'coverageReason'>> {
  id: string;
  jevVerdict: string | null;
  jevConfidence: number | null;
  coverageReason: FastDecisionCoverageReason | null;
}

export interface FastDecisionTaskState {
  state: FastDecisionLifecycleState;
  updatedBy: string;
  reason?: string;
  updatedAt: number;
}

export interface FastDecisionStats {
  observations: number;
  compared: number;
  agreed: number;
  concordanceRate: number | null;
  coverageCount: number;
  coverageByReason: Record<string, number>;
  coverageRate: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  totalCostMicroUsd: number;
  lastObservationAt: number | null;
}

const COVERAGE_REASONS: ReadonlySet<string> = new Set([
  'timeout', 'http_error', 'invalid_response', 'not_configured', 'empty_content',
  'invalid_endpoint', 'invalid_config', 'circuit_open', 'incumbent_covered', 'router_error',
]);

function isCoverageReason(value: string): value is FastDecisionCoverageReason {
  return COVERAGE_REASONS.has(value);
}

function isObservationMode(value: string): value is FastDecisionObservationMode {
  return value === 'observing' || value === 'deciding' || value === 'replay';
}

function rowOf(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  throw new TypeError('Invalid fast-decision SQLite row');
}

function textOf(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new TypeError(`Invalid fast-decision column: ${column}`);
  return value;
}

function numberOf(row: Record<string, unknown>, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`Invalid fast-decision column: ${column}`);
  return value;
}

function nullableText(row: Record<string, unknown>, column: string): string | null {
  return row[column] === null ? null : textOf(row, column);
}

function nullableNumber(row: Record<string, unknown>, column: string): number | null {
  return row[column] === null ? null : numberOf(row, column);
}

export class FastDecisionStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'ai.fast_decision', [
      { version: 1, name: 'baseline', up: () => this.createBaselineSchema() },
    ]);
  }

  private createBaselineSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS fast_decision_observations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        jev_verdict TEXT,
        jev_confidence REAL,
        incumbent_verdict TEXT NOT NULL,
        effective_outcome TEXT NOT NULL,
        agreed INTEGER,
        covered INTEGER NOT NULL DEFAULT 0,
        coverage_reason TEXT,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        cost_micro_usd INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_fast_decision_obs_task_time ON fast_decision_observations(task_id, created_at)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS fast_decision_task_states (
        task_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        reason TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  /** Append one observation. Validates against the registry contract; never updates history. */
  record(input: FastDecisionObservationInput): string {
    const task = getFastDecisionTask(input.taskId);
    if (!task) throw new Error(`Unknown fast-decision task: ${input.taskId}`);
    if (!task.outcomes.includes(input.incumbentVerdict)) {
      throw new Error(`Invalid incumbent verdict for ${input.taskId}: ${input.incumbentVerdict}`);
    }
    if (!task.outcomes.includes(input.effectiveOutcome)) {
      throw new Error(`Invalid effective outcome for ${input.taskId}: ${input.effectiveOutcome}`);
    }
    if (input.jevVerdict !== undefined && !task.outcomes.includes(input.jevVerdict)) {
      throw new Error(`Invalid Jev verdict for ${input.taskId}: ${input.jevVerdict}`);
    }
    if (input.jevConfidence !== undefined &&
        (!Number.isFinite(input.jevConfidence) || input.jevConfidence < 0 || input.jevConfidence > 1)) {
      throw new Error(`Invalid Jev confidence for ${input.taskId}`);
    }
    if (input.coverageReason !== undefined && !COVERAGE_REASONS.has(input.coverageReason)) {
      throw new Error(`Invalid coverage reason for ${input.taskId}`);
    }
    const id = `fd_${crypto.randomUUID()}`;
    const covered = input.covered ?? (input.jevVerdict === undefined);
    this.db.prepare(`
      INSERT INTO fast_decision_observations
        (id, task_id, mode, jev_verdict, jev_confidence, incumbent_verdict, effective_outcome,
         agreed, covered, coverage_reason, latency_ms, cost_micro_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.taskId,
      input.mode,
      input.jevVerdict ?? null,
      input.jevConfidence ?? null,
      input.incumbentVerdict,
      input.effectiveOutcome,
      input.agreed === null || input.agreed === undefined ? null : input.agreed ? 1 : 0,
      covered ? 1 : 0,
      input.coverageReason ?? null,
      Math.max(0, Math.round(input.latencyMs ?? 0)),
      Math.max(0, Math.round(input.costMicroUsd ?? 0)),
      input.createdAt ?? Date.now(),
    );
    return id;
  }

  recent(taskId: string, limit = 25): FastDecisionObservation[] {
    const rows = this.db.query(
      'SELECT * FROM fast_decision_observations WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(taskId, Math.min(500, Math.max(1, Math.floor(limit))));
    return rows.map((value) => {
      const row = rowOf(value);
      const agreedRaw = nullableNumber(row, 'agreed');
      const coverageReason = nullableText(row, 'coverage_reason');
      const mode = textOf(row, 'mode');
      if (!isObservationMode(mode)) throw new TypeError(`Invalid fast-decision mode: ${mode}`);
      if (coverageReason !== null && !isCoverageReason(coverageReason)) {
        throw new TypeError(`Invalid fast-decision coverage reason: ${coverageReason}`);
      }
      return {
        id: textOf(row, 'id'),
        taskId: textOf(row, 'task_id'),
        mode,
        jevVerdict: nullableText(row, 'jev_verdict'),
        jevConfidence: nullableNumber(row, 'jev_confidence'),
        incumbentVerdict: textOf(row, 'incumbent_verdict'),
        effectiveOutcome: textOf(row, 'effective_outcome'),
        agreed: agreedRaw === null ? null : agreedRaw === 1,
        covered: numberOf(row, 'covered') === 1,
        coverageReason,
        latencyMs: numberOf(row, 'latency_ms'),
        costMicroUsd: numberOf(row, 'cost_micro_usd'),
        createdAt: numberOf(row, 'created_at'),
      };
    });
  }

  /**
   * Window stats. Without a mode filter this is the live window (observing + deciding);
   * replay rows are counted only when mode='replay' is asked for explicitly.
   */
  stats(taskId: string, sinceMs: number, untilMs: number, mode?: FastDecisionObservationMode): FastDecisionStats {
    const modeClause = mode ? 'mode = ?' : "mode IN ('observing', 'deciding')";
    const params: (string | number)[] = mode ? [taskId, mode, sinceMs, untilMs] : [taskId, sinceMs, untilMs];
    const rows = this.db.query(
      `SELECT agreed, covered, coverage_reason, latency_ms, cost_micro_usd, created_at
       FROM fast_decision_observations
       WHERE task_id = ? AND ${modeClause} AND created_at >= ? AND created_at <= ?`,
    ).all(...params);
    let compared = 0;
    let agreed = 0;
    let coverageCount = 0;
    let totalCost = 0;
    let lastObservationAt: number | null = null;
    const coverageByReason: Record<string, number> = {};
    const latencies: number[] = [];
    for (const value of rows) {
      const row = rowOf(value);
      const agreedRaw = nullableNumber(row, 'agreed');
      if (agreedRaw !== null) {
        compared += 1;
        if (agreedRaw === 1) agreed += 1;
      }
      if (numberOf(row, 'covered') === 1) {
        coverageCount += 1;
        const reason = nullableText(row, 'coverage_reason') ?? 'router_error';
        coverageByReason[reason] = (coverageByReason[reason] ?? 0) + 1;
      }
      totalCost += numberOf(row, 'cost_micro_usd');
      latencies.push(numberOf(row, 'latency_ms'));
      const createdAt = numberOf(row, 'created_at');
      if (lastObservationAt === null || createdAt > lastObservationAt) lastObservationAt = createdAt;
    }
    latencies.sort((a, b) => a - b);
    const observations = rows.length;
    return {
      observations,
      compared,
      agreed,
      concordanceRate: compared === 0 ? null : agreed / compared,
      coverageCount,
      coverageByReason,
      coverageRate: observations === 0 ? 0 : coverageCount / observations,
      avgLatencyMs: latencies.length === 0 ? null : latencies.reduce((sum, v) => sum + v, 0) / latencies.length,
      p95LatencyMs: latencies.length === 0 ? null : latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)] ?? null,
      totalCostMicroUsd: totalCost,
      lastObservationAt,
    };
  }

  getTaskState(taskId: string): FastDecisionTaskState | undefined {
    const value = this.db.query('SELECT * FROM fast_decision_task_states WHERE task_id = ?').get(taskId);
    if (value === null || value === undefined) return undefined;
    const row = rowOf(value);
    const state = textOf(row, 'state');
    if (!isLifecycleState(state)) return { state: 'observing', updatedBy: textOf(row, 'updated_by'), updatedAt: numberOf(row, 'updated_at') };
    const reason = nullableText(row, 'reason');
    return {
      state,
      updatedBy: textOf(row, 'updated_by'),
      ...(reason === null ? {} : { reason }),
      updatedAt: numberOf(row, 'updated_at'),
    };
  }

  /** Raw stored state value (may be invalid after external tampering); the resolver fails closed on it. */
  rawTaskState(taskId: string): string | undefined {
    const value = this.db.query('SELECT state FROM fast_decision_task_states WHERE task_id = ?').get(taskId);
    if (value === null || value === undefined) return undefined;
    return textOf(rowOf(value), 'state');
  }

  setTaskState(
    taskId: string,
    state: FastDecisionLifecycleState,
    input: { updatedBy: string; reason?: string; now?: number },
  ): void {
    if (!getFastDecisionTask(taskId)) throw new Error(`Unknown fast-decision task: ${taskId}`);
    if (!isLifecycleState(state)) throw new Error('Invalid fast-decision state');
    this.db.prepare(`
      INSERT INTO fast_decision_task_states (task_id, state, updated_by, reason, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET state = excluded.state, updated_by = excluded.updated_by,
        reason = excluded.reason, updated_at = excluded.updated_at
    `).run(taskId, state, input.updatedBy, input.reason ?? null, input.now ?? Date.now());
  }
}
