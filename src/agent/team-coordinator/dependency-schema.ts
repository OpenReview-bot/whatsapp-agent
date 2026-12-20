/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import { requireCoordinatorForeignKeys } from './schema';

const schema = `
  CREATE TABLE tc_dependencies (
    workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, objective_id TEXT NOT NULL,
    dependency_id TEXT NOT NULL, upstream_task_id TEXT NOT NULL, downstream_task_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('requested', 'available', 'received', 'verified')),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    artifact_evidence_id TEXT, receipt_evidence_id TEXT,
    record_json TEXT NOT NULL CHECK (length(CAST(record_json AS BLOB)) <= 4096),
    CHECK (upstream_task_id <> downstream_task_id),
    CHECK ((state = 'requested' AND artifact_evidence_id IS NULL AND receipt_evidence_id IS NULL)
      OR (state = 'available' AND artifact_evidence_id IS NOT NULL AND receipt_evidence_id IS NULL)
      OR (state IN ('received', 'verified') AND artifact_evidence_id IS NOT NULL AND receipt_evidence_id IS NOT NULL)),
    PRIMARY KEY (workspace_id, project_id, objective_id, dependency_id),
    UNIQUE (workspace_id, project_id, objective_id, upstream_task_id, downstream_task_id),
    FOREIGN KEY (workspace_id, project_id, objective_id, upstream_task_id)
      REFERENCES tc_tasks(workspace_id, project_id, objective_id, task_id),
    FOREIGN KEY (workspace_id, project_id, objective_id, downstream_task_id)
      REFERENCES tc_tasks(workspace_id, project_id, objective_id, task_id),
    FOREIGN KEY (workspace_id, project_id, objective_id, upstream_task_id, artifact_evidence_id)
      REFERENCES tc_evidence(workspace_id, project_id, objective_id, task_id, evidence_id),
    FOREIGN KEY (workspace_id, project_id, objective_id, downstream_task_id, receipt_evidence_id)
      REFERENCES tc_evidence(workspace_id, project_id, objective_id, task_id, evidence_id)
  ) STRICT;
  CREATE INDEX tc_dependency_downstream
    ON tc_dependencies(workspace_id, project_id, objective_id, downstream_task_id, state);
  CREATE TABLE tc_dependency_events (
    workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, objective_id TEXT NOT NULL, dependency_id TEXT NOT NULL,
    mutation_id TEXT NOT NULL, actor_id TEXT NOT NULL, kind TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    input_digest TEXT NOT NULL CHECK (length(input_digest) = 64),
    receipt_json TEXT NOT NULL CHECK (length(CAST(receipt_json AS BLOB)) <= 4096),
    PRIMARY KEY (workspace_id, mutation_id),
    UNIQUE (workspace_id, project_id, objective_id, dependency_id, revision),
    FOREIGN KEY (workspace_id, project_id, objective_id, dependency_id)
      REFERENCES tc_dependencies(workspace_id, project_id, objective_id, dependency_id)
  ) STRICT;
  CREATE TRIGGER tc_gate_downstream_completion
  BEFORE UPDATE OF state, task_json ON tc_tasks
  WHEN ((NEW.state = 'completed' AND OLD.state <> 'completed')
    OR (json_extract(OLD.task_json, '$.health') = 'blocked' AND json_extract(NEW.task_json, '$.health') <> 'blocked'))
    AND EXISTS (
      SELECT 1 FROM tc_dependencies
      WHERE workspace_id = OLD.workspace_id AND project_id = OLD.project_id AND objective_id = OLD.objective_id
        AND downstream_task_id = OLD.task_id AND state <> 'verified'
    )
  BEGIN
    SELECT RAISE(ABORT, 'Unverified dependency blocks downstream task');
  END;
`;

export function migrateDependencySchema(db: Database): void {
  requireCoordinatorForeignKeys(db);
  sqliteTransaction(db, 'immediate', () => {
    db.exec('CREATE TABLE IF NOT EXISTS tc_dependency_schema (version INTEGER PRIMARY KEY CHECK (version = 1)) STRICT');
    const migration = db.query<{ version: number }, []>('SELECT version FROM tc_dependency_schema').get();
    if (migration?.version === 1) return;
    if (migration !== null) throw new Error('Unsupported coordinator dependency schema');
    db.exec(schema);
    db.query('INSERT INTO tc_dependency_schema (version) VALUES (1)').run();
  });
}
