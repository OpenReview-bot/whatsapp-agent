import type { MetaAnalyticsCache } from '../domain/meta-analytics-cache';
import { isRecord } from '../domain/sqlite-values';
import { explainFailedResponse } from './meta-cloud-errors';
import type { MetaCloudApiConfig } from './meta-cloud-types';
import { MEDIA_REQUEST_TIMEOUT_MS } from './meta-cloud-webhook';
import { explainMetaError, type MetaErrorExplanation } from './meta-error';

/**
 * Read-only Meta Cloud billed analytics client (#904):
 * pricing_analytics (cost by category/country), template_analytics (cost and
 * delivery by template, clamped to Meta's 90-day lookback), messaging analytics
 * (sent/delivered), and WABA billing currency (cached only when resolved from
 * Meta — fallback currency is deliberately never cached).
 */

export type PricingGranularity = 'HALF_HOUR' | 'DAILY' | 'MONTHLY';
export type MessagingGranularity = 'HALF_HOUR' | 'DAY' | 'MONTH';
export type TemplateGranularity = 'DAILY';

export const META_TEMPLATE_LOOKBACK_DAYS = 90;
export const DEFAULT_CURRENCY_FALLBACK = 'USD';
export const MAX_ANALYTICS_RANGE_DAYS = 366;

const DAY_SEC = 86_400;
const HALF_HOUR_MAX_SEC = 2 * DAY_SEC;
const DAILY_MAX_SEC = 90 * DAY_SEC;
const LOOKBACK_SEC = META_TEMPLATE_LOOKBACK_DAYS * DAY_SEC;
const CURRENCY_TTL_MS = 24 * 60 * 60_000;
const CURRENCY_CODE = /^[A-Z]{3}$/;
const MAX_TEMPLATE_PAGES = 10;
const TEMPLATE_LIMIT = 100;

export interface ResolvedGranularity {
  readonly requested?: PricingGranularity;
  readonly pricing: PricingGranularity;
  readonly messaging: MessagingGranularity;
  readonly template: TemplateGranularity;
  readonly adjusted: boolean;
  readonly note?: string;
}

export interface TemplateLookbackClamp {
  readonly clamped: boolean;
  readonly outsideWindow: boolean;
  readonly lookbackDays: number;
  readonly requestedStartSec: number;
  readonly effectiveStartSec: number;
  readonly note?: string;
}

export interface MetaBilledAnalyticsQuery {
  readonly startSec: number;
  readonly endSec: number;
  readonly granularity?: PricingGranularity;
  readonly refresh?: boolean;
}

export interface MetaAnalyticsUnavailable {
  readonly state: 'unavailable';
  readonly summary: string;
  readonly classification?: MetaErrorExplanation['classification'];
  readonly nextAction?: MetaErrorExplanation['nextAction'];
  readonly code?: number;
  readonly subcode?: number;
  readonly fbtraceId?: string;
  readonly reason?: 'missing_waba' | 'outside_lookback_window' | 'invalid_response';
}

export interface MetaCurrencyResult {
  readonly code: string;
  readonly source: 'meta' | 'fallback';
  readonly cached: boolean;
  readonly fallback: boolean;
  readonly fetchedAtMs?: number;
  readonly summary?: string;
  readonly codeError?: number;
  readonly fbtraceId?: string;
}

export interface PricingCategoryRow {
  readonly category: string;
  readonly volume: number;
  readonly cost: number;
}

export interface PricingCountryRow {
  readonly country: string;
  readonly volume: number;
  readonly cost: number;
}

export type MetaPricingSection =
  | {
    readonly state: 'ok';
    readonly cached: boolean;
    readonly fetchedAtMs: number;
    readonly expiresAtMs: number;
    readonly granularity: PricingGranularity;
    readonly totalCost: number;
    readonly totalVolume: number;
    readonly byCategory: PricingCategoryRow[];
    readonly byCountry: PricingCountryRow[];
  }
  | MetaAnalyticsUnavailable;

export interface TemplateAnalyticsRow {
  readonly templateId: string;
  readonly sent: number;
  readonly delivered: number;
  readonly read: number;
  readonly cost: number;
}

