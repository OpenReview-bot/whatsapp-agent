/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import { isEpochMillis, isTeamCoordinatorId, type TaskScope } from './contracts';
import { TeamCoordinatorRepository } from './repository';
import { checkpointCalendarHold, type CalendarHold } from './scheduler-calendar';
import { requireCoordinatorForeignKeys } from './schema';
import { runMigrations } from '../../persistence/sqlite/migrations';

export interface TaskCheckpoint extends TaskScope {
  checkpointId: string;
  taskId: string;
  memberId: string;
  taskRevision: number;
  dueAt: number;
  expiresAt: number;
}
type State = 'pending' | 'claimed' | 'skipped' | 'handled';
type SkipReason = 'expired' | 'superseded' | 'stale_task' | 'revoked';
type DelayReason = CalendarHold | 'paused' | 'policy_unavailable';
type Gate = { decision: 'active'; calendar?: unknown } | { decision: 'paused' | 'revoked' };
/** Trusted, synchronous, read-only current policy adapter; never supplied by the language model. */
export type CheckpointEligibility = (checkpoint: Readonly<TaskCheckpoint>, now: number) => Gate | undefined;
export type CheckpointTick =
  | { state: 'claimed'; workspaceId: string; checkpointId: string; workerId: string; fence: number; claimedAt: number; expiresAt: number }
  | { state: 'deferred'; checkpointId: string; reason: DelayReason }
  | { state: 'skipped'; checkpointId: string; reason: SkipReason };

interface Row extends TaskCheckpoint {
  state: State;
  reason: string | null;
  fence: number;
  workerId: string | null;
  leaseExpiresAt: number | null;
  claimedAt: number | null;
}

const columns = `workspace_id AS workspaceId, project_id AS projectId, objective_id AS objectiveId,
  task_id AS taskId, member_id AS memberId, checkpoint_id AS checkpointId, task_revision AS taskRevision,
  due_at AS dueAt, expires_at AS expiresAt, state, reason, fence, worker_id AS workerId, lease_expires_at AS leaseExpiresAt, claimed_at AS claimedAt`;
const MINUTE = 60000;
const MAX_TICK = 50;
const WORKER = /^[A-Za-z0-9_-]{1,128}$/;

function checkpoint(input: TaskCheckpoint): TaskCheckpoint {
  const { workspaceId, projectId, objectiveId, taskId, memberId, checkpointId, taskRevision, dueAt, expiresAt } = input;
  if (![workspaceId, projectId, objectiveId, taskId, memberId, checkpointId].every(isTeamCoordinatorId)
    || !Number.isSafeInteger(taskRevision) || taskRevision < 0
    || !isEpochMillis(dueAt) || !isEpochMillis(expiresAt) || dueAt >= expiresAt) {
    throw new TypeError('Invalid checkpoint');
  }
  return { workspaceId, projectId, objectiveId, taskId, memberId, checkpointId, taskRevision, dueAt, expiresAt };
}

function nextMinute(at: number): number {
  return at - (at % MINUTE) + MINUTE;
}

/** Local durable eligibility/claim foundation. Claims and handled checkpoints are not sends. */
export class CheckpointScheduler {
  private readonly tasks: TeamCoordinatorRepository;

