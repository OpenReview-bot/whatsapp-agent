/**
 * Salla control-plane schema (docs/salla/01-salla-architecture-and-master-spec.md §4).
 *
 * One WAL SQLite file (the `sallaControl` data file), shared by the SaaS host and kept apart from every
 * tenant's chat database. It maps each Salla merchant to its Fable account and brand, holds the
 * merchant's OAuth tokens sealed by the token vault, and keeps the idempotent webhook receipt
 * ledger. Schema versions are tracked in `schema_migrations` under the store name `salla.control`.
 * Merchant ids are checked in the repository before any query (`src/salla/tenant-id.ts`).
 */
import type { Database } from 'bun:sqlite';
import { runMigrations, type SqliteMigration } from '../../persistence/sqlite/migrations';

export const SALLA_CONTROL_STORE = 'salla.control';

export const PLAN_TIERS = ['trial', 'starter', 'growth', 'enterprise'] as const;
export type SallaPlanTier = typeof PLAN_TIERS[number];

export const SUBSCRIPTION_STATUSES = ['active', 'past_due', 'cancelled', 'expired', 'uninstalled', 'reauth_required'] as const;
export type SallaSubscriptionStatus = typeof SUBSCRIPTION_STATUSES[number];

export const CATALOG_SYNC_STATES = ['pending', 'syncing', 'ready', 'error'] as const;
export type SallaCatalogSyncState = typeof CATALOG_SYNC_STATES[number];

export const RECEIPT_STATUSES = ['queued', 'processing', 'completed', 'dead'] as const;
export type SallaReceiptStatus = typeof RECEIPT_STATUSES[number];

export const CART_STATUSES = ['scheduled', 'sent', 'converted', 'cancelled', 'suppressed', 'failed'] as const;
export type SallaCartStatus = typeof CART_STATUSES[number];

export const COD_STATES = ['pending_send', 'awaiting_reply', 'confirmed', 'cancelled_by_customer', 'expired'] as const;
export type SallaCodState = typeof COD_STATES[number];

export const REPLY_MODES = ['copilot', 'autopilot'] as const;
export type SallaReplyMode = typeof REPLY_MODES[number];

export const DIALECTS = ['saudi', 'fusha', 'gulf'] as const;
export type SallaDialect = typeof DIALECTS[number];

/** The value a revoked token column holds; it never opens as a token. */
export const REVOKED_TOKEN = 'REVOKED';

const inList = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');

