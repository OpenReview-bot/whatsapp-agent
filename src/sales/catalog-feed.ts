import { createHash } from 'node:crypto';
/**
 * #464: catalog feed sync — the external catalog as source of truth.
 *
 * DeskcommCRM inspiration: a feed (URL, pasted content, or items) is planned
 * before it is applied (dry-run by default), field mapping adapts merchant
 * shapes, a round is capped at 5,000 items, removed items are retired
 * (active=false) and never deleted, and a saved source re-runs on schedule.
 * Prices the agent quotes then come from synced truth instead of hand-typed
 * rows that drift until the claim guard (FL-062) has to police them.
 */
import type { SalesCatalogStore } from './catalog-store';
import { sanitizeCatalogImageUrls } from './catalog-store';
import {
  type CatalogFeedSource,
  type CatalogItem,
  type CatalogSyncRun,
  type FeedCanonicalField,
  type FeedFieldMapping,
  type FeedFormat,
  type FeedPlan,
  type FeedPlanChange,
  type FeedRowRejection,
  type FeedRowWarning,
} from './types';
import { isRecord } from '../mcp/records';
import { guardedFetch, readBodyCapped, type DnsLookup } from '../security/ssrf-guard';
import { describeError, logEvent } from '../observability/safe-log';

export const MAX_FEED_ITEMS = 5000;
export const MAX_FEED_BYTES = 10 * 1024 * 1024;
/** A synced row older than this is stale: its price stops being claim evidence. */
export const STALE_FEED_MS = 24 * 3_600_000;

export interface FeedCandidateItem extends CatalogItem {
  externalId: string;
}

export interface ParsedCatalogFeed {
  items: FeedCandidateItem[];
  rejections: FeedRowRejection[];
  warnings: FeedRowWarning[];
  totalRows: number;
}

export class CatalogFeedError extends Error {}

/** Staleness of a catalog row: manual rows never go stale; synced rows age from syncedAt. */
export function catalogItemStaleness(
  item: CatalogItem,
  now: number = Date.now(),
  staleAfterMs: number = STALE_FEED_MS
): { stale: boolean; ageMs?: number } {
  if (!item.source || item.source === 'manual') return { stale: false };
  if (item.syncedAt === undefined) return { stale: true };
  const ageMs = now - item.syncedAt;
  return { stale: ageMs > staleAfterMs, ageMs };
}

// --- Field resolution -----------------------------------------------------

const FIELD_ALIASES: Record<FeedCanonicalField, string[]> = {
  externalId: ['external_id', 'externalid', 'id', 'g:id', 'product_id', 'item_id'],
  sku: ['sku', 'g:mpn', 'mpn', 'code'],
  name: ['name', 'title', 'g:title', 'product_name'],
  category: ['category', 'g:product_type', 'product_type', 'type'],
  price: ['price', 'g:price', 'price_cents', 'amount', 'sale_price'],
  compareAtPrice: ['compare_at_price', 'compareatprice', 'anchor_price', 'list_price', 'was_price'],
  currency: ['currency', 'g:currency', 'curr'],
  stock: ['stock', 'stock_count', 'inventory', 'quantity', 'qty', 'g:quantity', 'availability', 'g:availability', 'in_stock'],
  benefits: ['benefits', 'description', 'g:description', 'features'],
  imageUrls: ['imageurls', 'image_urls', 'images', 'image', 'image_url', 'g:image_link', 'image_link', 'photos'],
  active: ['active', 'enabled', 'published', 'status'],
  presentationText: ['presentation_text', 'presentationtext', 'presentation', 'voice_script'],
};

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** Reads one canonical field from a raw row, honoring the mapping first, then aliases. */
function readField(
  row: Record<string, unknown>,
  field: FeedCanonicalField,
  mapping: FeedFieldMapping
): { value: unknown; key?: string } {
  const byNormalized = new Map<string, { key: string; value: unknown }>();
  for (const [key, value] of Object.entries(row)) {
    byNormalized.set(normalizeKey(key), { key, value });
  }
  const mapped = mapping[field];
  if (mapped) {
    const hit = byNormalized.get(normalizeKey(mapped));
    if (hit) return { value: hit.value, key: hit.key };
  }
  for (const alias of FIELD_ALIASES[field]) {
    const hit = byNormalized.get(normalizeKey(alias));
    if (hit) return { value: hit.value, key: hit.key };
  }
  return { value: undefined };
}

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/**
 * Parses a feed price into minor units. Accepts numbers and strings like
 * "1,299.50", "1299", "2500.00 EGP". A field literally named *_cents (or a
 * mapping pointing at one) is already minor units. Returns null on garbage.
 */
