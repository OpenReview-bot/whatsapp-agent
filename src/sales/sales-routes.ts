import type { Context, Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import type { SalesCatalogStore } from './catalog-store';
import { CatalogFeedError, syncCatalogFeed } from './catalog-feed';
import type { SalesOrdersStore } from './orders-store';
import { InvalidSalesConfigError, type SalesPipelineStore } from './pipeline-store';
import type { SalesAgent } from './sales-agent';
import { getStoreAdapter, intakeStoreWebhook, MAX_STORE_WEBHOOK_BYTES, processPendingStoreEvents } from './store-webhooks';
import {
  isFeedFormat,
  isSalesDialect,
  isSalesPersonaStyle,
  type CatalogItem,
  type FeedFieldMapping,
  type SalesPlaybookConfig
} from './types';

const validBrand = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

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

export function registerSalesRoutes(
  app: Hono,
  deps: {
    catalog: SalesCatalogStore;
    pipeline: SalesPipelineStore;
    salesAgent?: SalesAgent;
    /** #464: store orders + webhook intake; absent in runtimes without the orders store. */
    orders?: SalesOrdersStore;
  }
): void {
  app.get('/api/brands/:brandId/sales/config', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ config: deps.pipeline.getConfig(brandId) });
  });

  app.put('/api/brands/:brandId/sales/config', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw)) {
      return c.json({ error: 'Invalid sales config payload' }, 400);
    }
    const patch: Partial<Omit<SalesPlaybookConfig, 'brandId' | 'updatedAt'>> = {};
    if (typeof raw.enabled === 'boolean') patch.enabled = raw.enabled;
    if (isSalesPersonaStyle(raw.personaStyle)) patch.personaStyle = raw.personaStyle;
    if (isSalesDialect(raw.dialect)) patch.dialect = raw.dialect;
    if (typeof raw.maxDiscountPct === 'number' && Number.isFinite(raw.maxDiscountPct)) {
      patch.maxDiscountPct = raw.maxDiscountPct;
    }
    if (typeof raw.requireApprovalAboveCents === 'number' && Number.isFinite(raw.requireApprovalAboveCents)) {
      patch.requireApprovalAboveCents = raw.requireApprovalAboveCents;
    }
    if (typeof raw.autoFollowUpHours === 'number' && Number.isFinite(raw.autoFollowUpHours)) {
      patch.autoFollowUpHours = raw.autoFollowUpHours;
    }
    if (raw.followUpTemplate !== undefined) {
      if (typeof raw.followUpTemplate !== 'string') return c.json({ error: 'followUpTemplate must be a string' }, 400);
      patch.followUpTemplate = raw.followUpTemplate;
    }
    if (typeof raw.valueProposition === 'string' && raw.valueProposition.trim().length <= 500) {
      patch.valueProposition = raw.valueProposition.trim();
    }
    if (typeof raw.guaranteeStatement === 'string' && raw.guaranteeStatement.trim().length <= 500) {
      patch.guaranteeStatement = raw.guaranteeStatement.trim();
    }
    try {
      return c.json({ config: deps.pipeline.saveConfig(brandId, patch) });
    } catch (error) {
      if (error instanceof InvalidSalesConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.get('/api/brands/:brandId/sales/catalog', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const q = c.req.query('q');
    const items = q ? deps.catalog.searchItems(brandId, q, 50) : deps.catalog.listItems(brandId, 100);
    return c.json({ items });
  });

  app.post('/api/brands/:brandId/sales/catalog', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const body = await c.req.json().catch(() => null);
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof body.sku !== 'string' ||
      !body.sku.trim() ||
      body.sku.length > 64 ||
      typeof body.name !== 'string' ||
      !body.name.trim() ||
      body.name.length > 160 ||
      !Number.isSafeInteger(body.priceCents) ||
      body.priceCents < 0 ||
      !Number.isSafeInteger(body.stockCount) ||
      body.stockCount < 0
    ) {
      return c.json({ error: 'Invalid catalog item' }, 400);
    }

    const item: CatalogItem = {
      sku: body.sku.trim(),
      name: body.name.trim(),
      category: typeof body.category === 'string' && body.category.trim() ? body.category.trim().slice(0, 80) : 'general',
      priceCents: body.priceCents,
      currency: typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim().slice(0, 8) : 'EGP',
      stockCount: body.stockCount,
      benefits: Array.isArray(body.benefits)
        ? body.benefits.filter((b: unknown): b is string => typeof b === 'string').slice(0, 12)
        : [],
      anchorPriceCents: Number.isSafeInteger(body.anchorPriceCents) && body.anchorPriceCents >= 0
        ? body.anchorPriceCents
        : undefined,
      externalId: typeof body.externalId === 'string' && body.externalId.trim()
        ? body.externalId.trim().slice(0, 128)
        : undefined,
      imageUrls: Array.isArray(body.imageUrls)
        ? body.imageUrls.filter((u: unknown): u is string => typeof u === 'string')
        : undefined,
      presentationText: typeof body.presentationText === 'string'
        ? body.presentationText.trim().slice(0, 1000)
        : undefined
    };

    try {
      const saved = deps.catalog.upsertItem(brandId, item);
      return c.json({ item: saved }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Failed to save catalog item' }, 400);
    }
  });

  app.delete('/api/brands/:brandId/sales/catalog/:sku', (c) => {
    const { brandId, sku } = c.req.param();
    if (!validBrand(brandId) || !sku || sku.length > 64) {
      return c.json({ error: 'Invalid catalog identity' }, 400);
    }
    if (!deps.catalog.deleteItem(brandId, sku)) {
      return c.json({ error: 'Catalog item not found' }, 404);
    }
    return c.json({ deleted: true, sku });
  });

  app.get('/api/brands/:brandId/sales/pipeline', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({
      deals: deps.pipeline.listPipeline(brandId, 100),
      metrics: deps.pipeline.getMetrics(brandId)
    });
  });

  app.post('/api/brands/:brandId/sales/simulate', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    if (!deps.salesAgent) return c.json({ error: 'Sales agent model is not configured' }, 503);
    const body = await c.req.json().catch(() => null);
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof body.text !== 'string' ||
      !body.text.trim() ||
      body.text.length > 2000
    ) {
      return c.json({ error: 'Invalid simulation message' }, 400);
    }

    const contactId = typeof body.contactId === 'string' && body.contactId.trim()
      ? body.contactId.trim().slice(0, 128)
      : 'sim-prospect';

    const result = await deps.salesAgent.handleTurn({
      brandId,
      agentMode: 'autopilot',
      dryRun: true,
      message: {
        id: `sim-${Date.now()}`,
        chatId: contactId,
        sender: contactId,
        text: body.text.trim(),
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text'
      }
    });
    return c.json(result);
  });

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
    const body = await c.req.json().catch(() => ({}));
    const record = isRecord(body) ? body : {};
    const content = typeof record.content === 'string' && record.content.trim() ? record.content : undefined;
    if (content && content.length > 10 * 1024 * 1024) return c.json({ error: 'Feed content too large' }, 413);
    const confirmSwings = record.confirmSwings === true
      ? true
      : Array.isArray(record.confirmSwings)
        ? record.confirmSwings.filter((s: unknown): s is string => typeof s === 'string').slice(0, 5000)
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

    app.get('/api/brands/:brandId/sales/store/connections', (c) => {
      const brandId = c.req.param('brandId');
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      return c.json({ connections: orders.listStoreConnections(brandId) });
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
      const declaredLength = Number(c.req.header('content-length') ?? '0');
      if (Number.isFinite(declaredLength) && declaredLength > MAX_STORE_WEBHOOK_BYTES) {
        return c.json({ error: 'Webhook body too large' }, 413);
      }
      const rawBody = await c.req.text();
      const adapter = getStoreAdapter(provider);
      const signature = c.req.header(adapter.signatureHeader) ?? c.req.header('x-store-signature') ?? c.req.header('x-webhook-signature');
      const result = intakeStoreWebhook({ orders }, { brandId, provider, rawBody, signature });
      if (result.status !== 200) return c.json({ error: result.error ?? 'Webhook rejected' }, result.status);
      void processPendingStoreEvents({ orders, pipeline: deps.pipeline }).catch((err) => {
        logEvent('warn', 'store_webhook_drain_failed', { error: describeError(err) });
      });
      return c.json({ received: true, duplicate: result.duplicate ?? false, eventId: result.eventId });
    });
  }
}
