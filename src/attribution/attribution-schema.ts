import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';

/**
 * Schema and migrations of the attribution database (split out of store.ts for #270).
 * The attribution store runs migrateAttributionSchema once when it opens.
 */
export function migrateAttributionSchema(database: Database): void {
  migrateOwnedDatabase(database, 'attribution', [
    { version: 1, name: 'attribution-touches', up: (db) => {
      db.run('CREATE TABLE IF NOT EXISTS attribution_secret (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), secret TEXT NOT NULL)');
      db.query('INSERT OR IGNORE INTO attribution_secret (singleton, secret) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
      db.run(`
        CREATE TABLE IF NOT EXISTS attribution_touches (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          click_id TEXT,
          source_url TEXT,
          source_id TEXT,
          source_type TEXT,
          utm_source TEXT,
          utm_medium TEXT,
          utm_campaign TEXT,
          captured_at INTEGER NOT NULL,
          first_touch INTEGER NOT NULL DEFAULT 0,
          proof_hash TEXT NOT NULL
        )`);
      db.run('CREATE UNIQUE INDEX IF NOT EXISTS attribution_one_first_touch ON attribution_touches (brand_id, chat_id) WHERE first_touch = 1');
      db.run('CREATE INDEX IF NOT EXISTS attribution_by_chat ON attribution_touches (brand_id, chat_id, captured_at)');
    } },
    { version: 2, name: 'bounded-touch-retention', up: (db) => {
      db.run('CREATE INDEX IF NOT EXISTS attribution_by_expiry ON attribution_touches (captured_at, id)');
      db.run('CREATE INDEX IF NOT EXISTS attribution_by_click ON attribution_touches (brand_id, chat_id, platform, click_id)');
    } },
    { version: 3, name: 'conversion-outbox', up: (db) => {
      // #463: a conversion is written down before it is sent, so a restart cannot lose it
      // and a repeat sync cannot send it twice.
      db.run(`
        CREATE TABLE IF NOT EXISTS attribution_conversions (
          idempotency_key TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          event_name TEXT NOT NULL,
          click_id TEXT NOT NULL,
          value_cents INTEGER,
          currency TEXT,
          state TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          sent_at INTEGER
        )`);
      db.run('CREATE INDEX IF NOT EXISTS attribution_conversions_due ON attribution_conversions (state, next_attempt_at)');
      db.run('CREATE INDEX IF NOT EXISTS attribution_conversions_by_brand ON attribution_conversions (brand_id, state, created_at)');
    } },
    { version: 4, name: 'conversion-suppression-audit', up: (db) => {
      // #463: the ledger records when the click was captured and, when a conversion is held
      // back, why and when - so "not sent" is an auditable outcome, not a silent absence.
      // Rows written before this version keep a NULL click time; the flush gate falls back
      // to the origin's capture time for them.
      db.run('ALTER TABLE attribution_conversions ADD COLUMN click_captured_at INTEGER');
      db.run('ALTER TABLE attribution_conversions ADD COLUMN suppression_reason TEXT');
      db.run('ALTER TABLE attribution_conversions ADD COLUMN suppressed_at INTEGER');
      db.run('CREATE INDEX IF NOT EXISTS attribution_conversions_by_chat ON attribution_conversions (brand_id, chat_id, state)');
    } },
    { version: 5, name: 'funnel-pending-clicks', up: (db) => {
      // #463 slice b: a funnel click exists before any chat does. The pending row
      // holds it under a hashed one-time ref token until the first inbound message
      // carries the token back and the click binds to that chat.
      db.run('ALTER TABLE attribution_touches ADD COLUMN utm_term TEXT');
      db.run('ALTER TABLE attribution_touches ADD COLUMN utm_content TEXT');
      db.run(`
        CREATE TABLE IF NOT EXISTS attribution_pending_clicks (
          token_hash TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          platform TEXT NOT NULL,
          click_id TEXT,
          utm_source TEXT,
          utm_medium TEXT,
          utm_campaign TEXT,
          utm_term TEXT,
          utm_content TEXT,
          surface TEXT NOT NULL,
          captured_at INTEGER NOT NULL,
          bound_chat_id TEXT,
          bound_at INTEGER
        )`);
      db.run('CREATE INDEX IF NOT EXISTS attribution_pending_by_brand ON attribution_pending_clicks (brand_id, captured_at)');
    } },
    { version: 6, name: 'senders-settings-lead-ads', up: (db) => {
      // #463 remainders: click-id kinds (Google uploads and the Lead Ads
      // guard turn on them), the owner's rules settings, and the Lead Ads
      // dedupe ledger. Rows written before this version keep a NULL kind;
      // readers treat absence as the platform's legacy kind.
      db.run('ALTER TABLE attribution_touches ADD COLUMN click_id_kind TEXT');
      db.run('ALTER TABLE attribution_pending_clicks ADD COLUMN click_id_kind TEXT');
      db.run('ALTER TABLE attribution_conversions ADD COLUMN click_id_kind TEXT');
      db.run(`
        CREATE TABLE IF NOT EXISTS attribution_settings (
          brand_id TEXT PRIMARY KEY,
          settings_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      db.run(`
        CREATE TABLE IF NOT EXISTS attribution_lead_ads (
          leadgen_id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          chat_id TEXT,
          ad_id TEXT,
          form_id TEXT,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      db.run('CREATE INDEX IF NOT EXISTS attribution_lead_ads_by_brand ON attribution_lead_ads (brand_id, created_at)');
    } }
  ]);
}