export type MetaTemplateSection =
  | {
    readonly state: 'ok';
    readonly cached: boolean;
    readonly fetchedAtMs: number;
    readonly expiresAtMs: number;
    readonly granularity: TemplateGranularity;
    readonly clamped: boolean;
    readonly lookbackDays: number;
    readonly requestedStartSec: number;
    readonly effectiveStartSec: number;
    readonly note?: string;
    readonly totalCost: number;
    readonly items: TemplateAnalyticsRow[];
  }
  | (MetaAnalyticsUnavailable & {
    readonly clamped: boolean;
    readonly lookbackDays: number;
    readonly requestedStartSec: number;
    readonly effectiveStartSec: number;
    readonly note?: string;
  });

export type MetaMessagingSection =
  | {
    readonly state: 'ok';
    readonly cached: boolean;
    readonly fetchedAtMs: number;
    readonly expiresAtMs: number;
    readonly granularity: MessagingGranularity;
    readonly sent: number;
    readonly delivered: number;
  }
  | MetaAnalyticsUnavailable;

export interface MetaBilledAnalyticsReport {
  readonly available: true;
  readonly range: { readonly startSec: number; readonly endSec: number };
  readonly granularity: ResolvedGranularity;
  readonly currency: MetaCurrencyResult;
  readonly pricing: MetaPricingSection;
  readonly templates: MetaTemplateSection;
  readonly messaging: MetaMessagingSection;
}

export function analyticsTtlMs(granularity: PricingGranularity | MessagingGranularity): number {
  if (granularity === 'HALF_HOUR') return 5 * 60_000;
  if (granularity === 'DAILY' || granularity === 'DAY') return 60 * 60_000;
  return 6 * 60 * 60_000;
}

function messagingGranularityFor(pricing: PricingGranularity): MessagingGranularity {
  if (pricing === 'HALF_HOUR') return 'HALF_HOUR';
  return pricing === 'DAILY' ? 'DAY' : 'MONTH';
}

function recommendedGranularity(spanSec: number): PricingGranularity {
  if (spanSec <= HALF_HOUR_MAX_SEC) return 'HALF_HOUR';
  return spanSec <= DAILY_MAX_SEC ? 'DAILY' : 'MONTHLY';
}

export function resolveAnalyticsGranularity(
  startSec: number,
  endSec: number,
  requested?: PricingGranularity,
): ResolvedGranularity {
  const spanSec = Math.max(0, endSec - startSec);
  const auto = recommendedGranularity(spanSec);
  if (!requested) {
    return { pricing: auto, messaging: messagingGranularityFor(auto), template: 'DAILY', adjusted: false };
  }
  const incompatibleHalfHour = requested === 'HALF_HOUR' && spanSec > HALF_HOUR_MAX_SEC;
  const incompatibleDaily = requested === 'DAILY' && spanSec > DAILY_MAX_SEC;
  if (incompatibleHalfHour || incompatibleDaily) {
    return {
      requested,
      pricing: auto,
      messaging: messagingGranularityFor(auto),
      template: 'DAILY',
      adjusted: true,
      note: `Requested ${requested} granularity exceeds Meta's limit for this range; adjusted to ${auto}.`,
    };
  }
  return {
    requested,
    pricing: requested,
    messaging: messagingGranularityFor(requested),
    template: 'DAILY',
    adjusted: false,
  };
}

