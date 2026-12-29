import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  DEFAULT_CURRENCY_FALLBACK,
  META_TEMPLATE_LOOKBACK_DAYS,
  MetaAnalyticsClient,
  analyticsTtlMs,
  clampTemplateLookback,
  resolveAnalyticsGranularity,
} from '../src/transport/meta-analytics';
import { MetaAnalyticsCache } from '../src/domain/meta-analytics-cache';
import { registerMetaAnalyticsRoutes } from '../src/server/meta-analytics-routes';
import { capabilityMatrix, resolveRuntimeProfile } from '../src/runtime-profile';
import { supportsFeature, transportCapabilities } from '../src/transport/capabilities';
import type { MetaCloudApiConfig } from '../src/transport/meta-cloud-types';

const DAY_SEC = 86_400;
const BASE_NOW_MS = Date.UTC(2026, 11, 26, 12, 0, 0);
const BASE_NOW_SEC = Math.floor(BASE_NOW_MS / 1000);

const testConfig: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId: '12345098765',
  businessAccountId: 'waba-100',
  accessToken: ['test', 'analytics', 'token'].join('-'),
  appSecret: ['test', 'analytics', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'analytics', 'verify'].join('-'),
};

function makeFakeFetch(
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>
) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const reqInit = init ?? {};
    calls.push({ url, init: reqInit });
    return handler(url, reqInit);
  };
  return {
    fetcher: Object.assign(fetcher, { preconnect: () => { throw new Error('Unexpected preconnect'); } }),
    calls,
  };
}

function makeCache(): MetaAnalyticsCache {
  return new MetaAnalyticsCache(new Database(':memory:'));
}

function makeClient(options: {
  fetcher: typeof fetch;
  cache?: MetaAnalyticsCache;
  now?: () => number;
  config?: MetaCloudApiConfig;
}) {
  return new MetaAnalyticsClient({
    config: options.config ?? testConfig,
    cache: options.cache ?? makeCache(),
    fetch: options.fetcher,
    now: options.now ?? (() => BASE_NOW_MS),
  });
}

describe('granularity auto-adjustment (#904)', () => {
  test('selects HALF_HOUR for ranges <= 2 days', () => {
    const result = resolveAnalyticsGranularity(BASE_NOW_SEC - 2 * DAY_SEC, BASE_NOW_SEC);
    expect(result.pricing).toBe('HALF_HOUR');
    expect(result.messaging).toBe('HALF_HOUR');
    expect(result.template).toBe('DAILY');
    expect(result.adjusted).toBe(false);
  });

  test('selects DAILY/DAY for ranges between 2 and 90 days', () => {
    const result = resolveAnalyticsGranularity(BASE_NOW_SEC - 30 * DAY_SEC, BASE_NOW_SEC);
    expect(result.pricing).toBe('DAILY');
    expect(result.messaging).toBe('DAY');
    expect(result.template).toBe('DAILY');
    expect(result.adjusted).toBe(false);
  });

  test('selects MONTHLY/MONTH for ranges > 90 days', () => {
    const result = resolveAnalyticsGranularity(BASE_NOW_SEC - 120 * DAY_SEC, BASE_NOW_SEC);
    expect(result.pricing).toBe('MONTHLY');
    expect(result.messaging).toBe('MONTH');
    expect(result.template).toBe('DAILY');
    expect(result.adjusted).toBe(false);
  });

  test('auto-adjusts explicit HALF_HOUR down to DAILY/MONTHLY when range exceeds Meta limit', () => {
    const tenDays = resolveAnalyticsGranularity(BASE_NOW_SEC - 10 * DAY_SEC, BASE_NOW_SEC, 'HALF_HOUR');
    expect(tenDays.pricing).toBe('DAILY');
    expect(tenDays.messaging).toBe('DAY');
    expect(tenDays.adjusted).toBe(true);
    expect(tenDays.note).toMatch(/HALF_HOUR/);

    const longRange = resolveAnalyticsGranularity(BASE_NOW_SEC - 120 * DAY_SEC, BASE_NOW_SEC, 'DAILY');
    expect(longRange.pricing).toBe('MONTHLY');
    expect(longRange.messaging).toBe('MONTH');
    expect(longRange.adjusted).toBe(true);
    expect(longRange.note).toMatch(/DAILY/);
  });

  test('TTL scales by granularity', () => {
    expect(analyticsTtlMs('HALF_HOUR')).toBe(5 * 60_000);
    expect(analyticsTtlMs('DAILY')).toBe(60 * 60_000);
    expect(analyticsTtlMs('DAY')).toBe(60 * 60_000);
    expect(analyticsTtlMs('MONTHLY')).toBe(6 * 60 * 60_000);
    expect(analyticsTtlMs('MONTH')).toBe(6 * 60 * 60_000);
  });
});