export function parseFeedPriceToCents(value: unknown, fieldKey?: string): number | null {
  const isCentsField = fieldKey ? /(^|_)cents$/i.test(fieldKey.trim()) : false;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return isCentsField ? Math.round(value) : Math.round(value * 100);
  }
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[^\d.,-]/g, '').replace(/,(?=\d{3}(\D|$))/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.') return null;
  const normalized = cleaned.includes(',') && !cleaned.includes('.')
    ? cleaned.replace(',', '.')
    : cleaned.replace(/,/g, '');
  const major = Number(normalized);
  if (!Number.isFinite(major) || major < 0 || major > 1e12) return null;
  return isCentsField ? Math.round(major) : Math.round(major * 100);
}

function parseFeedCurrency(value: unknown, priceValue: unknown): string | undefined {
  const explicit = asText(value)?.toUpperCase().slice(0, 8);
  if (explicit && /^[A-Z]{3,8}$/.test(explicit)) return explicit;
  if (typeof priceValue === 'string') {
    const match = /\b([A-Za-z]{3})\b/.exec(priceValue);
    if (match?.[1]) return match[1].toUpperCase();
  }
  return undefined;
}

function parseFeedStock(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (/^-?\d+$/.test(text)) return Math.max(0, Number.parseInt(text, 10));
  if (text === 'in stock' || text === 'in_stock' || text === 'available' || text === 'instock') return 1;
  if (text === 'out of stock' || text === 'out_of_stock' || text === 'unavailable' || text === 'sold out') return 0;
  return null;
}

function parseFeedActive(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    return !['false', '0', 'inactive', 'disabled', 'draft', 'archived', 'retired'].includes(text);
  }
  return true;
}

function parseFeedImages(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') {
    return value.split(/[|;]/).map((v) => v.trim()).filter(Boolean);
  }
  if (isRecord(value) && typeof value.url === 'string') return [value.url];
  return [];
}

function parseFeedBenefits(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string').map((v) => v.trim().slice(0, 200)).filter(Boolean).slice(0, 12);
  }
  if (typeof value === 'string') {
    const parts = value.split(/[|;\n]/).map((v) => v.trim().slice(0, 200)).filter(Boolean);
    return parts.length ? parts.slice(0, 12) : [];
  }
  return [];
}

function sanitizeSku(raw: string): string {
  return raw.trim().replace(/\s+/g, '-').slice(0, 64);
}