function formatUtcDate(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

export function clampTemplateLookback(startSec: number, endSec: number, nowSec: number): TemplateLookbackClamp {
  const minAllowedSec = nowSec - LOOKBACK_SEC;
  if (endSec <= minAllowedSec) {
    return {
      clamped: true,
      outsideWindow: true,
      lookbackDays: META_TEMPLATE_LOOKBACK_DAYS,
      requestedStartSec: startSec,
      effectiveStartSec: minAllowedSec,
      note: `Template analytics lookback is limited to ${META_TEMPLATE_LOOKBACK_DAYS} days by Meta; the requested range ended before ${formatUtcDate(minAllowedSec)}.`,
    };
  }
  if (startSec < minAllowedSec) {
    return {
      clamped: true,
      outsideWindow: false,
      lookbackDays: META_TEMPLATE_LOOKBACK_DAYS,
      requestedStartSec: startSec,
      effectiveStartSec: minAllowedSec,
      note: `Template analytics lookback is limited to ${META_TEMPLATE_LOOKBACK_DAYS} days by Meta; start date adjusted from ${formatUtcDate(startSec)} to ${formatUtcDate(minAllowedSec)}.`,
    };
  }
  return {
    clamped: false,
    outsideWindow: false,
    lookbackDays: META_TEMPLATE_LOOKBACK_DAYS,
    requestedStartSec: startSec,
    effectiveStartSec: startSec,
  };
}

function finiteNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function unavailableFromExplanation(explanation: MetaErrorExplanation): MetaAnalyticsUnavailable {
  return {
    state: 'unavailable',
    summary: explanation.summary,
    classification: explanation.classification,
    nextAction: explanation.nextAction,
    ...(explanation.code !== undefined ? { code: explanation.code } : {}),
    ...(explanation.subcode !== undefined ? { subcode: explanation.subcode } : {}),
    ...(explanation.fbtraceId ? { fbtraceId: explanation.fbtraceId } : {}),
  };
}

function parsePricingPayload(raw: unknown): {
  totalCost: number;
  totalVolume: number;
  byCategory: PricingCategoryRow[];
  byCountry: PricingCountryRow[];
} | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.data)) return undefined;
  const categories = new Map<string, { volume: number; cost: number }>();
  const countries = new Map<string, { volume: number; cost: number }>();
  let totalCost = 0;
  let totalVolume = 0;
  for (const series of raw.data) {
    if (!isRecord(series) || !Array.isArray(series.data_points)) continue;
    for (const point of series.data_points) {
      if (!isRecord(point)) continue;
      const category = typeof point.pricing_category === 'string' && point.pricing_category.trim()
        ? point.pricing_category.trim().toUpperCase().slice(0, 64) : 'UNKNOWN';
      const country = typeof point.country === 'string' && point.country.trim()
        ? point.country.trim().toUpperCase().slice(0, 8) : 'XX';
      const volume = Math.max(0, Math.trunc(finiteNumber(point.volume)));
      const cost = Math.max(0, finiteNumber(point.cost));
      totalVolume += volume;
      totalCost += cost;
      const cat = categories.get(category) ?? { volume: 0, cost: 0 };
      categories.set(category, { volume: cat.volume + volume, cost: cat.cost + cost });
      const cty = countries.get(country) ?? { volume: 0, cost: 0 };
      countries.set(country, { volume: cty.volume + volume, cost: cty.cost + cost });
    }
  }
  const byCategory = [...categories.entries()]
    .map(([category, v]) => ({ category, volume: v.volume, cost: roundMoney(v.cost) }))
    .toSorted((a, b) => b.cost - a.cost || a.category.localeCompare(b.category));
  const byCountry = [...countries.entries()]
    .map(([country, v]) => ({ country, volume: v.volume, cost: roundMoney(v.cost) }))
    .toSorted((a, b) => b.cost - a.cost || a.country.localeCompare(b.country));
  return { totalCost: roundMoney(totalCost), totalVolume, byCategory, byCountry };
}

function parseMessagingPayload(raw: unknown): { sent: number; delivered: number } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.data_points)) return undefined;
  let sent = 0;
  let delivered = 0;
  for (const point of raw.data_points) {
    if (!isRecord(point)) continue;
    sent += Math.max(0, Math.trunc(finiteNumber(point.sent)));
    delivered += Math.max(0, Math.trunc(finiteNumber(point.delivered)));
  }
  return { sent, delivered };
}

function templatePointCost(rawCost: unknown): number {
  if (typeof rawCost === 'number' || typeof rawCost === 'string') return Math.max(0, finiteNumber(rawCost));
  if (!Array.isArray(rawCost)) return 0;
  for (const entry of rawCost) {
    if (isRecord(entry) && entry.type === 'amount_spent') return Math.max(0, finiteNumber(entry.value));
  }
  return 0;
}

function accumulateTemplateData(raw: unknown, into: Map<string, { sent: number; delivered: number; read: number; cost: number }>): boolean {
  if (!isRecord(raw) || !Array.isArray(raw.data)) return false;
  for (const series of raw.data) {
    if (!isRecord(series) || !Array.isArray(series.data_points)) continue;
    for (const point of series.data_points) {
      if (!isRecord(point)) continue;
      const templateId = typeof point.template_id === 'string' && point.template_id.trim()
        ? point.template_id.trim().slice(0, 128) : 'unknown';
      const prev = into.get(templateId) ?? { sent: 0, delivered: 0, read: 0, cost: 0 };
      into.set(templateId, {
        sent: prev.sent + Math.max(0, Math.trunc(finiteNumber(point.sent))),
        delivered: prev.delivered + Math.max(0, Math.trunc(finiteNumber(point.delivered))),
        read: prev.read + Math.max(0, Math.trunc(finiteNumber(point.read))),
        cost: prev.cost + templatePointCost(point.cost),
      });
    }
  }
  return true;
}

