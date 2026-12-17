import type { Hono } from 'hono';
import { isRecord } from '../mcp/records';
import type { SalesCatalogStore } from './catalog-store';
import { InvalidSalesConfigError, StageTransitionError, type SalesPipelineStore } from './pipeline-store';
import type { SalesAgent } from './sales-agent';
import { isSalesDialect, isSalesPersonaStyle, type CatalogItem, type SalesPlaybookConfig } from './types';

const validBrand = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

export function registerSalesRoutes(
  app: Hono,
  deps: {
    catalog: SalesCatalogStore;
    pipeline: SalesPipelineStore;
    salesAgent?: SalesAgent;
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

  // #460: append-only stage history for one deal.
  app.get('/api/brands/:brandId/sales/pipeline/:chatId/transitions', (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !chatId || chatId.length > 128) {
      return c.json({ error: 'Invalid deal identity' }, 400);
    }
    if (!deps.pipeline.getDeal(brandId, chatId)) return c.json({ error: 'Deal not found' }, 404);
    return c.json({ transitions: deps.pipeline.listStageTransitions(brandId, chatId) });
  });

  // #460: owner-only reopen of a terminal (post_sale/lost) deal to discovery.
  // These routes sit behind the owner session; model writes cannot reopen.
  app.post('/api/brands/:brandId/sales/pipeline/:chatId/reopen', async (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !chatId || chatId.length > 128) {
      return c.json({ error: 'Invalid deal identity' }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const reason =
      body && typeof body === 'object' && !Array.isArray(body) && typeof body.reason === 'string'
        ? body.reason.trim().slice(0, 300)
        : '';
    try {
      const deal = deps.pipeline.reopenDeal(brandId, chatId, reason || 'owner reopen');
      return c.json({ deal });
    } catch (error) {
      if (error instanceof StageTransitionError) return c.json({ error: error.teaching }, 409);
      if (error instanceof Error && error.message === 'Sales deal not found') {
        return c.json({ error: 'Deal not found' }, 404);
      }
      throw error;
    }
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
}
