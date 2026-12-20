/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../../../persistence/sqlite/migrations';

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS tc_learning_runs (
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    watermark INTEGER NOT NULL,
    candidates_json TEXT NOT NULL,
    PRIMARY KEY (workspace_id, project_id, watermark)
  ) STRICT;
`;

export interface ReflectionEventInput {
  eventId: string;
  summary: string;
  kind: 'feedback' | 'correction' | 'episode';
}

export class ExecutiveReflectionRunner {
  private readonly db: Database;
  private readonly maxCandidatesPerRun: number;

  constructor(db: Database, options?: { maxCandidatesPerRun?: number }) {
    this.db = db;
    this.maxCandidatesPerRun = Math.min(options?.maxCandidatesPerRun ?? 10, 10);
    runMigrations(db, 'team_coordinator.learning_runs', [{ version: 1, name: 'baseline', up: () => { this.db.run(TABLE_SQL); } }]);
  }

  runBatch(input: {
    workspaceId: string;
    projectId: string;
    watermark: number;
    events: readonly ReflectionEventInput[];
  }): {
    candidates: { eventId: string; summary: string }[];
    replayed: boolean;
    salesMemoryTouched: false;
  } {
    const existing = this.db
      .query<{ watermark: number }, [string, string, number]>(
        `SELECT watermark FROM tc_learning_runs WHERE workspace_id = ? AND project_id = ? AND watermark = ?`,
      )
      .get(input.workspaceId, input.projectId, input.watermark);

    if (existing) {
      return { candidates: [], replayed: true, salesMemoryTouched: false };
    }

    const candidates = input.events.slice(0, this.maxCandidatesPerRun).map(ev => ({
      eventId: ev.eventId,
      summary: ev.summary,
    }));

    this.db
      .prepare(
        `INSERT INTO tc_learning_runs (workspace_id, project_id, watermark, candidates_json)
         VALUES (?, ?, ?, ?)`,
      )
      .run(input.workspaceId, input.projectId, input.watermark, JSON.stringify(candidates));

    return { candidates, replayed: false, salesMemoryTouched: false };
  }
}