export const SALLA_CONTROL_MIGRATIONS: readonly SqliteMigration[] = [{
  version: 1,
  name: 'baseline',
  up: (db) => {
    db.run(`CREATE TABLE IF NOT EXISTS salla_tenants (
      merchant_id TEXT PRIMARY KEY,
      fable_account_id TEXT NOT NULL UNIQUE,
      fable_brand_id TEXT NOT NULL UNIQUE,
      store_name TEXT NOT NULL,
      store_domain TEXT,
      currency TEXT NOT NULL DEFAULT 'SAR',
      plan_tier TEXT NOT NULL DEFAULT 'trial' CHECK (plan_tier IN (${inList(PLAN_TIERS)})),
      subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN (${inList(SUBSCRIPTION_STATUSES)})),
      access_token_enc TEXT NOT NULL,
      refresh_token_enc TEXT NOT NULL,
      token_expires_at_ms INTEGER NOT NULL,
      auth_generation INTEGER NOT NULL DEFAULT 1,
      scopes TEXT NOT NULL,
      catalog_sync_state TEXT NOT NULL DEFAULT 'pending' CHECK (catalog_sync_state IN (${inList(CATALOG_SYNC_STATES)})),
      last_catalog_sync_ms INTEGER,
      whatsapp_ready INTEGER NOT NULL DEFAULT 0 CHECK (whatsapp_ready IN (0, 1)),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS salla_webhook_receipts (
      delivery_key TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      event_name TEXT NOT NULL,
      raw_payload TEXT NOT NULL,
      customer_phone TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (${inList(RECEIPT_STATUSES)})),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      last_error TEXT,
      next_attempt_at_ms INTEGER NOT NULL,
      lease_until_ms INTEGER,
      received_at_ms INTEGER NOT NULL,
      processed_at_ms INTEGER
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_receipts_due ON salla_webhook_receipts(status, next_attempt_at_ms, received_at_ms)');
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_receipts_merchant ON salla_webhook_receipts(merchant_id, received_at_ms)');
    // A privacy erasure finds a customer's receipts by phone; payloads hold their order details.
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_receipts_phone ON salla_webhook_receipts(customer_phone) WHERE customer_phone IS NOT NULL');
  },
}, {
  version: 2,
  name: 'refresh-leases',
  up: (db) => {
    // Salla revokes every token of a store when one refresh token is used twice, even in parallel,
    // so only one process may refresh a merchant at a time (docs/salla/README.md errata).
    db.run(`CREATE TABLE IF NOT EXISTS salla_refresh_leases (
      merchant_id TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )`);
  },
}, {
  version: 3,
  name: 'carts-cod-outbox',
  up: (db) => {
    db.run(`CREATE TABLE IF NOT EXISTS salla_abandoned_carts (
      id TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      cart_id TEXT NOT NULL,
      customer_phone_e164 TEXT NOT NULL,
      customer_name TEXT,
      checkout_url TEXT NOT NULL,
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      currency TEXT NOT NULL DEFAULT 'SAR',
      items_summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN (${inList(CART_STATUSES)})),
      status_reason TEXT,
      send_after_ms INTEGER NOT NULL,
      fable_send_intent_id TEXT,
      recovered_order_id TEXT,
      sent_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_carts_due ON salla_abandoned_carts(status, send_after_ms)');
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_carts_phone ON salla_abandoned_carts(merchant_id, customer_phone_e164, status)');
    db.run(`CREATE TABLE IF NOT EXISTS salla_cod_confirmations (
      id TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      customer_phone_e164 TEXT NOT NULL,
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      currency TEXT NOT NULL DEFAULT 'SAR',
      state TEXT NOT NULL DEFAULT 'pending_send' CHECK (state IN (${inList(COD_STATES)})),
      prompt_intent_id TEXT,
      tag_status TEXT NOT NULL DEFAULT 'none' CHECK (tag_status IN ('none', 'pending', 'done')),
      created_at_ms INTEGER NOT NULL,
      decided_at_ms INTEGER
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_cod_phone ON salla_cod_confirmations(merchant_id, customer_phone_e164, state)');
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_cod_tags ON salla_cod_confirmations(tag_status)');
    db.run(`CREATE TABLE IF NOT EXISTS salla_automation_settings (
      merchant_id TEXT PRIMARY KEY,
      cart_recovery_enabled INTEGER NOT NULL DEFAULT 0 CHECK (cart_recovery_enabled IN (0, 1)),
      -- The 5 to 1440 minute range is checked in the repository, the one writer.
      cart_delay_minutes INTEGER NOT NULL DEFAULT 45,
      cart_min_total_cents INTEGER NOT NULL DEFAULT 0 CHECK (cart_min_total_cents >= 0),
      cod_confirmation_enabled INTEGER NOT NULL DEFAULT 0 CHECK (cod_confirmation_enabled IN (0, 1)),
      updated_at_ms INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS salla_contact_optouts (
      merchant_id TEXT NOT NULL,
      customer_phone_e164 TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (merchant_id, customer_phone_e164)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS salla_outbox (
      mutation_id TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      customer_phone_e164 TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('template', 'text')),
      template_name TEXT,
      language_code TEXT,
      params_json TEXT NOT NULL DEFAULT '[]',
      text TEXT,
      consent_ref TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'handed_off', 'failed')),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_outbox_queue ON salla_outbox(merchant_id, status, created_at_ms)');
  },
}, {
  version: 4,
  name: 'merchant_cockpit',
  up: (db) => {
    // One row per launch link: only its SHA-256 is kept, and it opens a session once.
    db.run(`CREATE TABLE IF NOT EXISTS salla_launch_tokens (
      token_hash TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      used_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_salla_launch_tokens_merchant ON salla_launch_tokens(merchant_id, expires_at_ms)');
    // What the merchant set in the cockpit: reply mode, tone and the store policies the assistant answers from.
    db.run(`CREATE TABLE IF NOT EXISTS salla_merchant_profiles (
      merchant_id TEXT PRIMARY KEY,
      reply_mode TEXT NOT NULL DEFAULT 'copilot' CHECK (reply_mode IN (${inList(REPLY_MODES)})),
      dialect TEXT NOT NULL DEFAULT 'saudi' CHECK (dialect IN (${inList(DIALECTS)})),
      voice_replies INTEGER NOT NULL DEFAULT 0 CHECK (voice_replies IN (0, 1)),
      policy_returns TEXT NOT NULL DEFAULT '',
      policy_shipping TEXT NOT NULL DEFAULT '',
      policy_branches TEXT NOT NULL DEFAULT '',
      last_manual_sync_ms INTEGER,
      templates_json TEXT NOT NULL DEFAULT '[]',
      updated_at_ms INTEGER NOT NULL
    )`);
  },
}];

/** Brings the control-plane tables up to date; throws (and stops startup) on a failed step. */
export function migrateSallaControlSchema(db: Database): number {
  return runMigrations(db, SALLA_CONTROL_STORE, SALLA_CONTROL_MIGRATIONS);
}
