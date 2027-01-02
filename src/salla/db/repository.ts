/**
 * Typed access to the Salla control plane (docs/salla/01 §4, docs/salla/02 §2 and §5.1).
 *
 * Tokens cross this boundary only as plaintext in memory: they are sealed by the token vault, bound
 * to the merchant id, before they reach SQLite, and tenant reads never return them. A webhook
 * payload is stored only after every token and secret in it is masked, so no raw credential is
 * ever written to disk. Merchant ids are checked before any query runs.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Database } from 'bun:sqlite';
import { openDatabase } from '../../persistence/sqlite/datastore';
import { dataFilePath } from '../../persistence/sqlite/data-files';
import { decryptToken, encryptToken, redactSecrets } from '../security/token-vault';
import { isMerchantId } from '../tenant-id';
import {
  CATALOG_SYNC_STATES, PLAN_TIERS, REVOKED_TOKEN, SUBSCRIPTION_STATUSES, migrateSallaControlSchema,
  type SallaCatalogSyncState, type SallaPlanTier, type SallaSubscriptionStatus,
} from './schema';
import { mapTenantRow, type SallaTenantRecord, type TenantRow } from './tenant-row';
import { SallaReceiptQueue, SallaRefreshLeases } from './receipt-queue';
import { SallaCommerceStore } from './commerce-repository';
import { SallaMerchantStore } from './merchant-repository';
import { sqliteTransaction } from '../../domain/sqlite-values';

export type { SallaTenantRecord } from './tenant-row';

export interface SallaTokenPair {
  accessToken: string;
  refreshToken: string;
  /** Unix epoch milliseconds when the access token expires. */
  expiresAtMs: number;
}

export interface SallaTenantInput {
  merchantId: string;
  fableAccountId: string;
  fableBrandId: string;
  storeName: string;
  storeDomain?: string | null;
  currency?: string;
  planTier?: SallaPlanTier;
  scopes: string;
  tokens: SallaTokenPair;
}

/**
 * `generation` counts the merchant's authorizations and revocations. A refresh saves its rotated
 * pair only under the generation it read, so a refresh that started before an uninstall and a
 * re-authorization can never overwrite the newer pair.
 */
export type SallaTokenRead = { state: 'ok'; tokens: SallaTokenPair; generation: number } | { state: 'revoked' } | { state: 'unknown_tenant' };

export interface SallaReceiptInput {
  deliveryKey: string;
  merchantId: string;
  eventName: string;
  payload: unknown;
  /** The customer's phone when the event names one, so a privacy erasure can find the receipt. */
  customerPhone?: string | null;
}

const CURRENCY = /^[A-Z]{3}$/;

/** Where the control plane lives inside the data directory. */
export function sallaControlDbPath(dataDir?: string): string {
  return dataFilePath('sallaControl', dataDir);
}
const MAX_TEXT = 512;

function requireMerchant(merchantId: string): string {
  if (!isMerchantId(merchantId)) throw new Error('Invalid Salla merchant id');
  return merchantId;
}

function boundedText(value: string, field: string): string {
  const text = value.trim();
  if (!text || text.length > MAX_TEXT || /\p{Cc}/u.test(text)) throw new Error(`Invalid Salla tenant ${field}`);
  return text;
}

function requireExpiry(expiresAtMs: number): number {
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) throw new Error('Invalid Salla token expiry');
  return expiresAtMs;
}

export interface SallaStoreProfile {
  storeName: string;
  storeDomain: string | null;
  currency: string;
}

export class SallaControlStore {
  private readonly db: Database;
  readonly receipts: SallaReceiptQueue;
  readonly refreshLeases: SallaRefreshLeases;
  readonly commerce: SallaCommerceStore;
  readonly merchants: SallaMerchantStore;

