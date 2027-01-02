import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  isFeedFormat,
  type BundleOfferCalculation,
  type CatalogFeedSource,
  type CatalogItem,
  type CatalogSyncHealth,
  type CatalogSyncRun,
  type FeedFieldMapping,
  type FeedPlan,
} from './types';
import { migrateCatalogSchema } from './catalog-schema';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { checkOutboundUrl } from '../security/ssrf-guard';
import { sqliteTransaction } from '../domain/sqlite-values';
import {
  mapFeedSource, mapRow, mapSyncRun, MAX_SYNC_RUN_REJECTIONS, normalizeSearchText, validateCatalogImageUrls,
  type RawCatalogRow, type RawFeedSourceRow, type RawSyncRunRow,
} from './catalog-rows';

export { MAX_SYNC_RUN_REJECTIONS, sanitizeCatalogImageUrls, validateCatalogImageUrls } from './catalog-rows';

export class SalesCatalogStore {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('salesCatalog') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateCatalogSchema(this.db);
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
    const existing = this.getItemIncludingRetired(brandId.trim(), item.sku.trim());
    // An omitted photo list preserves the stored photos (older clients edit
    // prices without knowing photos exist); an explicit list replaces them.
    const imageUrls = item.imageUrls === undefined
      ? (existing?.imageUrls ?? [])
      : validateCatalogImageUrls(item.imageUrls);
    // A manual edit never silently re-homes a synced row: source/feed ownership
    // changes only when the caller states them (the sync engine does).
    const source = item.source ?? existing?.source ?? 'manual';
    const feedSourceId = item.feedSourceId ?? (source === 'feed' ? existing?.feedSourceId : undefined);
    const externalId = item.externalId?.trim().slice(0, 128) || existing?.externalId;
    const syncedAt = item.syncedAt ?? existing?.syncedAt;
    const presentationText = item.presentationText !== undefined
      ? item.presentationText.trim().slice(0, 1000) || undefined
      : existing?.presentationText;
    this.db
      .query(
        `INSERT INTO sales_catalog (
          brand_id, sku, name, category, price_cents, currency, stock_count,
          benefits_json, anchor_price_cents, bundle_with_json, objection_hooks_json, active, updated_at,
          external_id, image_urls_json, source, feed_source_id, synced_at, presentation_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          updated_at=excluded.updated_at,
          external_id=excluded.external_id,
          image_urls_json=excluded.image_urls_json,
          source=excluded.source,
          feed_source_id=excluded.feed_source_id,
          synced_at=excluded.synced_at,
          presentation_text=excluded.presentation_text`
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
        Date.now(),
        externalId ?? null,
        imageUrls.length ? JSON.stringify(imageUrls) : null,
        source,
        feedSourceId ?? null,
        syncedAt ?? null,
        presentationText ?? null
      );
    return {
      ...item,
      currency,
      active: active === 1,
      externalId,
      imageUrls: imageUrls.length ? imageUrls : undefined,
      source,
      feedSourceId,
      syncedAt,
      presentationText
    };
  }

  /** Resolves a SKU even after retirement, so proposals and orders keep their product reference. */
  getItemIncludingRetired(brandId: string, sku: string): CatalogItem | null {
    const row = this.db
      .query<RawCatalogRow, [string, string]>(
        'SELECT * FROM sales_catalog WHERE brand_id=? AND sku=? LIMIT 1'
      )
      .get(brandId, sku);
    return row ? mapRow(row) : null;
  }

  /** Finds a synced row by the external system's id (feed/store matching). */
  getItemByExternalId(brandId: string, externalId: string): CatalogItem | null {
    const row = this.db
      .query<RawCatalogRow, [string, string]>(
        'SELECT * FROM sales_catalog WHERE brand_id=? AND external_id=? LIMIT 1'
      )
      .get(brandId, externalId);
    return row ? mapRow(row) : null;
  }

  /** Every row a feed source owns, retired ones included — the retirement scope. */
  listItemsByFeedSource(brandId: string, feedSourceId: string): CatalogItem[] {
    const rows = this.db
      .query<RawCatalogRow, [string, string]>(
        'SELECT * FROM sales_catalog WHERE brand_id=? AND feed_source_id=? ORDER BY sku ASC LIMIT 5000'
      )
      .all(brandId, feedSourceId);
    return rows.map(mapRow);
  }

  /**
   * Applies a feed plan in one transaction: added/changed rows upsert with
   * source='feed' and a fresh syncedAt, retired rows deactivate (never
   * delete), and swing-held changes stay untouched unless confirmed.
   */
  applyFeedPlan(
    brandId: string,
    plan: FeedPlan,
    options: { confirmSwings?: string[]; now?: number } = {}
  ): { applied: { added: number; changed: number; retired: number }; heldSwings: string[] } {
    const now = options.now ?? Date.now();
    const confirmed = new Set(options.confirmSwings ?? []);
    const heldSwings: string[] = [];
    const applied = { added: 0, changed: 0, retired: 0 };
    sqliteTransaction(this.db, 'immediate', () => {
      for (const change of plan.changes) {
        if (change.kind === 'unchanged') {
          // A confirmed-unchanged row still proves the feed is alive for it.
          this.db.query('UPDATE sales_catalog SET synced_at=? WHERE brand_id=? AND sku=? AND feed_source_id=?')
            .run(now, brandId, change.sku, plan.sourceId);
          continue;
        }
        if (change.kind === 'retired') {
          const res = this.db.query('UPDATE sales_catalog SET active=0, updated_at=? WHERE brand_id=? AND sku=? AND feed_source_id=? AND active=1')
            .run(now, brandId, change.sku, plan.sourceId);
          if (res.changes === 1) applied.retired += 1;
          continue;
        }
        if (!change.after) continue;
        const current = this.getItemIncludingRetired(brandId, change.sku);
        if (change.kind === 'added' ? current !== null : !current || current.feedSourceId !== plan.sourceId
          || (current.externalId ?? current.sku) !== change.externalId || current.priceCents !== change.before?.priceCents) {
          throw new Error('Catalog changed since plan generation; generate a new plan');
        }
        if (change.swingHeld && (!change.confirmationId || !confirmed.has(change.confirmationId))) {
          heldSwings.push(change.sku);
          continue;
        }
        this.upsertItem(brandId, {
          ...change.after,
          // The feed is the source of truth for photos too: a row that no
          // longer lists photos clears them instead of keeping stale ones.
          imageUrls: change.after.imageUrls ?? [],
          source: 'feed',
          feedSourceId: plan.sourceId,
          syncedAt: now,
          active: true
        });
        if (change.kind === 'added') applied.added += 1;
        else applied.changed += 1;
      }
    });
    return { applied, heldSwings };
  }

  // --- Feed sources & sync runs (#464) -----------------------------------

  createFeedSource(
    brandId: string,
    input: {
      name: string;
      url?: string;
      format?: CatalogFeedSource['format'];
      mapping?: FeedFieldMapping;
      currency?: string;
      priceSwingThresholdPct?: number;
      syncIntervalMinutes?: number;
      enabled?: boolean;
    }
  ): CatalogFeedSource {
    const name = input.name?.trim().slice(0, 120);
    if (!brandId.trim() || !name) throw new Error('Brand ID and feed source name are required');
    const url = input.url?.trim() || undefined;
    if (url) {
      const check = checkOutboundUrl(url, { allowPrivate: false });
      if (!check.ok) throw new Error(`Invalid feed URL: ${check.message}`);
    }
    const now = Date.now();
    const id = `feed_${randomUUID()}`;
    this.db.query(
      `INSERT INTO catalog_feed_sources (
        id, brand_id, name, url, format, mapping_json, currency,
        price_swing_threshold_pct, sync_interval_minutes, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      brandId.trim(),
      name,
      url ?? null,
      isFeedFormat(input.format) ? input.format : 'auto',
      JSON.stringify(input.mapping ?? {}),
      (input.currency || 'EGP').trim().toUpperCase().slice(0, 8),
      Math.max(0, Math.min(500, Math.round(input.priceSwingThresholdPct ?? 30))),
      Math.max(0, Math.min(10_080, Math.round(input.syncIntervalMinutes ?? 360))),
      input.enabled === false ? 0 : 1,
      now,
      now
    );
    const created = this.getFeedSource(brandId.trim(), id);
    if (!created) throw new Error('Feed source was not persisted');
    return created;
  }

  getFeedSource(brandId: string, id: string): CatalogFeedSource | null {
    const row = this.db.query<RawFeedSourceRow, [string, string]>(
      'SELECT * FROM catalog_feed_sources WHERE brand_id=? AND id=? LIMIT 1'
    ).get(brandId, id);
    return row ? mapFeedSource(row) : null;
  }

  listFeedSources(brandId: string): CatalogFeedSource[] {
    const rows = this.db.query<RawFeedSourceRow, [string]>(
      'SELECT * FROM catalog_feed_sources WHERE brand_id=? ORDER BY created_at ASC LIMIT 50'
    ).all(brandId);
    return rows.map(mapFeedSource);
  }

  /** Enabled sources whose scheduled re-sync is due (interval 0 = manual only). */
  listDueFeedSources(now: number): CatalogFeedSource[] {
    const rows = this.db.query<RawFeedSourceRow, []>(
      'SELECT * FROM catalog_feed_sources WHERE enabled=1 AND sync_interval_minutes>0 AND url IS NOT NULL ORDER BY last_sync_at ASC LIMIT 50'
    ).all();
    return rows.map(mapFeedSource).filter(
      (s) => s.lastSyncAt === undefined || now - s.lastSyncAt >= s.syncIntervalMinutes * 60_000
    );
  }

  updateFeedSource(
    brandId: string,
    id: string,
    patch: Partial<Pick<CatalogFeedSource, 'name' | 'url' | 'format' | 'mapping' | 'currency' | 'priceSwingThresholdPct' | 'syncIntervalMinutes' | 'enabled'>>
  ): CatalogFeedSource | null {
    const current = this.getFeedSource(brandId, id);
    if (!current) return null;
    const next: CatalogFeedSource = { ...current, ...patch, id: current.id, brandId: current.brandId, updatedAt: Date.now() };
    if (next.url) {
      const check = checkOutboundUrl(next.url, { allowPrivate: false });
      if (!check.ok) throw new Error(`Invalid feed URL: ${check.message}`);
    }
    this.db.query(
      `UPDATE catalog_feed_sources SET name=?, url=?, format=?, mapping_json=?, currency=?,
        price_swing_threshold_pct=?, sync_interval_minutes=?, enabled=?, updated_at=? WHERE brand_id=? AND id=?`
    ).run(
      next.name.trim().slice(0, 120) || current.name,
      next.url ?? null,
      isFeedFormat(next.format) ? next.format : 'auto',
      JSON.stringify(next.mapping ?? {}),
      (next.currency || 'EGP').trim().toUpperCase().slice(0, 8),
      Math.max(0, Math.min(500, Math.round(next.priceSwingThresholdPct))),
      Math.max(0, Math.min(10_080, Math.round(next.syncIntervalMinutes))),
      next.enabled ? 1 : 0,
      next.updatedAt,
      brandId,
      id
    );
    return this.getFeedSource(brandId, id);
  }

  deleteFeedSource(brandId: string, id: string): boolean {
    // Synced rows stay in the catalog; only the source definition goes.
    const res = this.db.query('DELETE FROM catalog_feed_sources WHERE brand_id=? AND id=?').run(brandId, id);
    return res.changes === 1;
  }

  recordSyncRun(run: Omit<CatalogSyncRun, 'id'>): CatalogSyncRun {
    const id = `sync_${randomUUID()}`;
    this.db.query(
      `INSERT INTO catalog_sync_runs (id, brand_id, source_id, started_at, finished_at, status, dry_run, summary_json, held_swings_json, rejections_json, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, run.brandId, run.sourceId, run.startedAt, run.finishedAt ?? null, run.status,
      run.dryRun ? 1 : 0, JSON.stringify(run.summary), JSON.stringify(run.heldSwings),
      JSON.stringify((run.rejections ?? []).slice(0, MAX_SYNC_RUN_REJECTIONS)), run.error ?? null
    );
    this.db.query('UPDATE catalog_feed_sources SET last_sync_at=?, last_sync_status=?, updated_at=? WHERE brand_id=? AND id=?')
      .run(run.finishedAt ?? run.startedAt, run.status, Date.now(), run.brandId, run.sourceId);
    const row = this.db.query<RawSyncRunRow, [string]>('SELECT * FROM catalog_sync_runs WHERE id=? LIMIT 1').get(id);
    if (!row) throw new Error('Sync run was not persisted');
    return mapSyncRun(row);
  }

  listSyncRuns(brandId: string, sourceId?: string, limit = 20): CatalogSyncRun[] {
    const bounded = Math.max(1, Math.min(limit, 100));
    const rows = sourceId
      ? this.db.query<RawSyncRunRow, [string, string, number]>(
          'SELECT * FROM catalog_sync_runs WHERE brand_id=? AND source_id=? ORDER BY started_at DESC LIMIT ?'
        ).all(brandId, sourceId, bounded)
      : this.db.query<RawSyncRunRow, [string, number]>(
          'SELECT * FROM catalog_sync_runs WHERE brand_id=? ORDER BY started_at DESC LIMIT ?'
        ).all(brandId, bounded);
    return rows.map(mapSyncRun);
  }

  /** Per-source sync health: last run, live/retired counts, and stale rows needing attention. */
  getSyncHealth(brandId: string, now: number = Date.now(), staleAfterMs = 24 * 3_600_000): CatalogSyncHealth {
    const sources = this.listFeedSources(brandId).map((source) => {
      const items = this.listItemsByFeedSource(brandId, source.id);
      const activeItems = items.filter((i) => i.active !== false);
      const staleItems = activeItems.filter((i) => i.syncedAt === undefined || now - i.syncedAt > staleAfterMs).length;
      return {
        source,
        lastRun: this.listSyncRuns(brandId, source.id, 1)[0],
        activeItems: activeItems.length,
        retiredItems: items.length - activeItems.length,
        staleItems
      };
    });
    return {
      sources,
      totalStaleItems: sources.reduce((sum, s) => sum + s.staleItems, 0),
      totalRetiredItems: sources.reduce((sum, s) => sum + s.retiredItems, 0)
    };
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

  /** How many active items the brand's catalog holds. */
  countActiveItems(brandId: string): number {
    return this.db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM sales_catalog WHERE brand_id=? AND active=1').get(brandId)?.n ?? 0;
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
