import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';
import type { Context, Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import { CatalogFeedError, syncCatalogFeed } from './catalog-feed';
import { createStoreOrderFetcher, getStoreAdapter, intakeStoreWebhook, MAX_STORE_WEBHOOK_BYTES, processPendingStoreEvents, supportedStoreProviders } from './store-webhooks';
import { FETCHABLE_STORE_PROVIDERS, STORE_CREDENTIAL_KEY_ENV, sealStoreToken, validateStoreCredentialInput } from './store-credentials';
import {
  isFeedFormat,
  type FeedFieldMapping,
} from './types';
import type { SalesRoutesDeps } from './sales-routes';
import { withCancellationEntries } from './order-cancellation-store';

export const validBrand = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

function parseFeedMapping(raw: unknown): FeedFieldMapping | undefined {
  if (!isRecord(raw)) return undefined;
  const mapping: FeedFieldMapping = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'string' && val.trim()) {
      (mapping as Record<string, string>)[key] = val.trim().slice(0, 80);
    }
  }
  return mapping;
}

/**
 * #464: owner-only catalog feed sync, store connection, order and store webhook routes. Split out
 * of registerSalesRoutes for #270; it registers them at the same point, after the other sales routes.
 */
export function registerSalesFeedRoutes(app: Hono, deps: SalesRoutesDeps): void {
  // These surfaces include feed configuration and customer order details.
  // An open-local dashboard is not an owner session unless explicitly opted in.
  for (const path of ['/api/brands/:brandId/sales/catalog/feed/*', '/api/brands/:brandId/sales/catalog/sync-health',
    '/api/brands/:brandId/sales/catalog/sync-runs', '/api/brands/:brandId/sales/store/*',
    '/api/brands/:brandId/sales/orders', '/api/brands/:brandId/sales/orders/*']) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      return next();
    });
  }

  // --- #464: catalog feed sync -------------------------------------------

  app.get('/api/brands/:brandId/sales/catalog/feed/sources', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ sources: deps.catalog.listFeedSources(brandId) });
  });

  app.post('/api/brands/:brandId/sales/catalog/feed/sources', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: 'Feed source name is required' }, 400);
    }
    try {
      const source = deps.catalog.createFeedSource(brandId, {
        name: body.name,
        url: typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined,
        format: isFeedFormat(body.format) ? body.format : 'auto',
        mapping: parseFeedMapping(body.mapping),
        currency: typeof body.currency === 'string' ? body.currency : undefined,
        priceSwingThresholdPct: typeof body.priceSwingThresholdPct === 'number' ? body.priceSwingThresholdPct : undefined,
        syncIntervalMinutes: typeof body.syncIntervalMinutes === 'number' ? body.syncIntervalMinutes : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined
      });
      return c.json({ source }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Failed to create feed source' }, 400);
    }
  });

  app.put('/api/brands/:brandId/sales/catalog/feed/sources/:sourceId', async (c) => {
    const { brandId, sourceId } = c.req.param();
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid feed source payload' }, 400);
    try {
      const source = deps.catalog.updateFeedSource(brandId, sourceId, {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(body.url === null ? { url: undefined } : typeof body.url === 'string' ? { url: body.url } : {}),
        ...(isFeedFormat(body.format) ? { format: body.format } : {}),
        ...(body.mapping !== undefined ? { mapping: parseFeedMapping(body.mapping) ?? {} } : {}),
        ...(typeof body.currency === 'string' ? { currency: body.currency } : {}),
        ...(typeof body.priceSwingThresholdPct === 'number' ? { priceSwingThresholdPct: body.priceSwingThresholdPct } : {}),
        ...(typeof body.syncIntervalMinutes === 'number' ? { syncIntervalMinutes: body.syncIntervalMinutes } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {})
      });
      if (!source) return c.json({ error: 'Feed source not found' }, 404);
      return c.json({ source });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Failed to update feed source' }, 400);
    }
  });

  app.delete('/api/brands/:brandId/sales/catalog/feed/sources/:sourceId', (c) => {
    const { brandId, sourceId } = c.req.param();
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    if (!deps.catalog.deleteFeedSource(brandId, sourceId)) return c.json({ error: 'Feed source not found' }, 404);
    return c.json({ deleted: true, sourceId });
  });

  const feedSync = async (c: Context, dryRun: boolean) => {
    const brandId = c.req.param('brandId') ?? '';
    const sourceId = c.req.param('sourceId') ?? '';
    if (!validBrand(brandId) || !sourceId) return c.json({ error: 'Invalid brand or feed source' }, 400);
    let body: unknown;
    try {
      const raw = await readRequestBodyTextWithCap(c.req.raw, 12 * 1024 * 1024);
      body = raw ? JSON.parse(raw) : {};
    } catch (err) {
      return err instanceof MediaTooLargeError
        ? c.json({ error: 'Feed request too large' }, 413)
        : c.json({ error: 'Invalid feed request' }, 400);
    }
    const record = isRecord(body) ? body : {};
    const content = typeof record.content === 'string' ? record.content : undefined;
    const confirmSwings = Array.isArray(record.confirmSwings)
      ? record.confirmSwings.filter((value): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)).slice(0, 5000)
      : undefined;
    try {
      const result = await syncCatalogFeed(deps.catalog, brandId, sourceId, { content, dryRun, confirmSwings });
      return c.json({ plan: result.plan, applied: result.applied, heldSwings: result.heldSwings, run: result.run });
    } catch (err) {
      if (err instanceof CatalogFeedError) return c.json({ error: err.message }, 404);
      throw err;
    }
  };

  // Dry-run is the default posture: plan first, apply only on the owner's word.
  app.post('/api/brands/:brandId/sales/catalog/feed/sources/:sourceId/plan', (c) => feedSync(c, true));
  app.post('/api/brands/:brandId/sales/catalog/feed/sources/:sourceId/apply', (c) => feedSync(c, false));

  app.get('/api/brands/:brandId/sales/catalog/sync-health', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({
      health: deps.catalog.getSyncHealth(brandId),
      parkedOrders: deps.orders ? deps.orders.parkedOrderCount(brandId) : 0
    });
  });

  app.get('/api/brands/:brandId/sales/catalog/sync-runs', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const sourceId = c.req.query('sourceId') || undefined;
    return c.json({ runs: deps.catalog.listSyncRuns(brandId, sourceId, 20) });
  });

  // --- #464: store connections, orders, webhook intake --------------------

  if (deps.orders) {
    const orders = deps.orders;
    const fetchOrder = createStoreOrderFetcher({ orders, key: deps.storeCredentialKey, fetcher: deps.storeApiFetch });

    app.get('/api/brands/:brandId/sales/store/connections', (c) => {
      const brandId = c.req.param('brandId');
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      return c.json({ connections: orders.listStoreConnections(brandId), providers: supportedStoreProviders() });
    });

    app.post('/api/brands/:brandId/sales/store/connections', async (c) => {
      const brandId = c.req.param('brandId');
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      const body = await c.req.json().catch(() => null);
      if (!isRecord(body) || typeof body.provider !== 'string' || typeof body.secret !== 'string') {
        return c.json({ error: 'provider and secret are required' }, 400);
      }
      try {
        const connection = orders.createStoreConnection(brandId, body.provider, body.secret);
        return c.json({ connection, webhookPath: `/api/webhooks/store/${brandId}/${connection.provider}` }, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Failed to save store connection' }, 400);
      }
    });

    app.delete('/api/brands/:brandId/sales/store/connections/:provider', (c) => {
      const { brandId, provider } = c.req.param();
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      if (!orders.deleteStoreConnection(brandId, provider)) return c.json({ error: 'Store connection not found' }, 404);
      return c.json({ deleted: true, provider });
    });

    // #464: write-only store API credentials for id-only webhook feeds. The
    // token is sealed before storage and never returned; responses carry
    // only `apiCredentialsConfigured`.
    app.put('/api/brands/:brandId/sales/store/connections/:provider/api-credentials', async (c) => {
      const { brandId, provider } = c.req.param();
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      const slug = provider.trim().toLowerCase();
      if (!FETCHABLE_STORE_PROVIDERS.has(slug)) return c.json({ error: 'This store provider does not need API credentials', code: 'unsupported_provider' }, 400);
      if (!deps.storeCredentialKey) {
        return c.json({ error: `Set ${STORE_CREDENTIAL_KEY_ENV} on the server before saving store API credentials`, code: 'credential_store_unavailable' }, 503);
      }
      let credentials: { storeId: string; accessToken: string };
      try {
        credentials = validateStoreCredentialInput(await c.req.json().catch(() => null));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Invalid credentials', code: 'invalid_credentials' }, 400);
      }
      if (!orders.setStoreApiCredentials(brandId, slug, credentials.storeId, sealStoreToken(deps.storeCredentialKey, credentials.accessToken))) {
        return c.json({ error: 'Store connection not found' }, 404);
      }
      const connection = orders.listStoreConnections(brandId).find((item) => item.provider === slug);
      return c.json({ connection });
    });

    app.delete('/api/brands/:brandId/sales/store/connections/:provider/api-credentials', (c) => {
      const { brandId, provider } = c.req.param();
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      if (!orders.clearStoreApiCredentials(brandId, provider)) return c.json({ error: 'Store connection not found' }, 404);
      const connection = orders.listStoreConnections(brandId).find((item) => item.provider === provider.trim().toLowerCase());
      return c.json({ connection });
    });

    // #464 dashboard: delivery log + retry, metadata only (payloads stay in the store).
    app.get('/api/brands/:brandId/sales/store/events', (c) => {
      const brandId = c.req.param('brandId');
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      return c.json({
        events: orders.listStoreEvents(brandId, { provider: c.req.query('provider') || undefined, limit: 50 }),
        summary: orders.storeEventSummary(brandId)
      });
    });

    app.post('/api/brands/:brandId/sales/store/events/:eventId/retry', (c) => {
      const { brandId, eventId } = c.req.param();
      if (!validBrand(brandId) || !eventId) return c.json({ error: 'Invalid brand or event' }, 400);
      if (!orders.getStoreEvent(brandId, eventId)) return c.json({ error: 'Store event not found' }, 404);
      if (!orders.retryStoreEvent(brandId, eventId)) {
        return c.json({ error: 'Only a failed store event can be retried', retried: false }, 409);
      }
      void processPendingStoreEvents({ orders, pipeline: deps.pipeline, fetchOrder }).catch((err) => {
        logEvent('warn', 'store_webhook_drain_failed', { error: describeError(err) });
      });
      return c.json({ retried: true, eventId });
    });

    app.get('/api/brands/:brandId/sales/orders/:orderId/timeline', (c) => {
      const { brandId, orderId } = c.req.param();
      if (!validBrand(brandId) || !orderId) return c.json({ error: 'Invalid brand or order' }, 400);
      const timeline = orders.orderTimeline(brandId, orderId);
      if (!timeline) return c.json({ error: 'Order not found' }, 404);
      return c.json(withCancellationEntries(timeline, deps.cancellations?.forOrder(brandId, orderId) ?? null));
    });

    app.get('/api/brands/:brandId/sales/orders', (c) => {
      const brandId = c.req.param('brandId');
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      const parkedParam = c.req.query('parked');
      return c.json({
        orders: orders.listOrders(brandId, {
          chatId: c.req.query('chatId') || undefined,
          parked: parkedParam === '1' ? true : parkedParam === '0' ? false : undefined,
          limit: 100
        }),
        parkedCount: orders.parkedOrderCount(brandId)
      });
    });

    app.post('/api/brands/:brandId/sales/orders/:orderId/assign', async (c) => {
      const { brandId, orderId } = c.req.param();
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      const body = await c.req.json().catch(() => null);
      const target = isRecord(body)
        ? (typeof body.chatId === 'string' && body.chatId.trim() ? body.chatId : typeof body.phone === 'string' ? body.phone : '')
        : '';
      if (!target) return c.json({ error: 'chatId or phone is required' }, 400);
      try {
        const order = orders.assignOrderToChat(brandId, orderId, target);
        if (!order) return c.json({ error: 'Order not found' }, 404);
        return c.json({ order });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Failed to assign order' }, 400);
      }
    });

    // Signed store intake: raw-body HMAC, idempotent log, fast ack; order
    // processing drains asynchronously so the store never waits on us.
    app.post('/api/webhooks/store/:brandId/:provider', async (c) => {
      const { brandId, provider } = c.req.param();
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      let rawBody: string;
      try {
        rawBody = await readRequestBodyTextWithCap(c.req.raw, MAX_STORE_WEBHOOK_BYTES);
      } catch (err) {
        return err instanceof MediaTooLargeError
          ? c.json({ error: 'Webhook body too large' }, 413)
          : c.json({ error: 'Unable to read webhook body' }, 400);
      }
      const adapter = getStoreAdapter(provider);
      const signature = c.req.header(adapter.signatureHeader) ?? c.req.header('x-store-signature') ?? c.req.header('x-webhook-signature');
      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
      const result = intakeStoreWebhook({ orders }, { brandId, provider, rawBody, signature, headers });
      if (result.status !== 200) return c.json({ error: result.error ?? 'Webhook rejected' }, result.status);
      void processPendingStoreEvents({ orders, pipeline: deps.pipeline, fetchOrder }).catch((err) => {
        logEvent('warn', 'store_webhook_drain_failed', { error: describeError(err) });
      });
      if (result.ping) return c.json({ received: true, ping: true });
      return c.json({ received: true, duplicate: result.duplicate ?? false, eventId: result.eventId });
    });
  }
}