function rowToCandidate(
  row: Record<string, unknown>,
  rowIndex: number,
  mapping: FeedFieldMapping,
  sourceCurrency: string,
  seenExternalIds: Set<string>,
  rejections: FeedRowRejection[],
  warnings: FeedRowWarning[]
): FeedCandidateItem | null {
  const reject = (reason: string, externalId?: string): null => {
    rejections.push({ rowIndex, externalId, reason });
    return null;
  };

  const externalRaw = asText(readField(row, 'externalId', mapping).value);
  const skuRaw = asText(readField(row, 'sku', mapping).value);
  const externalId = (externalRaw ?? skuRaw)?.trim().slice(0, 128);
  if (!externalId) return reject('missing_external_id: row has no id/sku to sync against');
  if (seenExternalIds.has(externalId)) return reject(`duplicate_external_id: ${externalId} appears more than once`, externalId);
  seenExternalIds.add(externalId);

  const name = asText(readField(row, 'name', mapping).value)?.slice(0, 160);
  if (!name) return reject('missing_name', externalId);

  const priceField = readField(row, 'price', mapping);
  const priceCents = parseFeedPriceToCents(priceField.value, priceField.key);
  if (priceCents === null) return reject('invalid_price', externalId);

  const rowCurrency = parseFeedCurrency(readField(row, 'currency', mapping).value, priceField.value);
  if (rowCurrency && rowCurrency !== sourceCurrency) {
    return reject(`currency_mismatch: row is ${rowCurrency}, feed source is ${sourceCurrency}`, externalId);
  }

  const stockCount = parseFeedStock(readField(row, 'stock', mapping).value);
  if (stockCount === null) return reject('invalid_stock', externalId);

  const compareField = readField(row, 'compareAtPrice', mapping);
  const anchorPriceCents = compareField.value === undefined
    ? undefined
    : parseFeedPriceToCents(compareField.value, compareField.key) ?? undefined;

  const rawImages = parseFeedImages(readField(row, 'imageUrls', mapping).value);
  const { urls: imageUrls, dropped } = sanitizeCatalogImageUrls(rawImages);
  for (const droppedUrl of dropped) {
    warnings.push({ rowIndex, externalId, reason: `photo_url_dropped: ${droppedUrl.slice(0, 120)}` });
  }

  const presentationText = asText(readField(row, 'presentationText', mapping).value)?.slice(0, 1000);
  const active = parseFeedActive(readField(row, 'active', mapping).value);

  return {
    sku: sanitizeSku(skuRaw ?? externalId),
    externalId,
    name,
    category: asText(readField(row, 'category', mapping).value)?.slice(0, 80) || 'general',
    priceCents,
    currency: sourceCurrency,
    stockCount,
    benefits: parseFeedBenefits(readField(row, 'benefits', mapping).value),
    anchorPriceCents: anchorPriceCents && anchorPriceCents > priceCents ? anchorPriceCents : undefined,
    imageUrls: imageUrls.length ? imageUrls : undefined,
    presentationText,
    active,
  };
}

// --- Format parsers ---------------------------------------------------------

function parseJsonRows(content: string): Array<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new CatalogFeedError('Feed content is not valid JSON');
  }
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed)
      ? (['items', 'products', 'data', 'catalog'].map((k) => parsed[k]).find(Array.isArray) as unknown[] | undefined)
      : undefined;
  if (!list) throw new CatalogFeedError('JSON feed must be an array or carry an items/products array');
  return list.map((entry) => (isRecord(entry) ? entry : {}));
}

/** Full CSV reader: quoted cells, embedded commas/newlines, CRLF. Header row required. */
export function parseCsvRows(content: string): Array<Record<string, unknown>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const text = content.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  if (rows.length < 1) throw new CatalogFeedError('CSV feed is empty');
  const headers = (rows[0] ?? []).map((h) => h.trim());
  if (!headers.some(Boolean)) throw new CatalogFeedError('CSV feed has no header row');
  return rows.slice(1).map((cells) => {
    const record: Record<string, unknown> = {};
    headers.forEach((header, idx) => {
      if (header) record[header] = (cells[idx] ?? '').trim();
    });
    return record;
  });
}

