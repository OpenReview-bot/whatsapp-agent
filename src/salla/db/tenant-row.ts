/**
 * The row shape of `salla_tenants` and its public record. The record never carries a token:
 * sealed columns stay inside the repository and open only through `readTokens`.
 */
import { readChoice } from '../../domain/sqlite-values';
import {
  CATALOG_SYNC_STATES, PLAN_TIERS, REVOKED_TOKEN, SUBSCRIPTION_STATUSES,
  type SallaCatalogSyncState, type SallaPlanTier, type SallaSubscriptionStatus,
} from './schema';

export interface TenantRow {
  merchant_id: string;
  fable_account_id: string;
  fable_brand_id: string;
  store_name: string;
  store_domain: string | null;
  currency: string;
  plan_tier: string;
  subscription_status: string;
  access_token_enc: string;
  refresh_token_enc: string;
  token_expires_at_ms: number;
  auth_generation: number;
  scopes: string;
  catalog_sync_state: string;
  last_catalog_sync_ms: number | null;
  whatsapp_ready: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface SallaTenantRecord {
  merchantId: string;
  fableAccountId: string;
  fableBrandId: string;
  storeName: string;
  storeDomain: string | null;
  currency: string;
  planTier: SallaPlanTier;
  subscriptionStatus: SallaSubscriptionStatus;
  tokenExpiresAtMs: number;
  /** True once the token columns hold the revocation tombstone. */
  tokensRevoked: boolean;
  /** Bumped by every authorization and revocation; a merchant session is good only for the one it was issued under. */
  authGeneration: number;
  scopes: string[];
  catalogSyncState: SallaCatalogSyncState;
  lastCatalogSyncMs: number | null;
  whatsappReady: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export function mapTenantRow(row: TenantRow): SallaTenantRecord {
  return {
    merchantId: row.merchant_id,
    fableAccountId: row.fable_account_id,
    fableBrandId: row.fable_brand_id,
    storeName: row.store_name,
    storeDomain: row.store_domain,
    currency: row.currency,
    planTier: readChoice(row.plan_tier, PLAN_TIERS, 'Salla plan tier'),
    subscriptionStatus: readChoice(row.subscription_status, SUBSCRIPTION_STATUSES, 'Salla subscription status'),
    tokenExpiresAtMs: row.token_expires_at_ms,
    tokensRevoked: row.access_token_enc === REVOKED_TOKEN || row.refresh_token_enc === REVOKED_TOKEN,
    authGeneration: row.auth_generation,
    // Salla sends scopes space separated; older payloads used commas.
    scopes: row.scopes.split(/[\s,]+/).filter(Boolean),
    catalogSyncState: readChoice(row.catalog_sync_state, CATALOG_SYNC_STATES, 'Salla catalog sync state'),
    lastCatalogSyncMs: row.last_catalog_sync_ms,
    whatsappReady: row.whatsapp_ready === 1,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
