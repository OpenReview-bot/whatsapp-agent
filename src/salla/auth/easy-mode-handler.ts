/**
 * Salla Easy Mode OAuth (docs/salla/02 §4.2): the store's tokens arrive in `app.store.authorize`.
 *
 * At ingest, inside the webhook request: the merchant's Fable account is provisioned (idempotent),
 * then one transaction records the scrubbed receipt and, only when the delivery is new, seals the
 * tokens into `salla_tenants`. Either both land or neither does, so a failed write answers 500 and
 * Salla's retry finds nothing half-saved. A re-authorization keeps the store name, currency and
 * plan already known. Later, the worker reads the store profile with the new token.
 */
import { isRecord } from '../../mcp/records';
import type { SallaControlStore } from '../db/repository';
import type { SallaAuthorizeGrant, SallaEnvelope } from '../webhooks/envelope';
import type { SallaTenantProvisioner } from './tenant-provisioner';

export interface AuthorizeDeps {
  store: SallaControlStore;
  provisioner: SallaTenantProvisioner;
}

/** Records an authorize delivery; `inserted: false` means Salla sent the same delivery again. */
export function acceptAuthorize(deps: AuthorizeDeps, envelope: SallaEnvelope, grant: SallaAuthorizeGrant, now: number): { inserted: boolean } {
  const { store } = deps;
  const account = deps.provisioner.ensureAccount(envelope.merchantId, now);
  const known = store.getTenant(envelope.merchantId);
  return store.transaction(() => {
    const receipt = store.insertReceipt({
      deliveryKey: envelope.deliveryKey, merchantId: envelope.merchantId, eventName: envelope.event,
      payload: envelope.scrubbed, customerPhone: null,
    }, now);
    if (!receipt.inserted) return receipt;
    store.upsertTenant({
      merchantId: envelope.merchantId,
      fableAccountId: account.accountId,
      fableBrandId: account.brandId,
      storeName: known?.storeName ?? `Salla store ${envelope.merchantId}`,
      storeDomain: known?.storeDomain ?? null,
      currency: known?.currency ?? 'SAR',
      scopes: grant.scope,
      tokens: { accessToken: grant.accessToken, refreshToken: grant.refreshToken, expiresAtMs: grant.expiresAtMs },
    }, now);
    return receipt;
  });
}

export interface StoreProfileDeps {
  store: SallaControlStore;
  apiBaseUrl: string;
  fetch: typeof fetch;
  accessToken: (merchantId: string) => Promise<string>;
  now: () => number;
}

const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

/**
 * Reads the merchant's store profile (`GET /store/info`) and saves its name, domain and currency.
 * A field Salla leaves out keeps its current value; an error is thrown for the worker to retry.
 */
export async function syncStoreProfile(deps: StoreProfileDeps, merchantId: string): Promise<void> {
  const token = await deps.accessToken(merchantId);
  const response = await deps.fetch(`${deps.apiBaseUrl}/store/info`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Salla store profile answered HTTP ${response.status}`);
  const body: unknown = await response.json().catch(() => null);
  const data = isRecord(body) && isRecord(body.data) ? body.data : {};
  const tenant = deps.store.getTenant(merchantId);
  if (!tenant) return;
  const currency = text(data.currency, 3)?.toUpperCase();
  deps.store.updateStoreProfile(merchantId, {
    storeName: text(data.name, 200) ?? tenant.storeName,
    storeDomain: text(data.domain, 300) ?? tenant.storeDomain,
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : tenant.currency,
  }, deps.now());
}
