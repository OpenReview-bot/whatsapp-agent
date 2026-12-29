import type { Context, Hono } from 'hono';
import {
  MAX_ANALYTICS_RANGE_DAYS,
  type MetaBilledAnalyticsQuery,
  type MetaBilledAnalyticsReport,
  type PricingGranularity,
} from '../transport/meta-analytics';

/**
 * Read-only Meta billed analytics route (#904), kept in its own sibling module
 * so api.ts stays minimal. Gated to Meta Cloud installs and verified owners.
 */

export interface MetaAnalyticsRouteDeps {
  transportMode?: 'baileys' | 'meta-cloud';
  metaBilledAnalytics?: (query: MetaBilledAnalyticsQuery) => Promise<MetaBilledAnalyticsReport>;
}

const DEFAULT_RANGE_DAYS = 30;
const DAY_SEC = 86_400;
const VALID_GRANULARITIES: readonly PricingGranularity[] = ['HALF_HOUR', 'DAILY', 'MONTHLY'];

function parseTimestampSec(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (/^\d{10}$/.test(trimmed)) return Number(trimmed);
  if (/^\d{13}$/.test(trimmed)) return Math.floor(Number(trimmed) / 1000);
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const ms = Date.parse(trimmed.length === 10 ? `${trimmed}T00:00:00Z` : trimmed);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  return undefined;
}

export function registerMetaAnalyticsRoutes(
  app: Hono,
  deps: MetaAnalyticsRouteDeps,
  context: { isVerifiedDashboardOwner: (c: Context) => boolean },
): void {
  app.get('/api/meta/analytics/billed', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    if (!context.isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Owner authentication required' }, 401);
    }
    if (deps.transportMode !== 'meta-cloud' || !deps.metaBilledAnalytics) {
      return c.json({
        available: false,
        reason: 'requires_meta_cloud',
        summary: 'Meta billed analytics are only available on Meta Cloud API installs.',
      });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const startRaw = c.req.query('start');
    const endRaw = c.req.query('end');
    const endSec = endRaw === undefined ? nowSec : parseTimestampSec(endRaw);
    const startSec = startRaw === undefined ? (endSec ?? nowSec) - DEFAULT_RANGE_DAYS * DAY_SEC : parseTimestampSec(startRaw);
    if (startSec === undefined || endSec === undefined) {
      return c.json({ error: 'start and end must be ISO dates or unix timestamps' }, 400);
    }
    if (startSec >= endSec) {
      return c.json({ error: 'start must be earlier than end' }, 400);
    }
    if (endSec - startSec > MAX_ANALYTICS_RANGE_DAYS * DAY_SEC) {
      return c.json({ error: `Range cannot exceed ${MAX_ANALYTICS_RANGE_DAYS} days` }, 400);
    }

    const granularityRaw = c.req.query('granularity')?.trim().toUpperCase();
    const granularity = granularityRaw === undefined
      ? undefined
      : VALID_GRANULARITIES.find((candidate) => candidate === granularityRaw);
    if (granularityRaw !== undefined && !granularity) {
      return c.json({ error: `granularity must be one of ${VALID_GRANULARITIES.join(', ')}` }, 400);
    }

    const refreshParam = c.req.query('refresh');
    const refresh = refreshParam === '1' || refreshParam === 'true';
    const report = await deps.metaBilledAnalytics({ startSec, endSec, granularity, refresh });
    return c.json(report);
  });
}
