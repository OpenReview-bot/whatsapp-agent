import {
  isCatalogSource,
  isFeedFormat,
  isObjectionType,
  MAX_CATALOG_IMAGES,
  type CatalogFeedSource,
  type CatalogItem,
  type CatalogSyncRun,
  type FeedFieldMapping,
  type FeedPlan,
  type ObjectionType,
} from './types';
import { isRecord } from '../mcp/records';
import { checkOutboundUrl } from '../security/ssrf-guard';

/** Catalog photo URL checks and SQLite row mappers for SalesCatalogStore. Split out of catalog-store.ts for #270. */

/**
 * Validates product photo URLs: at most MAX_CATALOG_IMAGES, each a public
 * https URL under the SSRF guard's literal rules (no credentials, no private
 * or internal hosts), deduplicated with order preserved (index 0 is the
 * cover). Throws on the first invalid URL so a bad photo never reaches a
 * customer-facing send.
 */
export function validateCatalogImageUrls(urls: unknown): string[] {
  if (urls === undefined || urls === null) return [];
  if (!Array.isArray(urls)) throw new Error('imageUrls must be an array of URLs');
  if (urls.length > MAX_CATALOG_IMAGES) {
    throw new Error(`A catalog item may carry at most ${MAX_CATALOG_IMAGES} photos`);
  }
  const out: string[] = [];
  for (const raw of urls) {
    if (typeof raw !== 'string' || raw.length > 2048) throw new Error('Invalid product photo URL');
    const check = checkOutboundUrl(raw, { allowPrivate: false });
    if (!check.ok) throw new Error(`Invalid product photo URL: ${check.message}`);
    if (!out.includes(check.url)) out.push(check.url);
  }
  return out;
}

/** Like validateCatalogImageUrls but drops invalid entries, reporting them as warnings. */
export function sanitizeCatalogImageUrls(urls: readonly string[]): { urls: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const raw of urls) {
    if (kept.length >= MAX_CATALOG_IMAGES) {
      dropped.push(raw);
      continue;
    }
    const check = typeof raw === 'string' && raw.length <= 2048
      ? checkOutboundUrl(raw, { allowPrivate: false })
      : { ok: false as const };
    if (check.ok) {
      if (!kept.includes(check.url)) kept.push(check.url);
    } else {
      dropped.push(raw);
    }
  }
  return { urls: kept, dropped };
}

export function normalizeSearchText(text: string): string {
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

export interface RawCatalogRow {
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
  external_id: string | null;
  image_urls_json: string | null;
  source: string;
  feed_source_id: string | null;
  synced_at: number | null;
  presentation_text: string | null;
}

export function mapRow(row: RawCatalogRow): CatalogItem {
  const imageUrls = safeParseStringArray(row.image_urls_json);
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
    active: row.active === 1,
    externalId: row.external_id ?? undefined,
    imageUrls: imageUrls.length ? imageUrls : undefined,
    source: isCatalogSource(row.source) ? row.source : 'manual',
    feedSourceId: row.feed_source_id ?? undefined,
    syncedAt: row.synced_at ?? undefined,
    presentationText: row.presentation_text ?? undefined
  };
}

export interface RawFeedSourceRow {
  id: string;
  brand_id: string;
  name: string;
  url: string | null;
  format: string;
  mapping_json: string;
  currency: string;
  price_swing_threshold_pct: number;
  sync_interval_minutes: number;
  enabled: number;
  last_sync_at: number | null;
  last_sync_status: string | null;
  created_at: number;
  updated_at: number;
}

export function mapFeedSource(row: RawFeedSourceRow): CatalogFeedSource {
  const mapping: FeedFieldMapping = {};
  try {
    const parsed: unknown = JSON.parse(row.mapping_json);
    if (isRecord(parsed)) {
      for (const [key, val] of Object.entries(parsed)) {
        if (typeof val === 'string' && val.trim()) (mapping as Record<string, string>)[key] = val.trim().slice(0, 80);
      }
    }
  } catch { /* a corrupt mapping falls back to alias matching */ }
  return {
    id: row.id,
    brandId: row.brand_id,
    name: row.name,
    url: row.url ?? undefined,
    format: isFeedFormat(row.format) ? row.format : 'auto',
    mapping,
    currency: row.currency,
    priceSwingThresholdPct: row.price_swing_threshold_pct,
    syncIntervalMinutes: row.sync_interval_minutes,
    enabled: row.enabled === 1,
    lastSyncAt: row.last_sync_at ?? undefined,
    lastSyncStatus: row.last_sync_status === 'planned' || row.last_sync_status === 'applied' || row.last_sync_status === 'failed'
      ? row.last_sync_status
      : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface RawSyncRunRow {
  id: string;
  brand_id: string;
  source_id: string;
  started_at: number;
  finished_at: number | null;
  status: string;
  dry_run: number;
  summary_json: string;
  held_swings_json: string;
  rejections_json: string | null;
  error: string | null;
}

/** Rejection evidence kept per sync run; the full plan stays available via a fresh dry-run. */
export const MAX_SYNC_RUN_REJECTIONS = 50;

function safeParseRejections(raw: string | null): CatalogSyncRun['rejections'] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecord).slice(0, MAX_SYNC_RUN_REJECTIONS).map((entry) => ({
      rowIndex: Number(entry.rowIndex) || 0,
      externalId: typeof entry.externalId === 'string' ? entry.externalId : undefined,
      reason: typeof entry.reason === 'string' ? entry.reason : 'rejected',
    }));
  } catch {
    return [];
  }
}

export function mapSyncRun(row: RawSyncRunRow): CatalogSyncRun {
  const empty: FeedPlan['summary'] = { added: 0, changed: 0, retired: 0, unchanged: 0, rejected: 0, swingsHeld: 0 };
  let summary = empty;
  try {
    const parsed: unknown = JSON.parse(row.summary_json);
    if (isRecord(parsed)) {
      summary = {
        added: Number(parsed.added) || 0,
        changed: Number(parsed.changed) || 0,
        retired: Number(parsed.retired) || 0,
        unchanged: Number(parsed.unchanged) || 0,
        rejected: Number(parsed.rejected) || 0,
        swingsHeld: Number(parsed.swingsHeld) || 0
      };
    }
  } catch { /* keep the empty summary */ }
  return {
    id: row.id,
    brandId: row.brand_id,
    sourceId: row.source_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
    status: row.status === 'applied' || row.status === 'failed' ? row.status : 'planned',
    dryRun: row.dry_run === 1,
    summary,
    heldSwings: safeParseStringArray(row.held_swings_json),
    rejections: safeParseRejections(row.rejections_json),
    error: row.error ?? undefined
  };
}
