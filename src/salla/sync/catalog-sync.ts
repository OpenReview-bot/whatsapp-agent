/**
 * Salla catalog sync (docs/salla/03 §3.2).
 *
 * - `initialPull`: walks `GET /products` page by page (60 per page) into the merchant's catalog,
 *   marking the tenant `syncing`, then `ready` (or `error`, rethrown for the worker to retry).
 * - `upsertProduct`: one product from a `product.*` webhook, mapped by the same rules.
 * - `removeProduct`: `product.deleted` keeps the row (chats may still mention it) and sets its
 *   stock to 0, so the Commercial Claim Gate stops any new promise for it.
 * A product that cannot be mapped (no id, name or price) is skipped and counted, never guessed.
 */
import { isRecord } from '../../mcp/records';
import type { SallaControlStore } from '../db/repository';
import type { SallaTenantStores } from '../tenant-stores';
import type { SallaApiClient } from './api-client';
import { mapSallaProduct } from './catalog-mapping';

export const PRODUCTS_PER_PAGE = 60;

export interface CatalogSyncDeps {
  store: SallaControlStore;
  tenants: SallaTenantStores;
  api: SallaApiClient;
  now: () => number;
}

export interface CatalogPullResult {
  upserted: number;
  skipped: number;
}

export class SallaCatalogSync {
  constructor(private readonly deps: CatalogSyncDeps) {}

  private brandAndCurrency(merchantId: string): { brandId: string; currency: string } | undefined {
    const tenant = this.deps.store.getTenant(merchantId);
    return tenant ? { brandId: tenant.fableBrandId, currency: tenant.currency } : undefined;
  }

  /** Writes one product; false when it cannot be mapped or the tenant is unknown. */
  upsertProduct(merchantId: string, product: unknown): boolean {
    const tenant = this.brandAndCurrency(merchantId);
    if (!tenant) return false;
    const item = mapSallaProduct(product, { currency: tenant.currency, now: this.deps.now() });
    if (!item) return false;
    const catalog = this.deps.tenants.catalogFor(merchantId);
    // A product renamed its SKU in Salla keeps its row, matched by the Salla id.
    const existing = item.externalId ? catalog.getItemByExternalId(tenant.brandId, item.externalId) : null;
    if (existing && existing.sku !== item.sku) catalog.upsertItem(tenant.brandId, { ...existing, stockCount: 0, active: false });
    catalog.upsertItem(tenant.brandId, item);
    return true;
  }

  removeProduct(merchantId: string, productId: unknown): boolean {
    const tenant = this.brandAndCurrency(merchantId);
    const id = typeof productId === 'number' ? String(productId) : typeof productId === 'string' ? productId.trim() : '';
    if (!tenant || !/^\d{1,20}$/.test(id)) return false;
    const catalog = this.deps.tenants.catalogFor(merchantId);
    const existing = catalog.getItemByExternalId(tenant.brandId, id);
    if (!existing) return false;
    catalog.upsertItem(tenant.brandId, { ...existing, stockCount: 0, syncedAt: this.deps.now() });
    return true;
  }

  async initialPull(merchantId: string): Promise<CatalogPullResult> {
    const { store } = this.deps;
    if (!store.getTenant(merchantId)) return { upserted: 0, skipped: 0 };
    store.setCatalogSyncState(merchantId, 'syncing', this.deps.now());
    const result: CatalogPullResult = { upserted: 0, skipped: 0 };
    try {
      for await (const page of this.deps.api.pages(merchantId, '/products', PRODUCTS_PER_PAGE)) {
        for (const product of page) {
          if (this.upsertProduct(merchantId, product)) result.upserted += 1;
          else result.skipped += 1;
        }
      }
    } catch (error) {
      store.setCatalogSyncState(merchantId, 'error', this.deps.now());
      throw error;
    }
    store.setCatalogSyncState(merchantId, 'ready', this.deps.now());
    return result;
  }

  /** The product a `product.*` webhook carries: the envelope's `data`, or `data.product`. */
  static productOf(data: Record<string, unknown>): unknown {
    return isRecord(data.product) ? data.product : data;
  }
}
