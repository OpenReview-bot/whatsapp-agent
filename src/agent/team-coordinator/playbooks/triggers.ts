/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../../../persistence/sqlite/migrations';

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS tc_trigger_receipts (
    binding_id TEXT NOT NULL,
    occurrence_key TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    PRIMARY KEY (binding_id, occurrence_key)
  ) STRICT;
`;

export type TriggerReceiptDecision = 'accepted' | 'duplicate_ignored' | 'quarantined_payload_mismatch';

export class TriggerBindingStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    runMigrations(db, 'team_coordinator.triggers', [{ version: 1, name: 'baseline', up: () => { this.db.run(TABLE_SQL); } }]);
  }

  recordReceipt(input: {
    bindingId: string;
    occurrenceKey: string;
    payloadDigest: string;
  }): { decision: TriggerReceiptDecision } {
    const tx = this.db.transaction((): { decision: TriggerReceiptDecision } => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO tc_trigger_receipts (binding_id, occurrence_key, payload_digest)
           VALUES (?, ?, ?)`,
        )
        .run(input.bindingId, input.occurrenceKey, input.payloadDigest);

      if (inserted.changes > 0) {
        return { decision: 'accepted' };
      }

      const existing = this.db
        .query<{ payload_digest: string }, [string, string]>(
          `SELECT payload_digest FROM tc_trigger_receipts WHERE binding_id = ? AND occurrence_key = ?`,
        )
        .get(input.bindingId, input.occurrenceKey);

      if (existing && existing.payload_digest === input.payloadDigest) {
        return { decision: 'duplicate_ignored' };
      }
      return { decision: 'quarantined_payload_mismatch' };
    });
    return tx();
  }
}
