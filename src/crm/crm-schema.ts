import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';

/**
 * Schema and migrations of the CRM tables (split out of crm-store.ts for #270). CrmStore runs
 * migrateCrmSchema once when it opens.
 */
export function migrateCrmSchema(db: Database): void {
  runMigrations(db, 'crm', [
    { version: 1, name: 'baseline', up: () => initSchema(db) },
    { version: 2, name: 'webhook-delivery-ledger', up: (database) => migrateWebhookLedger(database) },
    { version: 3, name: 'contact_merge_audit', up: (migrationDb) => {
      migrationDb.run(`
        CREATE TABLE IF NOT EXISTS crm_contact_merges (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          survivor_chat_id TEXT NOT NULL,
          source_chat_id TEXT NOT NULL,
          canonical_digits TEXT NOT NULL,
          actor TEXT NOT NULL,
          idempotency_key TEXT,
          field_decisions_json TEXT NOT NULL,
          counts_json TEXT NOT NULL,
          source_snapshot_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_contact_merges_key
          ON crm_contact_merges(brand_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_crm_contact_merges_pair
          ON crm_contact_merges(brand_id, source_chat_id, survivor_chat_id, created_at DESC);
      `);
    } },
    { version: 4, name: 'label-links', up: (migrationDb) => {
      migrationDb.run(`
        CREATE TABLE IF NOT EXISTS crm_label_links (
          brand_id TEXT NOT NULL,
          label_id TEXT NOT NULL,
          tag_id TEXT NOT NULL,
          label_name TEXT NOT NULL,
          tag_name TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(brand_id, label_id)
        );
        CREATE INDEX IF NOT EXISTS idx_crm_label_links_tag
          ON crm_label_links(brand_id, tag_id);
      `);
    } },
    { version: 5, name: 'custom-fields', up: (migrationDb) => {
      // #924: owner-defined contact fields. Definitions are archived,
      // never deleted, so values and their before/after events survive.
      migrationDb.run(`
        CREATE TABLE IF NOT EXISTS crm_custom_fields (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          key TEXT NOT NULL,
          label TEXT NOT NULL,
          type TEXT NOT NULL,
          help_text TEXT,
          required INTEGER NOT NULL DEFAULT 0,
          options_json TEXT NOT NULL DEFAULT '[]',
          position INTEGER NOT NULL DEFAULT 0,
          archived_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(brand_id, key)
        );
        CREATE INDEX IF NOT EXISTS idx_crm_custom_fields_brand
          ON crm_custom_fields(brand_id, archived_at, position, created_at);
        CREATE TABLE IF NOT EXISTS crm_custom_field_values (
          brand_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          field_id TEXT NOT NULL,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(brand_id, chat_id, field_id)
        );
        CREATE INDEX IF NOT EXISTS idx_crm_custom_field_values_field
          ON crm_custom_field_values(brand_id, field_id);
        CREATE TABLE IF NOT EXISTS crm_custom_field_events (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          field_id TEXT NOT NULL,
          field_key TEXT NOT NULL,
          before_json TEXT NOT NULL,
          after_json TEXT NOT NULL,
          actor TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_crm_custom_field_events_chat
          ON crm_custom_field_events(brand_id, chat_id, created_at);
      `);
    } },
  ]);
}

/**
 * #453: `crm_webhook_deliveries` becomes the durable delivery ledger.
 * Legacy rows were single-shot attempts with no stored payload, so a
 * legacy success is `delivered` and a legacy failure is `dead` (it
 * cannot be redriven — the payload was never kept).
 */
function migrateWebhookLedger(db: Database): void {
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'payload_json', 'payload_json TEXT');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'chat_id', 'chat_id TEXT');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'attempt_count', 'attempt_count INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'next_attempt_at', 'next_attempt_at INTEGER');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'state', "state TEXT NOT NULL DEFAULT 'dead'");
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'last_error', 'last_error TEXT');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'claim_token', 'claim_token TEXT');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'claim_until', 'claim_until INTEGER');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'enqueued_at', 'enqueued_at INTEGER');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'delivered_at', 'delivered_at INTEGER');
  addColumnIfMissing(db, 'crm_webhook_deliveries', 'updated_at', 'updated_at INTEGER');
  db.run(
    `UPDATE crm_webhook_deliveries
     SET state = CASE WHEN ok = 1 THEN 'delivered' ELSE 'dead' END,
         attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
         last_error = COALESCE(last_error, error),
         enqueued_at = COALESCE(enqueued_at, created_at),
         delivered_at = CASE WHEN ok = 1 THEN COALESCE(delivered_at, created_at) ELSE delivered_at END,
         updated_at = COALESCE(updated_at, created_at)`,
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_crm_webhook_deliveries_due
     ON crm_webhook_deliveries(brand_id, state, next_attempt_at)`,
  );
  addColumnIfMissing(db, 'crm_webhook_endpoints', 'paused_at', 'paused_at INTEGER');
  addColumnIfMissing(db, 'crm_webhook_endpoints', 'paused_reason', 'paused_reason TEXT');
  addColumnIfMissing(db, 'crm_webhook_endpoints', 'last_success_at', 'last_success_at INTEGER');
  db.run(`
    CREATE TABLE IF NOT EXISTS crm_webhook_alerts (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      acknowledged_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_crm_webhook_alerts_ep
      ON crm_webhook_alerts(brand_id, endpoint_id, kind, resolved_at);
  `);
  addColumnIfMissing(db, 'crm_webhook_alerts', 'acknowledged_at', 'acknowledged_at INTEGER');
}

function initSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS crm_quick_replies (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      title TEXT NOT NULL,
      shortcut TEXT,
      content_text TEXT NOT NULL,
      category TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_quick_replies_brand ON crm_quick_replies(brand_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS crm_tags (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#10b981',
      created_at INTEGER NOT NULL,
      UNIQUE(brand_id, name)
    );

    CREATE TABLE IF NOT EXISTS crm_contact_tags (
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(brand_id, chat_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_contact_tags_tag ON crm_contact_tags(brand_id, tag_id);

    CREATE TABLE IF NOT EXISTS crm_automations (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 100,
      trigger_json TEXT NOT NULL,
      actions_json TEXT NOT NULL,
      run_count INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_automations_brand ON crm_automations(brand_id, priority ASC);

    CREATE TABLE IF NOT EXISTS crm_api_keys (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_api_keys_brand ON crm_api_keys(brand_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_api_keys_brand_prefix ON crm_api_keys(brand_id, key_prefix);

    CREATE TABLE IF NOT EXISTS crm_webhook_endpoints (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      failure_count INTEGER NOT NULL DEFAULT 0,
      last_triggered_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crm_webhook_deliveries (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      event TEXT NOT NULL,
      status_code INTEGER,
      ok INTEGER NOT NULL,
      error TEXT,
      duration_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_webhook_deliveries_ep ON crm_webhook_deliveries(brand_id, endpoint_id, created_at DESC);
  `);
}