  constructor(private readonly options: { dbPath: string; tokenKeyHex: string }) {
    if (options.dbPath !== ':memory:') mkdirSync(dirname(options.dbPath), { recursive: true });
    this.db = openDatabase(options.dbPath);
    try {
      migrateSallaControlSchema(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.receipts = new SallaReceiptQueue(this.db);
    this.refreshLeases = new SallaRefreshLeases(this.db);
    this.commerce = new SallaCommerceStore(this.db);
    this.merchants = new SallaMerchantStore(this.db);
  }

  /** Runs `work` in one immediate transaction: every write in it lands, or none does. */
  transaction<T>(work: () => T): T {
    return sqliteTransaction(this.db, 'immediate', work);
  }

  close(): void {
    this.db.close();
  }

  /** The SQLite journal mode, for health checks and tests. */
  journalMode(): string {
    return this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode ?? '';
  }

  private seal(merchantId: string, token: string): string {
    return encryptToken(token, this.options.tokenKeyHex, merchantId);
  }

  /** Creates or re-authorizes a tenant; a re-authorization reactivates it with the new tokens. */
  upsertTenant(input: SallaTenantInput, now: number): SallaTenantRecord {
    const merchantId = requireMerchant(input.merchantId);
    const currency = (input.currency ?? 'SAR').trim().toUpperCase();
    if (!CURRENCY.test(currency)) throw new Error('Invalid Salla tenant currency');
    const planTier = input.planTier ?? 'trial';
    if (!PLAN_TIERS.includes(planTier)) throw new Error('Invalid Salla plan tier');
    const row = {
      accountId: boundedText(input.fableAccountId, 'account id'),
      brandId: boundedText(input.fableBrandId, 'brand id'),
      storeName: boundedText(input.storeName, 'store name'),
      storeDomain: input.storeDomain ? boundedText(input.storeDomain, 'store domain') : null,
      scopes: boundedText(input.scopes, 'scopes'),
      access: this.seal(merchantId, input.tokens.accessToken),
      refresh: this.seal(merchantId, input.tokens.refreshToken),
      expiresAt: requireExpiry(input.tokens.expiresAtMs),
    };
    this.db.query(`INSERT INTO salla_tenants (
        merchant_id, fable_account_id, fable_brand_id, store_name, store_domain, currency, plan_tier, subscription_status,
        access_token_enc, refresh_token_enc, token_expires_at_ms, scopes, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(merchant_id) DO UPDATE SET
        store_name = excluded.store_name, store_domain = excluded.store_domain, currency = excluded.currency,
        subscription_status = 'active', access_token_enc = excluded.access_token_enc, refresh_token_enc = excluded.refresh_token_enc,
        token_expires_at_ms = excluded.token_expires_at_ms, scopes = excluded.scopes, updated_at_ms = excluded.updated_at_ms,
        auth_generation = salla_tenants.auth_generation + 1`)
      .run(merchantId, row.accountId, row.brandId, row.storeName, row.storeDomain, currency, planTier,
        row.access, row.refresh, row.expiresAt, row.scopes, now, now);
    const tenant = this.getTenant(merchantId);
    if (!tenant) throw new Error('Salla tenant was not saved');
    return tenant;
  }

  getTenant(merchantId: string): SallaTenantRecord | undefined {
    if (!isMerchantId(merchantId)) return undefined;
    const row = this.db.query<TenantRow, [string]>('SELECT * FROM salla_tenants WHERE merchant_id = ?').get(merchantId);
    return row ? mapTenantRow(row) : undefined;
  }

  getTenantByBrand(brandId: string): SallaTenantRecord | undefined {
    const row = this.db.query<TenantRow, [string]>('SELECT * FROM salla_tenants WHERE fable_brand_id = ?').get(brandId);
    return row ? mapTenantRow(row) : undefined;
  }

  /** Active tenants whose catalog last synced before `before` (or never), for the nightly sweep. */
  tenantsDueForCatalogSync(before: number, limit = 100): string[] {
    return this.db.query<{ merchant_id: string }, [number, number]>(`SELECT merchant_id FROM salla_tenants
      WHERE subscription_status = 'active' AND access_token_enc <> 'REVOKED' AND catalog_sync_state <> 'syncing'
      AND (last_catalog_sync_ms IS NULL OR last_catalog_sync_ms < ?) ORDER BY last_catalog_sync_ms ASC LIMIT ?`)
      .all(before, limit).map((row) => row.merchant_id);
  }

  /** Opens the merchant's tokens; a tampered or foreign ciphertext throws `SallaCryptoError`. */
  readTokens(merchantId: string): SallaTokenRead {
    if (!isMerchantId(merchantId)) return { state: 'unknown_tenant' };
    const row = this.db.query<{ a: string; r: string; e: number; g: number }, [string]>(
      'SELECT access_token_enc AS a, refresh_token_enc AS r, token_expires_at_ms AS e, auth_generation AS g FROM salla_tenants WHERE merchant_id = ?',
    ).get(merchantId);
    if (!row) return { state: 'unknown_tenant' };
    if (row.a === REVOKED_TOKEN || row.r === REVOKED_TOKEN) return { state: 'revoked' };
    const key = this.options.tokenKeyHex;
    return {
      state: 'ok', generation: row.g,
      tokens: { accessToken: decryptToken(row.a, key, merchantId), refreshToken: decryptToken(row.r, key, merchantId), expiresAtMs: row.e },
    };
  }

  /**
   * Saves a rotated pair read under `generation`; false when the tenant is unknown, its tokens were
   * revoked meanwhile, or it was re-authorized since the refresh began.
   */
  saveRotatedTokens(merchantId: string, tokens: SallaTokenPair, generation: number, now: number): boolean {
    requireMerchant(merchantId);
    const result = this.db.query(`UPDATE salla_tenants SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at_ms = ?, updated_at_ms = ?
      WHERE merchant_id = ? AND access_token_enc <> ? AND auth_generation = ?`)
      .run(this.seal(merchantId, tokens.accessToken), this.seal(merchantId, tokens.refreshToken), requireExpiry(tokens.expiresAtMs), now, merchantId, REVOKED_TOKEN, generation);
    return result.changes === 1;
  }

  /** Overwrites both token columns with the tombstone and marks the tenant with `status`. */
  revokeTokens(merchantId: string, status: SallaSubscriptionStatus, now: number): boolean {
    requireMerchant(merchantId);
    if (!SUBSCRIPTION_STATUSES.includes(status)) throw new Error('Invalid Salla subscription status');
    const result = this.db.query(`UPDATE salla_tenants SET access_token_enc = ?, refresh_token_enc = ?, subscription_status = ?, updated_at_ms = ?,
      auth_generation = auth_generation + 1 WHERE merchant_id = ?`).run(REVOKED_TOKEN, REVOKED_TOKEN, status, now, merchantId);
    return result.changes === 1;
  }

  setSubscription(merchantId: string, status: SallaSubscriptionStatus, planTier: SallaPlanTier | undefined, now: number): boolean {
    requireMerchant(merchantId);
    if (!SUBSCRIPTION_STATUSES.includes(status)) throw new Error('Invalid Salla subscription status');
    if (planTier !== undefined && !PLAN_TIERS.includes(planTier)) throw new Error('Invalid Salla plan tier');
    const result = this.db.query(`UPDATE salla_tenants SET subscription_status = ?, plan_tier = COALESCE(?, plan_tier), updated_at_ms = ?
      WHERE merchant_id = ?`).run(status, planTier ?? null, now, merchantId);
    return result.changes === 1;
  }

  setCatalogSyncState(merchantId: string, state: SallaCatalogSyncState, now: number): boolean {
    requireMerchant(merchantId);
    if (!CATALOG_SYNC_STATES.includes(state)) throw new Error('Invalid Salla catalog sync state');
    const result = this.db.query(`UPDATE salla_tenants SET catalog_sync_state = ?,
        last_catalog_sync_ms = CASE WHEN ? = 'ready' THEN ? ELSE last_catalog_sync_ms END, updated_at_ms = ?
      WHERE merchant_id = ?`).run(state, state, now, now, merchantId);
    return result.changes === 1;
  }

  /** The store name, domain and currency read from Salla's store profile. */
  updateStoreProfile(merchantId: string, profile: SallaStoreProfile, now: number): boolean {
    requireMerchant(merchantId);
    const currency = profile.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) throw new Error('Invalid Salla tenant currency');
    const result = this.db.query('UPDATE salla_tenants SET store_name = ?, store_domain = ?, currency = ?, updated_at_ms = ? WHERE merchant_id = ?')
      .run(boundedText(profile.storeName, 'store name'), profile.storeDomain ? boundedText(profile.storeDomain, 'store domain') : null, currency, now, merchantId);
    return result.changes === 1;
  }

  setWhatsappReady(merchantId: string, ready: boolean, now: number): boolean {
    requireMerchant(merchantId);
    const result = this.db.query('UPDATE salla_tenants SET whatsapp_ready = ?, updated_at_ms = ? WHERE merchant_id = ?')
      .run(ready ? 1 : 0, now, merchantId);
    return result.changes === 1;
  }

  /** Records a verified delivery once; `inserted: false` means Salla sent the same delivery again. */
  insertReceipt(input: SallaReceiptInput, now: number): { inserted: boolean } {
    const merchantId = requireMerchant(input.merchantId);
    const deliveryKey = boundedText(input.deliveryKey, 'delivery key');
    const eventName = boundedText(input.eventName, 'event name');
    const payload = JSON.stringify(redactSecrets(input.payload));
    const customerPhone = input.customerPhone ? boundedText(input.customerPhone, 'customer phone') : null;
    const result = this.db.query(`INSERT INTO salla_webhook_receipts (
        delivery_key, merchant_id, event_name, raw_payload, customer_phone, status, attempts, next_attempt_at_ms, received_at_ms
      ) VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?) ON CONFLICT(delivery_key) DO NOTHING`)
      .run(deliveryKey, merchantId, eventName, payload, customerPhone, now, now);
    return { inserted: result.changes === 1 };
  }

  /** A stored receipt's payload as saved (already masked), for the worker and for tests. */
  receiptPayload(deliveryKey: string): string | undefined {
    return this.db.query<{ raw_payload: string }, [string]>('SELECT raw_payload FROM salla_webhook_receipts WHERE delivery_key = ?')
      .get(deliveryKey)?.raw_payload;
  }
}