function decodeXmlText(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/**
 * Bounded XML product-feed reader (RSS/Google Merchant, generic <product>).
 * DOCTYPE/ENTITY declarations are refused outright: feeds are data, and an
 * entity-expansion payload must never reach the catalog.
 */
export function parseXmlRows(content: string): Array<Record<string, unknown>> {
  if (/<!DOCTYPE|<!ENTITY/i.test(content)) {
    throw new CatalogFeedError('XML feed declares DOCTYPE/ENTITY, which is refused');
  }
  const itemTag = ['item', 'product', 'entry'].find((tag) => new RegExp(`<${tag}[\\s>]`, 'i').test(content));
  if (!itemTag) throw new CatalogFeedError('XML feed has no item/product/entry elements');
  const blocks = [...content.matchAll(new RegExp(`<${itemTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${itemTag}>`, 'gi'))];
  return blocks.map((block) => {
    const record: Record<string, unknown> = {};
    const inner = block[1] ?? '';
    for (const field of inner.matchAll(/<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
      const tag = field[1] ?? '';
      if (!tag) continue;
      const value = decodeXmlText(field[2] ?? '');
      if (!value) continue;
      const existing = record[tag];
      record[tag] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
    }
    return record;
  });
}

function detectFormat(content: string, contentType?: string): Exclude<FeedFormat, 'auto'> {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('json')) return 'json';
  if (type.includes('xml')) return 'xml';
  if (type.includes('csv')) return 'csv';
  const head = content.trimStart().slice(0, 64);
  if (head.startsWith('<')) return 'xml';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  return 'csv';
}

/**
 * Parses feed content into validated candidate items. Row-level problems
 * reject the row with a reason; structural problems (bad JSON, XXE) throw so
 * the sync applies nothing.
 */
export function parseCatalogFeed(
  content: string,
  options: { format?: FeedFormat; mapping?: FeedFieldMapping; currency: string; contentType?: string }
): ParsedCatalogFeed {
  if (typeof content !== 'string' || !content.trim()) throw new CatalogFeedError('Feed content is empty');
  if (Buffer.byteLength(content, 'utf8') > MAX_FEED_BYTES) throw new CatalogFeedError('Feed content exceeds the size limit');
  const format = !options.format || options.format === 'auto' ? detectFormat(content, options.contentType) : options.format;
  const mapping = options.mapping ?? {};
  const currency = (options.currency || 'EGP').trim().toUpperCase().slice(0, 8);
  const rows = format === 'json' ? parseJsonRows(content) : format === 'csv' ? parseCsvRows(content) : parseXmlRows(content);

  const items: FeedCandidateItem[] = [];
  const rejections: FeedRowRejection[] = [];
  const warnings: FeedRowWarning[] = [];
  const seen = new Set<string>();
  rows.forEach((row, rowIndex) => {
    if (items.length + rejections.length >= MAX_FEED_ITEMS && items.length >= MAX_FEED_ITEMS) {
      rejections.push({ rowIndex, reason: `feed_too_large: round capped at ${MAX_FEED_ITEMS} items` });
      return;
    }
    if (rowIndex >= MAX_FEED_ITEMS) {
      rejections.push({ rowIndex, reason: `feed_too_large: round capped at ${MAX_FEED_ITEMS} items` });
      return;
    }
    const candidate = rowToCandidate(row, rowIndex, mapping, currency, seen, rejections, warnings);
    if (candidate) items.push(candidate);
  });
  return { items, rejections, warnings, totalRows: rows.length };
}

// --- Planning ---------------------------------------------------------------

function sameItem(a: CatalogItem, b: FeedCandidateItem): boolean {
  return a.name === b.name &&
    a.category === b.category &&
    a.priceCents === b.priceCents &&
    a.currency === b.currency &&
    a.stockCount === b.stockCount &&
    (a.anchorPriceCents ?? undefined) === (b.anchorPriceCents ?? undefined) &&
    JSON.stringify(a.benefits ?? []) === JSON.stringify(b.benefits ?? []) &&
    JSON.stringify(a.imageUrls ?? []) === JSON.stringify(b.imageUrls ?? []) &&
    (a.presentationText ?? undefined) === (b.presentationText ?? undefined) &&
    (a.active !== false) === (b.active !== false);
}

/**
 * Diffs parsed feed rows against the rows this source owns. Matching is by
 * externalId (falling back to SKU). Items the feed no longer lists retire;
 * rows marked inactive retire too. Manual and other sources' rows are never
 * touched. Price moves beyond the source threshold are swing-held.
 */
export function buildFeedPlan(
  catalog: SalesCatalogStore,
  brandId: string,
  source: CatalogFeedSource,
  parsed: ParsedCatalogFeed,
  now: number = Date.now()
): FeedPlan {
  const owned = catalog.listItemsByFeedSource(brandId, source.id);
  const byExternal = new Map<string, CatalogItem>();
  for (const item of owned) {
    if (item.externalId) byExternal.set(item.externalId, item);
    else byExternal.set(item.sku, item);
  }
  const changes: FeedPlanChange[] = [];
  const seenSkus = new Set<string>();
  const rejections = [...parsed.rejections];

  for (const [rowIndex, candidate] of parsed.items.entries()) {
    const existing = byExternal.get(candidate.externalId);
    const sku = existing?.sku ?? candidate.sku;
    const occupied = catalog.getItemIncludingRetired(brandId, sku);
    if ((!existing && occupied) || seenSkus.has(sku)) {
      rejections.push({ rowIndex, externalId: candidate.externalId, reason: 'sku_collision' });
      continue;
    }
    seenSkus.add(sku);
    if (candidate.active === false) {
      if (existing && existing.active !== false) {
        changes.push({
          sku, externalId: candidate.externalId, kind: 'retired',
          before: { priceCents: existing.priceCents, stockCount: existing.stockCount, name: existing.name },
        });
      } else if (!existing) {
        // An inactive row we never carried: nothing to retire, nothing to add.
        changes.push({ sku, externalId: candidate.externalId, kind: 'unchanged' });
      } else {
        changes.push({ sku, externalId: candidate.externalId, kind: 'unchanged' });
      }
      continue;
    }
    if (!existing) {
      changes.push({ sku, externalId: candidate.externalId, kind: 'added', after: { ...candidate, sku } });
      continue;
    }
    if (existing.active !== false && sameItem(existing, candidate)) {
      changes.push({ sku, externalId: candidate.externalId, kind: 'unchanged' });
      continue;
    }
    const swingPct = existing.priceCents > 0
      ? Math.abs(candidate.priceCents - existing.priceCents) / existing.priceCents * 100
      : candidate.priceCents > 0 ? null : 0;
    const swingHeld = swingPct === null ? true : swingPct > source.priceSwingThresholdPct;
    changes.push({
      sku,
      externalId: candidate.externalId,
      kind: 'changed',
      before: { priceCents: existing.priceCents, stockCount: existing.stockCount, name: existing.name },
      after: { ...candidate, sku },
      priceSwingPct: swingPct === null ? null : Math.round(swingPct * 10) / 10,
      swingHeld,
      ...(swingHeld ? { confirmationId: createHash('sha256').update(JSON.stringify([
        brandId, source.id, sku, candidate.externalId, existing.priceCents, candidate.priceCents, candidate.currency
      ])).digest('hex') } : {})
    });
  }

  for (const item of owned) {
    if (item.active === false) continue;
    if (parsed.totalRows > 0 && rejections.length === 0 && !seenSkus.has(item.sku)) {
      changes.push({
        sku: item.sku,
        externalId: item.externalId ?? item.sku,
        kind: 'retired',
        before: { priceCents: item.priceCents, stockCount: item.stockCount, name: item.name },
      });
    }
  }

  const summary = {
    added: changes.filter((c) => c.kind === 'added').length,
    changed: changes.filter((c) => c.kind === 'changed').length,
    retired: changes.filter((c) => c.kind === 'retired').length,
    unchanged: changes.filter((c) => c.kind === 'unchanged').length,
    rejected: rejections.length,
    swingsHeld: changes.filter((c) => c.swingHeld).length,
  };
  return {
    brandId,
    sourceId: source.id,
    generatedAt: now,
    totalRows: parsed.totalRows,
    changes,
    rejections,
    warnings: parsed.warnings,
    summary,
  };
}

// --- Fetch + sync -----------------------------------------------------------

export interface FeedFetchDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookup;
  timeoutMs?: number;
}