function readCachedPricing(raw: unknown): ReturnType<typeof parsePricingPayload> {
  if (!isRecord(raw) || typeof raw.totalCost !== 'number' || typeof raw.totalVolume !== 'number'
    || !Array.isArray(raw.byCategory) || !Array.isArray(raw.byCountry)) return undefined;
  return {
    totalCost: raw.totalCost,
    totalVolume: raw.totalVolume,
    byCategory: raw.byCategory.filter(isRecord).map((row) => ({
      category: typeof row.category === 'string' ? row.category : 'UNKNOWN',
      volume: finiteNumber(row.volume),
      cost: finiteNumber(row.cost),
    })),
    byCountry: raw.byCountry.filter(isRecord).map((row) => ({
      country: typeof row.country === 'string' ? row.country : 'XX',
      volume: finiteNumber(row.volume),
      cost: finiteNumber(row.cost),
    })),
  };
}

function readCachedMessaging(raw: unknown): { sent: number; delivered: number } | undefined {
  if (!isRecord(raw) || typeof raw.sent !== 'number' || typeof raw.delivered !== 'number') return undefined;
  return { sent: raw.sent, delivered: raw.delivered };
}

function readCachedTemplates(raw: unknown): { totalCost: number; items: TemplateAnalyticsRow[] } | undefined {
  if (!isRecord(raw) || typeof raw.totalCost !== 'number' || !Array.isArray(raw.items)) return undefined;
  return {
    totalCost: raw.totalCost,
    items: raw.items.filter(isRecord).map((row) => ({
      templateId: typeof row.templateId === 'string' ? row.templateId : 'unknown',
      sent: finiteNumber(row.sent),
      delivered: finiteNumber(row.delivered),
      read: finiteNumber(row.read),
      cost: finiteNumber(row.cost),
    })),
  };
}

