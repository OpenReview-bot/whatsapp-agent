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
}];

/** Brings the control-plane tables up to date; throws (and stops startup) on a failed step. */
export function migrateSallaControlSchema(db: Database): number {
  return runMigrations(db, SALLA_CONTROL_STORE, SALLA_CONTROL_MIGRATIONS);
}