/** Fetches a remote feed through the SSRF guard (pinned, redirect-checked, size-capped). */
export async function fetchCatalogFeed(
  url: string,
  deps: FeedFetchDeps = {}
): Promise<{ content: string; contentType?: string }> {
  const result = await guardedFetch(url, { method: 'GET', headers: { accept: 'application/json, text/csv, application/xml, text/xml, */*' } }, {
    surface: 'catalog-feed',
    // A merchant feed is a public URL by definition; never inherit the
    // test-environment private allowance for this surface.
    allowPrivate: false,
    redirectPolicy: 'media',
    timeoutMs: deps.timeoutMs ?? 15_000,
    fetchImpl: deps.fetchImpl,
    lookupImpl: deps.lookupImpl,
  });
  if (!result.ok) throw new CatalogFeedError(`Feed fetch blocked: ${result.message}`);
  if (result.status < 200 || result.status >= 300) {
    throw new CatalogFeedError(`Feed fetch failed with HTTP ${result.status}`);
  }
  const body = await readBodyCapped(result.body, MAX_FEED_BYTES);
  return { content: body.toString('utf8'), contentType: result.headers.get('content-type') ?? undefined };
}

export interface FeedSyncResult {
  plan: FeedPlan;
  applied: boolean;
  heldSwings: string[];
  run: CatalogSyncRun;
}

