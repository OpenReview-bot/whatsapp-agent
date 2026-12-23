import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';

/**
 * Schema and migrations of the send ledger (split out of send-ledger.ts for #270). SendLedger runs
 * migrateSendLedgerSchema once when it opens.
 */
export function migrateSendLedgerSchema(db: Database): void {
  runMigrations(db, 'memory.send_ledger', [
    { version: 1, name: 'baseline', up: () => createBaselineSchema(db) },
    { version: 2, name: 'interactive-consumption', up: () =>
      addColumnIfMissing(db, 'send_intents', 'interactive_consumed_at', 'interactive_consumed_at INTEGER') },
    // #210: receipts that arrive before the acceptance that names their native id wait here.
    { version: 3, name: 'receipt-buffer', up: () => db.run(`
      CREATE TABLE IF NOT EXISTS send_receipt_buffer (
        chat_id TEXT NOT NULL,
        native_message_id TEXT NOT NULL,
        status TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, native_message_id, status)
      )
    `) }
  ]);
}

/** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
function createBaselineSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS send_intents (
      id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_revision INTEGER NOT NULL,
      parent_intent_id TEXT,
      action_kind TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      policy_revision INTEGER NOT NULL,
      state TEXT NOT NULL,
      native_message_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER,
      UNIQUE(source_kind, source_id, source_revision, action_kind)
    )
  `);
  addColumnIfMissing(db, 'send_intents', 'parent_intent_id', 'parent_intent_id TEXT');
  addColumnIfMissing(db, 'send_intents', 'batch_id', 'batch_id TEXT');
  addColumnIfMissing(db, 'send_intents', 'batch_ordinal', 'batch_ordinal INTEGER');
  db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_due ON send_intents(state, next_attempt_at)');
  db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_batch ON send_intents(batch_id, batch_ordinal)');
  db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_native ON send_intents(chat_id, native_message_id)');
  db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_send_intents_retry_parent ON send_intents(parent_intent_id) WHERE parent_intent_id IS NOT NULL');
  db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_lease ON send_intents(state, lease_expires_at)');
  db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_uncertain ON send_intents(state, updated_at)');
  db.run(`
    CREATE TABLE IF NOT EXISTS send_attempts (
      id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL REFERENCES send_intents(id),
      lease_owner TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      network_started_at INTEGER,
      finished_at INTEGER,
      outcome TEXT NOT NULL,
      failure_code TEXT,
      trace_id TEXT NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_send_attempts_intent ON send_attempts(intent_id, started_at)');
  db.run(`
    CREATE TABLE IF NOT EXISTS send_intent_events (
      id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL REFERENCES send_intents(id),
      from_state TEXT,
      to_state TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_send_events_intent ON send_intent_events(intent_id, created_at)');
}