  constructor(private readonly db: Database, private readonly workspaceId: string) {
    if (!isTeamCoordinatorId(workspaceId)) throw new TypeError('Invalid scheduler workspace');
    requireCoordinatorForeignKeys(db);
    this.tasks = new TeamCoordinatorRepository(db);
    // #248: the shared runner records the version; the baseline is the table as it always was.
    runMigrations(db, 'team_coordinator.scheduler', [{ version: 1, name: 'baseline', up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tc_checkpoints (
          workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, objective_id TEXT NOT NULL,
          task_id TEXT NOT NULL, member_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, task_revision INTEGER NOT NULL,
          due_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK (expires_at > due_at),
          next_check_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','claimed','skipped','handled')),
          reason TEXT, fence INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0), worker_id TEXT, lease_expires_at INTEGER, claimed_at INTEGER,
          PRIMARY KEY (workspace_id, checkpoint_id),
          UNIQUE (workspace_id, task_id, due_at),
          CHECK ((state = 'claimed' AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL)
            OR (state <> 'claimed' AND worker_id IS NULL AND lease_expires_at IS NULL AND claimed_at IS NULL)),
          FOREIGN KEY (workspace_id, project_id, objective_id, task_id)
            REFERENCES tc_tasks(workspace_id, project_id, objective_id, task_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS tc_checkpoints_due ON tc_checkpoints(workspace_id, next_check_at, due_at)
          WHERE state IN ('pending','claimed');
      `);
    } }]);
  }

  schedule(input: TaskCheckpoint): 'scheduled' | 'duplicate' {
    const item = checkpoint(input);
    if (item.workspaceId !== this.workspaceId) throw new Error('Invalid checkpoint scope');
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.load(item.checkpointId);
      if (existing) {
        if (JSON.stringify(item) !== JSON.stringify(checkpoint(existing))) throw new Error('Checkpoint conflict');
        return 'duplicate';
      }
      if (!this.openTask(item)) throw new Error('Checkpoint requires a current assigned task');
      const sameSlot = this.db.query('SELECT 1 FROM tc_checkpoints WHERE workspace_id = ? AND task_id = ? AND due_at = ?')
        .get(this.workspaceId, item.taskId, item.dueAt);
      if (sameSlot !== null) throw new Error('Checkpoint conflict');
      this.db.query(`
        INSERT INTO tc_checkpoints
          (workspace_id, project_id, objective_id, task_id, member_id, checkpoint_id, task_revision,
           due_at, expires_at, next_check_at, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(item.workspaceId, item.projectId, item.objectiveId, item.taskId, item.memberId, item.checkpointId,
        item.taskRevision, item.dueAt, item.expiresAt, item.dueAt);
      return 'scheduled';
    });
  }

  status(checkpointId: string): Row | null {
    return this.load(checkpointId);
  }

  tick(now: number, workerId: string, limit: number, eligibility: CheckpointEligibility): CheckpointTick[] {
    if (!isEpochMillis(now) || typeof workerId !== 'string' || !WORKER.test(workerId) || !Number.isInteger(limit) || limit < 1 || limit > MAX_TICK) {
      throw new TypeError('Invalid checkpoint tick');
    }
    return sqliteTransaction(this.db, 'immediate', () => this.db.query<Row, [string, number, number]>(`
      SELECT ${columns} FROM tc_checkpoints
      WHERE workspace_id = ? AND state IN ('pending','claimed') AND next_check_at <= ?
      ORDER BY next_check_at, due_at, checkpoint_id LIMIT ?
    `).all(this.workspaceId, now, limit).map(row => {
      const blocked = this.recheck(row, now, eligibility);
      if (blocked) return blocked;
      const fence = row.fence + 1;
      const expiresAt = Math.min(now + MINUTE, row.expiresAt);
      if (!Number.isSafeInteger(fence)) throw new Error('Checkpoint fence exhausted');
      this.db.query(`
        UPDATE tc_checkpoints SET state = 'claimed', reason = NULL, fence = ?, worker_id = ?,
          claimed_at = ?, lease_expires_at = ?, next_check_at = ? WHERE workspace_id = ? AND checkpoint_id = ?
      `).run(fence, workerId, now, expiresAt, expiresAt, this.workspaceId, row.checkpointId);
      return { state: 'claimed', workspaceId: this.workspaceId, checkpointId: row.checkpointId, workerId, fence, claimedAt: now, expiresAt } as const;
    }));
  }

  finish(claim: CheckpointTick, now: number, eligibility: CheckpointEligibility): 'handled' | 'stale' | 'blocked' {
    if (!isEpochMillis(now) || claim.state !== 'claimed' || claim.workspaceId !== this.workspaceId) return 'stale';
    return sqliteTransaction(this.db, 'immediate', () => {
      const row = this.load(claim.checkpointId);
      if (!row || row.state !== 'claimed' || row.fence !== claim.fence || row.workerId !== claim.workerId
        || row.claimedAt !== claim.claimedAt || now < row.claimedAt
        || row.leaseExpiresAt !== claim.expiresAt || row.leaseExpiresAt <= now) return 'stale';
      if (this.recheck(row, now, eligibility)) return 'blocked';
      this.release(row, 'handled', null, now);
      return 'handled';
    });
  }

  private recheck(row: Row, now: number, lookup: CheckpointEligibility): CheckpointTick | null {
    const { checkpointId } = row;
    const result = this.hold(row, now, lookup);
    if (!result) return null;
    if (result.state === 'skipped') this.release(row, 'skipped', result.reason, now);
    else this.release(row, 'pending', result.reason, Math.min(row.expiresAt, nextMinute(now)));
    return { checkpointId, ...result };
  }

  private hold(row: Row, now: number, lookup: CheckpointEligibility):
    { state: 'skipped'; reason: SkipReason } | { state: 'deferred'; reason: DelayReason } | null {
    if (now >= row.expiresAt) return { state: 'skipped', reason: 'expired' };
    if (!this.openTask(row)) return { state: 'skipped', reason: 'stale_task' };
    const newer = this.db.query(`
      SELECT 1 FROM tc_checkpoints WHERE workspace_id = ? AND task_id = ? AND due_at > ? AND due_at <= ? LIMIT 1
    `).get(this.workspaceId, row.taskId, row.dueAt, now);
    if (newer !== null) return { state: 'skipped', reason: 'superseded' };
    let gate: Gate | undefined;
    try { gate = lookup(Object.freeze(checkpoint(row)), now); }
    catch { return { state: 'deferred', reason: 'policy_unavailable' }; }
    if (gate?.decision === 'revoked') return { state: 'skipped', reason: 'revoked' };
    if (gate?.decision === 'paused') return { state: 'deferred', reason: 'paused' };
    if (gate?.decision !== 'active') return { state: 'deferred', reason: 'policy_unavailable' };
    const reason = checkpointCalendarHold(gate.calendar, now);
    return reason === null ? null : { state: 'deferred', reason };
  }

  private release(row: Row, state: 'pending' | 'skipped' | 'handled', reason: DelayReason | SkipReason | null, next: number): void {
    this.db.query(`
      UPDATE tc_checkpoints SET state = ?, reason = ?, next_check_at = ?, worker_id = NULL, lease_expires_at = NULL, claimed_at = NULL
      WHERE workspace_id = ? AND checkpoint_id = ?
    `).run(state, reason, next, this.workspaceId, row.checkpointId);
  }

  private openTask(item: TaskCheckpoint): boolean {
    const task = this.tasks.getTask(item, item.taskId);
    return task !== null && task.assigneeId === item.memberId && task.revision === item.taskRevision
      && (task.state === 'assigned' || task.state === 'in_progress');
  }

  private load(checkpointId: string): Row | null {
    if (!isTeamCoordinatorId(checkpointId)) return null;
    return this.db.query<Row, [string, string]>(`
      SELECT ${columns} FROM tc_checkpoints WHERE workspace_id = ? AND checkpoint_id = ?
    `).get(this.workspaceId, checkpointId);
  }
}
