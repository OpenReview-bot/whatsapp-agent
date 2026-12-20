/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import { requireCoordinatorForeignKeys } from './schema';

export function migrateActivationSchema(db: Database): void {
  requireCoordinatorForeignKeys(db);
  sqliteTransaction(db, 'immediate', () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tc_activation_schema (version INTEGER PRIMARY KEY CHECK (version = 1)) STRICT;
    `);
    const applied = db.query<{ version: number }, []>('SELECT version FROM tc_activation_schema').get();
    if (applied?.version === 1) return;
    if (applied !== null) throw new Error('Unsupported coordinator activation schema');
    db.exec(`
      CREATE TABLE tc_objective_drafts (
        workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, objective_id TEXT NOT NULL, draft_id TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1), preview_hash TEXT NOT NULL CHECK (length(preview_hash) = 64),
        task_keys TEXT NOT NULL CHECK (length(CAST(task_keys AS BLOB)) <= 512),
        has_dependencies INTEGER NOT NULL CHECK (has_dependencies IN (0, 1)),
        activation_key TEXT,
        activation_digest TEXT CHECK (activation_digest IS NULL OR length(activation_digest) = 64),
        receipt TEXT CHECK (receipt IS NULL OR length(CAST(receipt AS BLOB)) <= 196608),
        CHECK ((activation_key IS NULL AND activation_digest IS NULL AND receipt IS NULL)
          OR (activation_key IS NOT NULL AND activation_digest IS NOT NULL AND receipt IS NOT NULL)),
        PRIMARY KEY (workspace_id, draft_id),
        UNIQUE (workspace_id, project_id, objective_id),
        UNIQUE (workspace_id, activation_key),
        FOREIGN KEY (workspace_id, project_id, objective_id)
          REFERENCES tc_objectives(workspace_id, project_id, objective_id)
      ) STRICT;
      INSERT INTO tc_activation_schema (version) VALUES (1);
    `);
  });
}