describe('template 90-day lookback clamping (#904)', () => {
  test('leaves ranges within 90 days unclamped', () => {
    const start = BASE_NOW_SEC - 30 * DAY_SEC;
    const clamped = clampTemplateLookback(start, BASE_NOW_SEC, BASE_NOW_SEC);
    expect(clamped.clamped).toBe(false);
    expect(clamped.outsideWindow).toBe(false);
    expect(clamped.effectiveStartSec).toBe(start);
    expect(clamped.lookbackDays).toBe(META_TEMPLATE_LOOKBACK_DAYS);
  });

  test('clamps start older than 90 days and explains the adjustment', () => {
    const start = BASE_NOW_SEC - 120 * DAY_SEC;
    const clamped = clampTemplateLookback(start, BASE_NOW_SEC, BASE_NOW_SEC);
    expect(clamped.clamped).toBe(true);
    expect(clamped.outsideWindow).toBe(false);
    expect(clamped.effectiveStartSec).toBe(BASE_NOW_SEC - 90 * DAY_SEC);
    expect(clamped.note).toContain('90 days');
  });

  test('marks ranges wholly older than 90 days as outsideWindow without hitting Meta', async () => {
    const { fetcher, calls } = makeFakeFetch((url) => {
      if (url.searchParams.get('fields') === 'currency') return Response.json({ currency: 'USD' });
      return Response.json({ pricing_analytics: { data: [{ data_points: [] }] }, analytics: { data_points: [] } });
    });
    const report = await makeClient({ fetcher }).fetchBilledAnalytics({
      startSec: BASE_NOW_SEC - 150 * DAY_SEC,
      endSec: BASE_NOW_SEC - 100 * DAY_SEC,
    });
    expect(calls.some((c) => c.url.pathname.endsWith('/template_analytics'))).toBe(false);
    expect(report.templates.state).toBe('unavailable');
    if (report.templates.state === 'unavailable') {
      expect(report.templates.reason).toBe('outside_lookback_window');
      expect(report.templates.clamped).toBe(true);
      expect(report.templates.note).toContain('90 days');
    }
  });
});