export class MetaAnalyticsClient {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: {
    config: Pick<MetaCloudApiConfig, 'graphVersion' | 'accessToken' | 'businessAccountId'>;
    cache: MetaAnalyticsCache;
    fetch?: typeof fetch;
    now?: () => number;
  }) {
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private async graphGet(path: string, params: URLSearchParams): Promise<
    { ok: true; data: unknown } | { ok: false; error: MetaAnalyticsUnavailable }
  > {
    const { graphVersion, accessToken } = this.options.config;
    const url = `https://graph.facebook.com/${graphVersion}/${path}?${params}`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: unavailableFromExplanation(explainMetaError({ httpStatus: 0 })) };
    }
    if (!response.ok) {
      return { ok: false, error: unavailableFromExplanation(await explainFailedResponse(response)) };
    }
    try {
      return { ok: true, data: await response.json() };
    } catch {
      return {
        ok: false,
        error: { state: 'unavailable', reason: 'invalid_response', summary: 'Meta analytics returned an unreadable response.' },
      };
    }
  }

  async resolveBillingCurrency(wabaId: string, refresh = false): Promise<MetaCurrencyResult> {
    const nowMs = this.now();
    if (!refresh) {
      const cached = this.options.cache.get(wabaId, 'currency', 'currency', nowMs);
      if (cached && isRecord(cached.payload) && typeof cached.payload.code === 'string' && CURRENCY_CODE.test(cached.payload.code)) {
        return { code: cached.payload.code, source: 'meta', cached: true, fallback: false, fetchedAtMs: cached.fetchedAtMs };
      }
    }
    const params = new URLSearchParams({ fields: 'currency' });
    const result = await this.graphGet(encodeURIComponent(wabaId), params);
    if (result.ok && isRecord(result.data) && typeof result.data.currency === 'string') {
      const code = result.data.currency.trim().toUpperCase();
      if (CURRENCY_CODE.test(code)) {
        this.options.cache.set(wabaId, 'currency', 'currency', { code }, null, nowMs, nowMs + CURRENCY_TTL_MS);
        return { code, source: 'meta', cached: false, fallback: false, fetchedAtMs: nowMs };
      }
    }
    // Deliberately never cache the fallback currency: a transient error must
    // never pin an incorrect currency across subsequent requests.
    return {
      code: DEFAULT_CURRENCY_FALLBACK,
      source: 'fallback',
      cached: false,
      fallback: true,
      summary: result.ok
        ? 'Meta did not report a valid billing currency; using uncached fallback.'
        : result.error.summary,
      ...(!result.ok && result.error.code !== undefined ? { codeError: result.error.code } : {}),
      ...(!result.ok && result.error.fbtraceId ? { fbtraceId: result.error.fbtraceId } : {}),
    };
  }

  private async fetchPricingAndMessaging(
    wabaId: string,
    query: MetaBilledAnalyticsQuery,
    granularity: ResolvedGranularity,
  ): Promise<{ pricing: MetaPricingSection; messaging: MetaMessagingSection }> {
    const nowMs = this.now();
    const pricingKey = `${query.startSec}:${query.endSec}:${granularity.pricing}`;
    const messagingKey = `${query.startSec}:${query.endSec}:${granularity.messaging}`;
    const cachedPricingEntry = query.refresh ? undefined : this.options.cache.get(wabaId, 'pricing', pricingKey, nowMs);
    const cachedMessagingEntry = query.refresh ? undefined : this.options.cache.get(wabaId, 'messaging', messagingKey, nowMs);
    const cachedPricing = cachedPricingEntry ? readCachedPricing(cachedPricingEntry.payload) : undefined;
    const cachedMessaging = cachedMessagingEntry ? readCachedMessaging(cachedMessagingEntry.payload) : undefined;
    if (cachedPricing && cachedMessaging && cachedPricingEntry && cachedMessagingEntry) {
      return {
        pricing: {
          state: 'ok', cached: true, fetchedAtMs: cachedPricingEntry.fetchedAtMs,
          expiresAtMs: cachedPricingEntry.expiresAtMs, granularity: granularity.pricing, ...cachedPricing,
        },
        messaging: {
          state: 'ok', cached: true, fetchedAtMs: cachedMessagingEntry.fetchedAtMs,
          expiresAtMs: cachedMessagingEntry.expiresAtMs, granularity: granularity.messaging, ...cachedMessaging,
        },
      };
    }

    const fields =
      `pricing_analytics.start(${query.startSec}).end(${query.endSec}).granularity(${granularity.pricing}).dimensions(["PRICING_CATEGORY","COUNTRY"]),` +
      `analytics.start(${query.startSec}).end(${query.endSec}).granularity(${granularity.messaging})`;
    const result = await this.graphGet(encodeURIComponent(wabaId), new URLSearchParams({ fields }));
    if (!result.ok) {
      return { pricing: result.error, messaging: result.error };
    }
    const root = isRecord(result.data) ? result.data : {};
    const parsedPricing = parsePricingPayload(root.pricing_analytics);
    const parsedMessaging = parseMessagingPayload(root.analytics);
    const pricingExpires = nowMs + analyticsTtlMs(granularity.pricing);
    const messagingExpires = nowMs + analyticsTtlMs(granularity.messaging);
    if (parsedPricing) {
      this.options.cache.set(wabaId, 'pricing', pricingKey, parsedPricing, granularity.pricing, nowMs, pricingExpires);
    }
    if (parsedMessaging) {
      this.options.cache.set(wabaId, 'messaging', messagingKey, parsedMessaging, granularity.messaging, nowMs, messagingExpires);
    }
    return {
      pricing: parsedPricing
        ? { state: 'ok', cached: false, fetchedAtMs: nowMs, expiresAtMs: pricingExpires, granularity: granularity.pricing, ...parsedPricing }
        : { state: 'unavailable', reason: 'invalid_response', summary: 'Meta pricing_analytics returned no readable data.' },
      messaging: parsedMessaging
        ? { state: 'ok', cached: false, fetchedAtMs: nowMs, expiresAtMs: messagingExpires, granularity: granularity.messaging, ...parsedMessaging }
        : { state: 'unavailable', reason: 'invalid_response', summary: 'Meta messaging analytics returned no readable data.' },
    };
  }

  private async fetchTemplateAnalytics(
    wabaId: string,
    endSec: number,
    clamp: TemplateLookbackClamp,
    refresh: boolean,
  ): Promise<MetaTemplateSection> {
    const clampMeta = {
      clamped: clamp.clamped,
      lookbackDays: clamp.lookbackDays,
      requestedStartSec: clamp.requestedStartSec,
      effectiveStartSec: clamp.effectiveStartSec,
      ...(clamp.note ? { note: clamp.note } : {}),
    };
    if (clamp.outsideWindow) {
      return {
        state: 'unavailable',
        reason: 'outside_lookback_window',
        summary: clamp.note ?? `Template analytics lookback is limited to ${META_TEMPLATE_LOOKBACK_DAYS} days by Meta.`,
        ...clampMeta,
      };
    }
    const nowMs = this.now();
    const cacheKey = `${clamp.effectiveStartSec}:${endSec}:DAILY`;
    if (!refresh) {
      const entry = this.options.cache.get(wabaId, 'template', cacheKey, nowMs);
      const cached = entry ? readCachedTemplates(entry.payload) : undefined;
      if (entry && cached) {
        return {
          state: 'ok', cached: true, fetchedAtMs: entry.fetchedAtMs, expiresAtMs: entry.expiresAtMs,
          granularity: 'DAILY', ...clampMeta, ...cached,
        };
      }
    }

    const byTemplate = new Map<string, { sent: number; delivered: number; read: number; cost: number }>();
    let after: string | undefined;
    for (let page = 0; page < MAX_TEMPLATE_PAGES; page++) {
      const params = new URLSearchParams({
        start: String(clamp.effectiveStartSec),
        end: String(endSec),
        granularity: 'DAILY',
        limit: String(TEMPLATE_LIMIT),
      });
      if (after) params.set('after', after);
      const result = await this.graphGet(`${encodeURIComponent(wabaId)}/template_analytics`, params);
      if (!result.ok) return { ...result.error, ...clampMeta };
      if (!accumulateTemplateData(result.data, byTemplate)) {
        return {
          state: 'unavailable', reason: 'invalid_response',
          summary: 'Meta template_analytics returned no readable data.', ...clampMeta,
        };
      }
      const root = isRecord(result.data) ? result.data : {};
      const paging = isRecord(root.paging) ? root.paging : undefined;
      const cursors = paging && isRecord(paging.cursors) ? paging.cursors : undefined;
      const nextCursor = cursors && typeof cursors.after === 'string' && cursors.after.length <= 512 ? cursors.after : undefined;
      if (!nextCursor) break;
      after = nextCursor;
    }

    const items = [...byTemplate.entries()]
      .map(([templateId, v]) => ({ templateId, sent: v.sent, delivered: v.delivered, read: v.read, cost: roundMoney(v.cost) }))
      .toSorted((a, b) => b.cost - a.cost || a.templateId.localeCompare(b.templateId));
    const totalCost = roundMoney(items.reduce((sum, item) => sum + item.cost, 0));
    const payload = { totalCost, items };
    const expiresAtMs = nowMs + analyticsTtlMs('DAILY');
    this.options.cache.set(wabaId, 'template', cacheKey, payload, 'DAILY', nowMs, expiresAtMs);
    return {
      state: 'ok', cached: false, fetchedAtMs: nowMs, expiresAtMs, granularity: 'DAILY',
      ...clampMeta, ...payload,
    };
  }

  async fetchBilledAnalytics(query: MetaBilledAnalyticsQuery): Promise<MetaBilledAnalyticsReport> {
    const nowSec = Math.floor(this.now() / 1000);
    const granularity = resolveAnalyticsGranularity(query.startSec, query.endSec, query.granularity);
    const clamp = clampTemplateLookback(query.startSec, query.endSec, nowSec);
    const wabaId = this.options.config.businessAccountId?.trim() ?? '';
    if (!wabaId) {
      const missing: MetaAnalyticsUnavailable = {
        state: 'unavailable',
        reason: 'missing_waba',
        summary: 'Meta billed analytics require META_CLOUD_BUSINESS_ACCOUNT_ID.',
      };
      return {
        available: true,
        range: { startSec: query.startSec, endSec: query.endSec },
        granularity,
        currency: {
          code: DEFAULT_CURRENCY_FALLBACK, source: 'fallback', cached: false, fallback: true,
          summary: missing.summary,
        },
        pricing: missing,
        templates: {
          ...missing, clamped: clamp.clamped, lookbackDays: clamp.lookbackDays,
          requestedStartSec: clamp.requestedStartSec, effectiveStartSec: clamp.effectiveStartSec,
          ...(clamp.note ? { note: clamp.note } : {}),
        },
        messaging: missing,
      };
    }

    const [currency, core, templates] = await Promise.all([
      this.resolveBillingCurrency(wabaId, query.refresh === true),
      this.fetchPricingAndMessaging(wabaId, query, granularity),
      this.fetchTemplateAnalytics(wabaId, query.endSec, clamp, query.refresh === true),
    ]);
    return {
      available: true,
      range: { startSec: query.startSec, endSec: query.endSec },
      granularity,
      currency,
      pricing: core.pricing,
      templates,
      messaging: core.messaging,
    };
  }
}
