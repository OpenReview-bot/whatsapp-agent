import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isObjectionType, type BundleOfferCalculation, type CatalogItem, type ObjectionType } from './types';
import { isRecord } from '../mcp/records';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\u064b-\u065f\u0670]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

function safeParseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function safeParseObjectionHooks(raw: string | null): Partial<Record<ObjectionType, string>> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const out: Partial<Record<ObjectionType, string>> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (isObjectionType(key) && typeof val === 'string') {
        out[key] = val;
      }
    }
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

interface RawCatalogRow {
  brand_id: string;
  sku: string;
  name: string;
  category: string;
  price_cents: number;
  currency: string;
  stock_count: number;
  benefits_json: string;
  anchor_price_cents: number | null;
  bundle_with_json: string | null;
  objection_hooks_json: string | null;
  active: number;
}

function mapRow(row: RawCatalogRow): CatalogItem {
  return {
    sku: row.sku,
    name: row.name,
    category: row.category,
    priceCents: row.price_cents,
    currency: row.currency,
    stockCount: row.stock_count,
    benefits: safeParseStringArray(row.benefits_json),
    anchorPriceCents: row.anchor_price_cents ?? undefined,
    bundleWith: row.bundle_with_json ? safeParseStringArray(row.bundle_with_json) : undefined,
    objectionHooks: safeParseObjectionHooks(row.objection_hooks_json),
    active: row.active === 1
  };
}