const EMPTY_SUMMARY: FeedPlan['summary'] = { added: 0, changed: 0, retired: 0, unchanged: 0, rejected: 0, swingsHeld: 0 };

/**
 * Runs one sync round for a saved source. Dry-run is the default: the plan
 * is computed and recorded, nothing is written. A fetch or parse failure
 * records a failed run and applies nothing — a broken feed can never
 * half-update quoted prices.
 */
export async function syncCatalogFeed(
  catalog: SalesCatalogStore,
  brandId: string,
  sourceId: string,
  options: {
    content?: string;
    dryRun?: boolean;
    confirmSwings?: string[];
    fetchImpl?: typeof fetch;
    lookupImpl?: DnsLookup;
    now?: number;
  } = {}
): Promise<FeedSyncResult> {
  const source = catalog.getFeedSource(brandId, sourceId);
  if (!source) throw new CatalogFeedError('Feed source not found');
  const dryRun = options.dryRun !== false;
  const startedAt = options.now ?? Date.now();

  let plan: FeedPlan;
  try {
    let content = options.content;
    let contentType: string | undefined;
    if (content === undefined) {
      if (!source.url) throw new CatalogFeedError('Feed source has no URL and no content was provided');
      const fetched = await fetchCatalogFeed(source.url, { fetchImpl: options.fetchImpl, lookupImpl: options.lookupImpl });
      content = fetched.content;
      contentType = fetched.contentType;
    }
    const parsed = parseCatalogFeed(content, {
      format: source.format,
      mapping: source.mapping,
      currency: source.currency,
      contentType,
    });
    if (JSON.stringify(catalog.getFeedSource(brandId, sourceId)) !== JSON.stringify(source)) {
      throw new CatalogFeedError('Feed source changed during synchronization; regenerate the plan');
    }
    plan = buildFeedPlan(catalog, brandId, source, parsed, startedAt);
  } catch (error) {
    const run = catalog.recordSyncRun({
      brandId, sourceId, startedAt, finishedAt: Date.now(),
      status: 'failed', dryRun, summary: EMPTY_SUMMARY, heldSwings: [],
      error: error instanceof Error ? error.message.slice(0, 300) : 'feed sync failed',
    });
    logEvent('warn', 'catalog_feed_sync_failed', { sourceId, error: describeError(error) });
    return {
      plan: { brandId, sourceId, generatedAt: startedAt, totalRows: 0, changes: [], rejections: [], warnings: [], summary: EMPTY_SUMMARY },
      applied: false,
      heldSwings: [],
      run,
    };
  }

  if (dryRun) {
    const run = catalog.recordSyncRun({
      brandId, sourceId, startedAt, finishedAt: Date.now(),
      status: 'planned', dryRun: true, summary: plan.summary,
      heldSwings: plan.changes.filter((c) => c.swingHeld).map((c) => c.sku),
    });
    return { plan, applied: false, heldSwings: run.heldSwings, run };
  }

  const { heldSwings } = catalog.applyFeedPlan(brandId, plan, { confirmSwings: options.confirmSwings, now: startedAt });
  const run = catalog.recordSyncRun({
    brandId, sourceId, startedAt, finishedAt: Date.now(),
    status: 'applied', dryRun: false, summary: plan.summary, heldSwings,
  });
  return { plan, applied: true, heldSwings, run };
}

/**
 * Scheduled re-sync: every due source applies its feed with swings held for
 * the owner (a schedule never confirms a price swing by itself).
 */
export async function runDueCatalogFeedSyncs(
  catalog: SalesCatalogStore,
  deps: FeedFetchDeps = {},
  now: number = Date.now()
): Promise<FeedSyncResult[]> {
  const results: FeedSyncResult[] = [];
  for (const source of catalog.listDueFeedSources(now)) {
    results.push(await syncCatalogFeed(catalog, source.brandId, source.id, {
      dryRun: false,
      fetchImpl: deps.fetchImpl,
      lookupImpl: deps.lookupImpl,
      now,
    }));
  }
  return results;
}