describe('Meta billed analytics client & SQLite caching (#904)', () => {
  test('aggregates cost by category, country, template and messaging totals via read-only GET calls', async () => {
    const { fetcher, calls } = makeFakeFetch((url) => {
      if (url.searchParams.get('fields') === 'currency') {
        return Response.json({ currency: 'EUR' });
      }
      if (url.pathname.endsWith('/template_analytics')) {
        return Response.json({
          data: [{
            data_points: [
              { template_id: 'tpl-1', sent: 120, delivered: 110, read: 80, cost: [{ type: 'amount_spent', value: 12.5 }] },
              { template_id: 'tpl-2', sent: 50, delivered: 48, read: 30, cost: [{ type: 'amount_spent', value: 4.25 }] },
            ],
          }],
        });
      }
      if (url.searchParams.get('fields')?.includes('pricing_analytics')) {
        return Response.json({
          pricing_analytics: {
            data: [{
              data_points: [
                { pricing_category: 'MARKETING', country: 'EG', volume: 100, cost: 10.5 },
                { pricing_category: 'UTILITY', country: 'EG', volume: 40, cost: 1.5 },
                { pricing_category: 'MARKETING', country: 'SA', volume: 20, cost: 4.75 },
              ],
            }],
          },
          analytics: {
            data_points: [
              { start: BASE_NOW_SEC - 2 * DAY_SEC, end: BASE_NOW_SEC - DAY_SEC, sent: 90, delivered: 85 },
              { start: BASE_NOW_SEC - DAY_SEC, end: BASE_NOW_SEC, sent: 80, delivered: 73 },
            ],
          },
        });
      }
      return Response.json({ error: { message: 'unexpected' } }, { status: 404 });
    });

    const report = await makeClient({ fetcher }).fetchBilledAnalytics({
      startSec: BASE_NOW_SEC - 14 * DAY_SEC,
      endSec: BASE_NOW_SEC,
    });

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.init.method).toBe('GET');
      expect(call.init.redirect).toBe('error');
      expect(call.url.origin).toBe('https://graph.facebook.com');
    }

    expect(report.currency).toEqual({ code: 'EUR', source: 'meta', cached: false, fallback: false, fetchedAtMs: BASE_NOW_MS });
    expect(report.granularity.pricing).toBe('DAILY');
    expect(report.pricing.state).toBe('ok');
    if (report.pricing.state === 'ok') {
      expect(report.pricing.totalCost).toBeCloseTo(16.75, 4);
      expect(report.pricing.totalVolume).toBe(160);
      expect(report.pricing.byCategory).toEqual([
        { category: 'MARKETING', volume: 120, cost: 15.25 },
        { category: 'UTILITY', volume: 40, cost: 1.5 },
      ]);
      expect(report.pricing.byCountry).toEqual([
        { country: 'EG', volume: 140, cost: 12 },
        { country: 'SA', volume: 20, cost: 4.75 },
      ]);
    }
    expect(report.templates.state).toBe('ok');
    if (report.templates.state === 'ok') {
      expect(report.templates.totalCost).toBeCloseTo(16.75, 4);
      expect(report.templates.items).toHaveLength(2);
      expect(report.templates.items[0]?.templateId).toBe('tpl-1');
    }
    expect(report.messaging.state).toBe('ok');
    if (report.messaging.state === 'ok') {
      expect(report.messaging.sent).toBe(170);
      expect(report.messaging.delivered).toBe(158);
    }
  });

  test('caches successful responses in SQLite by granularity TTL and refetches after expiry', async () => {
    let nowMs = BASE_NOW_MS;
    let fetches = 0;
    const cache = makeCache();
    const { fetcher } = makeFakeFetch((url) => {
      fetches++;
      if (url.searchParams.get('fields') === 'currency') return Response.json({ currency: 'EGP' });
      if (url.pathname.endsWith('/template_analytics')) {
        return Response.json({ data: [{ data_points: [{ template_id: 't1', sent: 10, delivered: 9, read: 5, cost: [{ type: 'amount_spent', value: 2 }] }] }] });
      }
      return Response.json({
        pricing_analytics: { data: [{ data_points: [{ pricing_category: 'UTILITY', country: 'EG', volume: 10, cost: 2 }] }] },
        analytics: { data_points: [{ sent: 10, delivered: 9 }] },
      });
    });

    const client = makeClient({ fetcher, cache, now: () => nowMs });
    const range = { startSec: BASE_NOW_SEC - 7 * DAY_SEC, endSec: BASE_NOW_SEC };

    const first = await client.fetchBilledAnalytics(range);
    expect(first.currency.cached).toBe(false);
    expect(first.pricing.state === 'ok' && first.pricing.cached).toBe(false);
    const fetchesAfterFirst = fetches;

    nowMs += 30 * 60_000;
    const second = await client.fetchBilledAnalytics(range);
    expect(fetches).toBe(fetchesAfterFirst);
    expect(second.currency.cached).toBe(true);
    expect(second.pricing.state === 'ok' && second.pricing.cached).toBe(true);

    nowMs += 31 * 60_000;
    const third = await client.fetchBilledAnalytics(range);
    expect(fetches).toBeGreaterThan(fetchesAfterFirst);
    expect(third.currency.cached).toBe(true);
    expect(third.pricing.state === 'ok' && third.pricing.cached).toBe(false);
  });

  test('NEVER caches currency fallback so transient failures cannot pin wrong currency', async () => {
    let failCurrency = true;
    let currencyCalls = 0;
    const cache = makeCache();
    const { fetcher } = makeFakeFetch((url) => {
      if (url.searchParams.get('fields') === 'currency') {
        currencyCalls++;
        if (failCurrency) {
          return Response.json({ error: { code: 2, message: 'temporary outage', fbtrace_id: 'trace-1' } }, { status: 500 });
        }
        return Response.json({ currency: 'GBP' });
      }
      if (url.pathname.endsWith('/template_analytics')) {
        return Response.json({ data: [{ data_points: [] }] });
      }
      return Response.json({
        pricing_analytics: { data: [{ data_points: [] }] },
        analytics: { data_points: [] },
      });
    });

    const client = makeClient({ fetcher, cache });
    const range = { startSec: BASE_NOW_SEC - 7 * DAY_SEC, endSec: BASE_NOW_SEC };

    const first = await client.fetchBilledAnalytics(range);
    expect(first.currency.code).toBe(DEFAULT_CURRENCY_FALLBACK);
    expect(first.currency.source).toBe('fallback');
    expect(first.currency.fallback).toBe(true);
    expect(first.currency.cached).toBe(false);
    expect(cache.get('waba-100', 'currency', 'currency', BASE_NOW_MS)).toBeUndefined();

    failCurrency = false;
    const second = await client.fetchBilledAnalytics(range);
    expect(currencyCalls).toBe(2);
    expect(second.currency.code).toBe('GBP');
    expect(second.currency.source).toBe('meta');
    expect(second.currency.fallback).toBe(false);
    expect(second.currency.cached).toBe(false);

    const third = await client.fetchBilledAnalytics(range);
    expect(currencyCalls).toBe(2);
    expect(third.currency.code).toBe('GBP');
    expect(third.currency.cached).toBe(true);
  });

  test('returns honest unavailable states (never silent zero) on transient failure and does not cache failures', async () => {
    let failPricing = true;
    const cache = makeCache();
    const { fetcher } = makeFakeFetch((url) => {
      if (url.searchParams.get('fields') === 'currency') return Response.json({ currency: 'USD' });
      if (url.pathname.endsWith('/template_analytics')) {
        return Response.json({ error: { code: 190, message: 'secret-token-should-not-leak', fbtrace_id: 'trace-tpl' } }, { status: 401 });
      }
      if (failPricing) {
        return Response.json({ error: { code: 2, message: 'secret-raw-body', fbtrace_id: 'trace-price' } }, { status: 503 });
      }
      return Response.json({
        pricing_analytics: { data: [{ data_points: [{ pricing_category: 'SERVICE', country: 'US', volume: 5, cost: 0.25 }] }] },
        analytics: { data_points: [{ sent: 5, delivered: 5 }] },
      });
    });

    const client = makeClient({ fetcher, cache });
    const range = { startSec: BASE_NOW_SEC - 7 * DAY_SEC, endSec: BASE_NOW_SEC };

    const first = await client.fetchBilledAnalytics(range);
    expect(first.pricing.state).toBe('unavailable');
    expect(first.messaging.state).toBe('unavailable');
    expect(first.templates.state).toBe('unavailable');
    if (first.pricing.state === 'unavailable') {
      expect(first.pricing.fbtraceId).toBe('trace-price');
      expect(first.pricing.summary).not.toContain('secret-raw-body');
    }
    if (first.templates.state === 'unavailable') {
      expect(first.templates.fbtraceId).toBe('trace-tpl');
      expect(first.templates.summary).not.toContain('secret-token-should-not-leak');
    }

    failPricing = false;
    const second = await client.fetchBilledAnalytics(range);
    expect(second.pricing.state).toBe('ok');
    expect(second.messaging.state).toBe('ok');
  });

  test('fails honestly without network calls when businessAccountId is missing', async () => {
    const { fetcher, calls } = makeFakeFetch(() => Response.json({}));
    const client = makeClient({
      fetcher,
      config: { ...testConfig, businessAccountId: '' },
    });
    const report = await client.fetchBilledAnalytics({
      startSec: BASE_NOW_SEC - 7 * DAY_SEC,
      endSec: BASE_NOW_SEC,
    });
    expect(calls).toHaveLength(0);
    expect(report.pricing.state).toBe('unavailable');
    expect(report.templates.state).toBe('unavailable');
    expect(report.messaging.state).toBe('unavailable');
    expect(report.currency.fallback).toBe(true);
  });

  test('account isolation: cached analytics for WABA A are never served to WABA B', () => {
    const cache = makeCache();
    cache.set('waba-A', 'currency', 'currency', { code: 'EUR' }, null, BASE_NOW_MS, BASE_NOW_MS + 60_000);
    expect(cache.get('waba-A', 'currency', 'currency', BASE_NOW_MS)?.payload).toEqual({ code: 'EUR' });
    expect(cache.get('waba-B', 'currency', 'currency', BASE_NOW_MS)).toBeUndefined();
  });
});