export class SalesCatalogStore {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('salesCatalog') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.catalog', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS sales_catalog (
          brand_id TEXT NOT NULL,
          sku TEXT NOT NULL,
          name TEXT NOT NULL,
          category TEXT NOT NULL,
          price_cents INTEGER NOT NULL,
          currency TEXT NOT NULL,
          stock_count INTEGER NOT NULL,
          benefits_json TEXT NOT NULL,
          anchor_price_cents INTEGER,
          bundle_with_json TEXT,
          objection_hooks_json TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (brand_id, sku)
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_sales_catalog_brand ON sales_catalog(brand_id, active)');
    } }]);
  }

  upsertItem(brandId: string, item: CatalogItem): CatalogItem {
    if (!brandId.trim() || !item.sku.trim() || !item.name.trim()) {
      throw new Error('Brand ID, SKU, and name are required');
    }
    if (!Number.isSafeInteger(item.priceCents) || item.priceCents < 0) {
      throw new Error('Price must be a non-negative integer in minor units');
    }
    if (!Number.isSafeInteger(item.stockCount) || item.stockCount < 0) {
      throw new Error('Stock count must be a non-negative integer');
    }
    const currency = (item.currency || 'EGP').trim().toUpperCase().slice(0, 8);
    const active = item.active !== false ? 1 : 0;
    this.db
      .query(
        `INSERT INTO sales_catalog (
          brand_id, sku, name, category, price_cents, currency, stock_count,
          benefits_json, anchor_price_cents, bundle_with_json, objection_hooks_json, active, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(brand_id, sku) DO UPDATE SET
          name=excluded.name,
          category=excluded.category,
          price_cents=excluded.price_cents,
          currency=excluded.currency,
          stock_count=excluded.stock_count,
          benefits_json=excluded.benefits_json,
          anchor_price_cents=excluded.anchor_price_cents,
          bundle_with_json=excluded.bundle_with_json,
          objection_hooks_json=excluded.objection_hooks_json,
          active=excluded.active,
          updated_at=excluded.updated_at`
      )
      .run(
        brandId.trim(),
        item.sku.trim(),
        item.name.trim(),
        (item.category || 'general').trim(),
        item.priceCents,
        currency,
        item.stockCount,
        JSON.stringify(item.benefits ?? []),
        item.anchorPriceCents ?? null,
        item.bundleWith ? JSON.stringify(item.bundleWith) : null,
        item.objectionHooks ? JSON.stringify(item.objectionHooks) : null,
        active,
        Date.now()
      );
    return { ...item, currency, active: active === 1 };
  }

  getItem(brandId: string, sku: string): CatalogItem | null {
    const row = this.db
      .query<RawCatalogRow, [string, string]>(
        'SELECT * FROM sales_catalog WHERE brand_id=? AND sku=? AND active=1 LIMIT 1'
      )
      .get(brandId, sku);
    return row ? mapRow(row) : null;
  }

  deleteItem(brandId: string, sku: string): boolean {
    const res = this.db
      .query('UPDATE sales_catalog SET active=0, updated_at=? WHERE brand_id=? AND sku=? AND active=1')
      .run(Date.now(), brandId, sku);
    return res.changes === 1;
  }

  listItems(brandId: string, limit = 100): CatalogItem[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawCatalogRow, [string, number]>(
        'SELECT * FROM sales_catalog WHERE brand_id=? AND active=1 ORDER BY updated_at DESC LIMIT ?'
      )
      .all(brandId, bounded);
    return rows.map(mapRow);
  }

  searchItems(brandId: string, query: string, limit = 8): CatalogItem[] {
    const items = this.listItems(brandId, 500);
    const trimmed = query.trim();
    if (!trimmed) return items.slice(0, limit);

    const tokens = normalizeSearchText(trimmed).split(/\s+/).filter((t) => t.length >= 2);
    if (!tokens.length) return items.slice(0, limit);

    const scored = items
      .map((item) => {
        const haystack = normalizeSearchText(
          [item.sku, item.name, item.category, ...item.benefits].join(' ')
        );
        let score = 0;
        for (const token of tokens) {
          if (haystack.includes(token)) score += 1;
        }
        return { item, score };
      })
      .filter((entry) => entry.score > 0)
      .toSorted((a, b) => b.score - a.score || b.item.stockCount - a.item.stockCount);

    return scored.slice(0, limit).map((entry) => entry.item);
  }

  /**
   * Deterministic pricing & margin guard: computes bundle totals and caps discounts
   * at `maxAllowedDiscountPct`. Never allows negative totals or ungrounded prices.
   */
  computeBundleOffer(
    brandId: string,
    skus: string[],
    requestedDiscountPct = 0,
    maxAllowedDiscountPct = 15
  ): BundleOfferCalculation {
    const uniqueSkus = [...new Set(skus.map((s) => s.trim()).filter(Boolean))].slice(0, 20);
    const missingSkus: string[] = [];
    const outOfStockSkus: string[] = [];
    let subtotalCents = 0;
    let anchorTotalCents = 0;
    let currency = 'EGP';

    for (const sku of uniqueSkus) {
      const item = this.getItem(brandId, sku);
      if (!item) {
        missingSkus.push(sku);
        continue;
      }
      currency = item.currency;
      if (item.stockCount <= 0) {
        outOfStockSkus.push(sku);
      }
      subtotalCents += item.priceCents;
      anchorTotalCents += Math.max(item.anchorPriceCents ?? item.priceCents, item.priceCents);
    }

    const sanitizedReq = Math.max(0, Math.min(90, Math.round(requestedDiscountPct)));
    const sanitizedMax = Math.max(0, Math.min(50, Math.round(maxAllowedDiscountPct)));
    const requiresApproval = sanitizedReq > sanitizedMax;
    const appliedDiscountPct = requiresApproval ? sanitizedMax : sanitizedReq;
    const discountCents = Math.round((subtotalCents * appliedDiscountPct) / 100);
    const finalTotalCents = Math.max(0, subtotalCents - discountCents);
    const savingsFromAnchorCents = Math.max(0, anchorTotalCents - finalTotalCents);

    return {
      skus: uniqueSkus.filter((s) => !missingSkus.includes(s)),
      currency,
      subtotalCents,
      anchorTotalCents,
      requestedDiscountPct: sanitizedReq,
      appliedDiscountPct,
      requiresApproval,
      discountCents,
      finalTotalCents,
      savingsFromAnchorCents,
      missingSkus,
      outOfStockSkus
    };
  }

  close(): void {
    this.db.close();
  }
}