describe('billed analytics routes & capability gate (#904)', () => {
  test('capability matrix reports billed-analytics on meta-cloud only', () => {
    const profile = resolveRuntimeProfile('FULL');
    expect(supportsFeature(transportCapabilities('meta-cloud'), 'billed-analytics')).toBe(true);
    expect(supportsFeature(transportCapabilities('baileys'), 'billed-analytics')).toBe(false);
    expect(capabilityMatrix(profile, 'meta-cloud').find((r) => r.capability === 'feature:billed-analytics')?.enabled).toBe(true);
    expect(capabilityMatrix(profile, 'baileys').find((r) => r.capability === 'feature:billed-analytics')?.enabled).toBe(false);
  });

  test('baileys install returns capability-gated unavailable response without calling Meta', async () => {
    const app = new Hono();
    let called = false;
    registerMetaAnalyticsRoutes(app, {
      transportMode: 'baileys',
      metaBilledAnalytics: async () => {
        called = true;
        throw new Error('should not be called');
      },
    }, { isVerifiedDashboardOwner: () => true });

    const res = await app.request('/api/meta/analytics/billed');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ available: false, reason: 'requires_meta_cloud' });
    expect(called).toBe(false);
  });

  test('rejects unauthenticated requests when dashboard owner check fails', async () => {
    const app = new Hono();
    registerMetaAnalyticsRoutes(app, {
      transportMode: 'meta-cloud',
      metaBilledAnalytics: async () => { throw new Error('should not be called'); },
    }, { isVerifiedDashboardOwner: () => false });

    const res = await app.request('/api/meta/analytics/billed');
    expect(res.status).toBe(401);
  });

  test('validates query range and forwards valid request to client', async () => {
    const app = new Hono();
    const { fetcher } = makeFakeFetch((url) => {
      if (url.searchParams.get('fields') === 'currency') return Response.json({ currency: 'USD' });
      if (url.pathname.endsWith('/template_analytics')) return Response.json({ data: [{ data_points: [] }] });
      return Response.json({
        pricing_analytics: { data: [{ data_points: [] }] },
        analytics: { data_points: [] },
      });
    });
    const client = makeClient({ fetcher });
    registerMetaAnalyticsRoutes(app, {
      transportMode: 'meta-cloud',
      metaBilledAnalytics: (query) => client.fetchBilledAnalytics(query),
    }, { isVerifiedDashboardOwner: () => true });

    const bad = await app.request('/api/meta/analytics/billed?start=2026-12-20&end=2026-12-10');
    expect(bad.status).toBe(400);

    const tooWide = await app.request('/api/meta/analytics/billed?start=2024-01-01&end=2026-12-01');
    expect(tooWide.status).toBe(400);

    const ok = await app.request('/api/meta/analytics/billed?start=2026-12-01&end=2026-12-20');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    const body = await ok.json();
    expect(body.available).toBe(true);
    expect(body.currency.code).toBe('USD');
  });
});
