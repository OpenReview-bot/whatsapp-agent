import { parseDeliveryEstimate } from '../../sales/delivery-estimate';
import { withCancellationEntries } from '../../sales/order-cancellation-store';
import {
  isRecurringPeriod,
  isSalesDialect,
  isSalesPersonaStyle,
  isSalesStage,
  type CatalogItem,
  type SalesDealState,
  type SalesPlaybookConfig,
} from '../../sales/types';
import { syncCatalogFeed } from '../../sales/catalog-feed';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireService,
  requiredString,
  resolveBrandId,
} from '../tool-registry';

function optionalCentsArg(value: unknown, field: string): number | undefined {
  const n = optionalNumber(value, field);
  if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error(`${field} must be a non-negative integer`);
  return n;
}

export const salesTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_sales_config',
    description: 'Get Sales Agent playbook configuration (enabled, personaStyle, dialect, maxDiscountPct, autoFollowUpHours, followUpTemplate, valueProposition, guaranteeStatement, deliveryEstimateDays when set) plus followUpConfigWarning: non-null when follow-ups cannot be scheduled with the current config (missing or invalid followUpTemplate).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string', description: 'Brand ID (default: default)' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return { config: caps.salesPipeline.getConfigView(brandId) };
    },
  },
  {
    name: 'whatsapp_update_sales_config',
    description: 'Update Sales Agent playbook configuration for a brand. Returns the saved config plus followUpConfigWarning (non-null when follow-ups cannot be scheduled with the saved config).',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string', description: 'Brand ID (default: default)' },
        enabled: { type: 'boolean' },
        personaStyle: { type: 'string' },
        dialect: { type: 'string' },
        maxDiscountPct: { type: 'number' },
        requireApprovalAboveCents: { type: 'number' },
        autoFollowUpHours: { type: 'number' },
        followUpTemplate: {
          type: 'string',
          description: 'Approved Meta template name used for sales follow-ups (lowercase letters, digits, underscores); empty clears it. Without it no follow-up is scheduled.',
        },
        valueProposition: { type: 'string' },
        guaranteeStatement: { type: 'string' },
        deliveryEstimateDays: {
          type: ['object', 'null'],
          properties: { minDays: { type: 'integer' }, maxDays: { type: 'integer' } },
          description: 'Delivery window in whole days after an order is placed (0 to 60, minDays not after maxDays); null clears it. With none set, no delivery date is ever stated.',
        },
      },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const patch: Partial<Omit<SalesPlaybookConfig, 'brandId' | 'updatedAt'>> = {};
      const enabled = optionalBoolean(args.enabled, 'enabled');
      if (enabled !== undefined) patch.enabled = enabled;
      const personaStyle = optionalString(args.personaStyle, 'personaStyle');
      if (personaStyle !== undefined) {
        if (!isSalesPersonaStyle(personaStyle)) throw new Error(`Invalid personaStyle: ${personaStyle}`);
        patch.personaStyle = personaStyle;
      }
      const dialect = optionalString(args.dialect, 'dialect');
      if (dialect !== undefined) {
        if (!isSalesDialect(dialect)) throw new Error(`Invalid dialect: ${dialect}`);
        patch.dialect = dialect;
      }
      const maxDiscountPct = optionalNumber(args.maxDiscountPct, 'maxDiscountPct');
      if (maxDiscountPct !== undefined) patch.maxDiscountPct = maxDiscountPct;
      const requireApprovalAboveCents = optionalNumber(args.requireApprovalAboveCents, 'requireApprovalAboveCents');
      if (requireApprovalAboveCents !== undefined) patch.requireApprovalAboveCents = requireApprovalAboveCents;
      const autoFollowUpHours = optionalNumber(args.autoFollowUpHours, 'autoFollowUpHours');
      if (autoFollowUpHours !== undefined) patch.autoFollowUpHours = autoFollowUpHours;
      const followUpTemplate = optionalString(args.followUpTemplate, 'followUpTemplate');
      if (followUpTemplate !== undefined) patch.followUpTemplate = followUpTemplate;
      const valueProposition = optionalString(args.valueProposition, 'valueProposition')?.trim();
      if (valueProposition !== undefined) patch.valueProposition = valueProposition.slice(0, 500);
      const guaranteeStatement = optionalString(args.guaranteeStatement, 'guaranteeStatement')?.trim();
      if (guaranteeStatement !== undefined) patch.guaranteeStatement = guaranteeStatement.slice(0, 500);
      if (args.deliveryEstimateDays !== undefined) {
        patch.deliveryEstimateDays = parseDeliveryEstimate(args.deliveryEstimateDays);
      }
      return { config: caps.salesPipeline.saveConfig(brandId, patch) };
    },
  },
  {
    name: 'whatsapp_list_sales_catalog',
    description: 'List or search products in the brand sales catalog.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        query: { type: 'string', description: 'Optional search query' },
      },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const q = optionalString(args.query, 'query')?.trim();
      const items = q ? caps.salesCatalog.searchItems(brandId, q, 50) : caps.salesCatalog.listItems(brandId, 100);
      return { items };
    },
  },
  {
    name: 'whatsapp_upsert_sales_product',
    description: 'Create or update a product in the brand sales catalog.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sku: { type: 'string', description: 'Unique product SKU (1-64 chars)' },
        name: { type: 'string', description: 'Product name (1-160 chars)' },
        category: { type: 'string', description: 'Category (default: general)' },
        priceCents: { type: 'number', description: 'Price in cents (>= 0 integer)' },
        currency: { type: 'string', description: 'Currency code (default: EGP)' },
        stockCount: { type: 'number', description: 'Available stock (>= 0 integer)' },
        description: { type: 'string', description: 'Optional description' },
        externalId: { type: 'string', description: 'External system product ID for feed/store matching' },
        imageUrls: { type: 'array', items: { type: 'string' }, description: 'Up to 5 public https product photo URLs; first is the cover' },
        presentationText: { type: 'string', description: 'Owner-approved spoken presentation sent as a voice note with recommendations' },
      },
      required: ['sku', 'name', 'priceCents', 'stockCount'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sku = requiredString(args.sku, 'sku').trim();
      const name = requiredString(args.name, 'name').trim();
      const priceCents = optionalNumber(args.priceCents, 'priceCents');
      const stockCount = optionalNumber(args.stockCount, 'stockCount');
      if (!sku || sku.length > 64 || !name || name.length > 160 ||
        priceCents === undefined || !Number.isSafeInteger(priceCents) || priceCents < 0 ||
        stockCount === undefined || !Number.isSafeInteger(stockCount) || stockCount < 0) {
        throw new Error('Invalid catalog item fields');
      }
      const item: CatalogItem = {
        sku,
        name,
        category: optionalString(args.category, 'category')?.trim().slice(0, 80) || 'general',
        priceCents,
        currency: optionalString(args.currency, 'currency')?.trim().slice(0, 8) || 'EGP',
        stockCount,
        benefits: [],
        externalId: optionalString(args.externalId, 'externalId')?.trim().slice(0, 128) || undefined,
        imageUrls: Array.isArray(args.imageUrls)
          ? args.imageUrls.filter((u): u is string => typeof u === 'string')
          : undefined,
        presentationText: optionalString(args.presentationText, 'presentationText')?.trim().slice(0, 1000) || undefined,
      };
      return { item: caps.salesCatalog.upsertItem(brandId, item) };
    },
  },
  {
    name: 'whatsapp_delete_sales_product',
    description: 'Delete a product from the brand sales catalog by SKU.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sku: { type: 'string', description: 'SKU to delete' },
      },
      required: ['sku'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sku = requiredString(args.sku, 'sku').trim();
      const deleted = caps.salesCatalog.deleteItem(brandId, sku);
      return { deleted, sku };
    },
  },
  {
    name: 'whatsapp_get_sales_pipeline',
    description: 'Get active sales deals and pipeline metrics for a brand.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return {
        deals: caps.salesPipeline.listPipeline(brandId, 100),
        metrics: caps.salesPipeline.getMetrics(brandId),
      };
    },
  },
  {
    name: 'whatsapp_get_pipeline_intelligence',
    description: 'Get pipeline intelligence for a brand: per-currency weighted forecast with explicit unknown buckets, suggest-only stage calibration, intentScore calibration, loss analytics by reason/category/stage/currency, at-risk radar with executive alert state, monthly goal progress and the owner next-action inbox.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return caps.salesPipeline.getIntelligence(brandId);
    },
  },
  {
    name: 'whatsapp_get_radar_alerts',
    description: 'Get active executive radar alerts for a brand (at-risk deals routed to the CEO path) with severity, score, risk codes and alert counts, plus the recent alert decision ledger. Metadata only; never customer text.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return {
        alerts: caps.salesPipeline.listActiveRadarAlerts(brandId),
        recentEvents: caps.salesPipeline.listRadarAlertEvents(brandId, undefined, 50),
      };
    },
  },
  {
    name: 'whatsapp_update_radar_alert_settings',
    description: 'Update executive radar alert settings for a brand: enable or disable CEO alerting for at-risk deals, the minimum radar severity score that alerts (0-30), and the per-deal cooldown in minutes (15-10080). Alerts stay off until enabled.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        enabled: { type: 'boolean' },
        minSeverityScore: { type: 'number', description: 'Radar severityScore threshold, 0-30' },
        cooldownMinutes: { type: 'number', description: 'Minutes between alerts for one deal, 15-10080' },
      },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const enabled = optionalBoolean(args.enabled, 'enabled');
      const minSeverityScore = optionalNumber(args.minSeverityScore, 'minSeverityScore');
      const cooldownMinutes = optionalNumber(args.cooldownMinutes, 'cooldownMinutes');
      try {
        const settings = caps.salesPipeline.savePipelineSettings(brandId, {
          radarAlerts: {
            ...(enabled !== undefined ? { enabled } : {}),
            ...(minSeverityScore !== undefined ? { minSeverityScore } : {}),
            ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
          },
        });
        return { radarAlerts: settings.radarAlerts };
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : 'Invalid radar alert settings', { cause: error });
      }
    },
  },
  {
    name: 'whatsapp_update_sales_deal',
    description: 'Owner update of a sales deal forecast fields (value, currency, expected close, probability, recurring, next action), or confirm an outcome: stage lost requires a taxonomy lostReason, stage post_sale records a win, stage discovery reopens a closed deal.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        chatId: { type: 'string', description: 'Deal chat ID' },
        stage: { type: 'string', description: 'Optional stage move: lost (needs lostReason), post_sale, discovery (reopen), or another open stage' },
        valueCents: { type: 'number' },
        currency: { type: 'string', description: '3-letter currency code' },
        expectedCloseAt: { type: 'number', description: 'Epoch ms' },
        probabilityPct: { type: 'number', description: 'Explicit 0-100 probability override' },
        recurringValueCents: { type: 'number' },
        recurringPeriod: { type: 'string', description: 'weekly | monthly | quarterly | yearly' },
        nextBestAction: { type: 'string' },
        nextActionDueAt: { type: 'number', description: 'Epoch ms' },
        lostReason: { type: 'string', description: 'Taxonomy loss reason code, required with stage lost' },
        wonReason: { type: 'string' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const chatId = requiredString(args.chatId, 'chatId').trim();
      if (!chatId || chatId.length > 128) throw new Error('chatId must be 1-128 characters');
      const existing = caps.salesPipeline.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      const patch: Partial<Pick<SalesDealState, 'valueCents' | 'currency' | 'expectedCloseAt' | 'probabilityPct' | 'recurringValueCents' | 'recurringPeriod' | 'nextBestAction' | 'nextActionDueAt' | 'nextActionState' | 'wonReason'>> = {};
      const valueCents = optionalCentsArg(args.valueCents, 'valueCents');
      if (valueCents !== undefined) patch.valueCents = valueCents;
      const currency = optionalString(args.currency, 'currency')?.trim();
      if (currency !== undefined) {
        if (!/^[A-Za-z]{3}$/.test(currency)) throw new Error('currency must be a 3-letter code');
        patch.currency = currency.toUpperCase();
      }
      const expectedCloseAt = optionalCentsArg(args.expectedCloseAt, 'expectedCloseAt');
      if (expectedCloseAt !== undefined) patch.expectedCloseAt = expectedCloseAt;
      const probabilityPct = optionalNumber(args.probabilityPct, 'probabilityPct');
      if (probabilityPct !== undefined) {
        if (!Number.isSafeInteger(probabilityPct) || probabilityPct < 0 || probabilityPct > 100) throw new Error('probabilityPct must be an integer 0-100');
        patch.probabilityPct = probabilityPct;
      }
      const recurringValueCents = optionalCentsArg(args.recurringValueCents, 'recurringValueCents');
      if (recurringValueCents !== undefined) patch.recurringValueCents = recurringValueCents;
      const recurringPeriod = optionalString(args.recurringPeriod, 'recurringPeriod');
      if (recurringPeriod !== undefined) {
        if (!isRecurringPeriod(recurringPeriod)) throw new Error('recurringPeriod must be weekly, monthly, quarterly or yearly');
        patch.recurringPeriod = recurringPeriod;
      }
      const nextBestAction = optionalString(args.nextBestAction, 'nextBestAction');
      if (nextBestAction !== undefined) patch.nextBestAction = nextBestAction.slice(0, 300);
      const nextActionDueAt = optionalCentsArg(args.nextActionDueAt, 'nextActionDueAt');
      if (nextActionDueAt !== undefined) {
        patch.nextActionDueAt = nextActionDueAt;
        patch.nextActionState = 'open';
      }
      const wonReason = optionalString(args.wonReason, 'wonReason');
      if (wonReason !== undefined) patch.wonReason = wonReason.slice(0, 200);
      if (Object.keys(patch).length > 0) caps.salesPipeline.updateDealFields(brandId, chatId, patch, 'mcp_owner');
      const stage = optionalString(args.stage, 'stage');
      if (stage === undefined) return { deal: caps.salesPipeline.getDeal(brandId, chatId) };
      if (!isSalesStage(stage)) throw new Error(`Invalid stage: ${stage}`);
      if (stage === 'lost') {
        const lostReason = optionalString(args.lostReason, 'lostReason')?.trim();
        if (!lostReason) throw new Error('lostReason is required when stage is lost');
        return { deal: caps.salesPipeline.confirmLost(brandId, chatId, lostReason, 'mcp_owner') };
      }
      if (stage === 'post_sale') return { deal: caps.salesPipeline.confirmWon(brandId, chatId, patch.wonReason, 'mcp_owner') };
      if (stage === 'discovery' && (existing.stage === 'lost' || existing.stage === 'post_sale')) {
        return { deal: caps.salesPipeline.reopenDeal(brandId, chatId, 'reopened via MCP', 'mcp_owner') };
      }
      const current = caps.salesPipeline.getDeal(brandId, chatId);
      if (!current) throw new Error('Sales deal not found');
      return { deal: caps.salesPipeline.upsertDeal({ ...current, stage, turnCount: current.turnCount }, { actor: 'mcp_owner' }) };
    },
  },
  {
    name: 'whatsapp_simulate_sales',
    description: 'Simulate a dry-run Sales Agent turn for a prospect message.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        text: { type: 'string', description: 'Prospect message (1-2000 chars)' },
        contactId: { type: 'string', description: 'Optional contact ID (default: sim-prospect)' },
      },
      required: ['text'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const salesAgent = requireService(caps.salesAgent, 'Sales agent');
      const brandId = resolveBrandId(args.brandId);
      const text = requiredString(args.text, 'text').trim();
      if (!text || text.length > 2000) throw new Error('text must be 1-2000 characters');
      const contactId = optionalString(args.contactId, 'contactId')?.trim().slice(0, 128) || 'sim-prospect';
      return salesAgent.handleTurn({
        brandId,
        agentMode: 'autopilot',
        dryRun: true,
        message: {
          id: `sim-${Date.now()}`,
          chatId: contactId,
          sender: contactId,
          text,
          timestamp: Date.now(),
          isFromMe: false,
          type: 'text',
        },
      });
    },
  },
  {
    name: 'whatsapp_list_catalog_feed_sources',
    description: 'List catalog feed sources for a brand with their sync settings.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return {
        sources: caps.salesCatalog.listFeedSources(brandId).map(source => ({
          id: source.id,
          name: source.name,
          format: source.format,
          enabled: source.enabled,
          hasRemoteUrl: Boolean(source.url)
        })),
      };
    },
  },
  {
    name: 'whatsapp_plan_catalog_feed',
    description: 'Dry-run a catalog feed sync: added/changed/retired items, rejections, and held price swings. The catalog is untouched; the plan is recorded as a sync run.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sourceId: { type: 'string', description: 'Feed source ID' },
        content: { type: 'string', description: 'Optional feed content (JSON/CSV/XML); fetched from the source URL when omitted' },
      },
      required: ['sourceId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sourceId = requiredString(args.sourceId, 'sourceId').trim();
      const content = optionalString(args.content, 'content');
      const result = await syncCatalogFeed(caps.salesCatalog, brandId, sourceId, { content, dryRun: true });
      return { plan: result.plan, run: result.run };
    },
  },
  {
    name: 'whatsapp_apply_catalog_feed',
    description: 'Apply a catalog feed sync. Price swings stay held for owner confirmation in the dashboard.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sourceId: { type: 'string', description: 'Feed source ID' },
        content: { type: 'string', description: 'Optional feed content (JSON/CSV/XML); fetched from the source URL when omitted' },
      },
      required: ['sourceId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sourceId = requiredString(args.sourceId, 'sourceId').trim();
      const content = optionalString(args.content, 'content');
      const result = await syncCatalogFeed(caps.salesCatalog, brandId, sourceId, { content, dryRun: false });
      return { applied: result.applied, heldSwings: result.heldSwings, summary: result.plan.summary, run: result.run };
    },
  },
  {
    name: 'whatsapp_catalog_sync_health',
    description: 'Catalog sync health per feed source: last run, stale and retired counts, plus parked store orders.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return {
        health: caps.salesCatalog.getSyncHealth(brandId),
        parkedOrders: caps.salesOrders.parkedOrderCount(brandId),
      };
    },
  },
  {
    name: 'whatsapp_list_sales_orders',
    description: 'List store order states for a brand with no customer details, optionally only those awaiting triage.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        parked: { type: 'boolean', description: 'Only orders parked for triage' },
        chatId: { type: 'string', description: 'Only orders for this chat' },
      },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return {
        orders: caps.salesOrders.listOrders(brandId, {
          parked: optionalBoolean(args.parked, 'parked'),
          chatId: optionalString(args.chatId, 'chatId')?.trim() || undefined,
          limit: 100,
        }).map(order => ({ status: order.status, parked: order.parked })),
        parkedCount: caps.salesOrders.parkedOrderCount(brandId),
      };
    },
  },
  {
    name: 'whatsapp_store_event_log',
    description: 'Store webhook delivery log for a brand: metadata-only event summaries, status counts, and id-only deliveries awaiting store API credentials. Payloads are never returned.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        provider: { type: 'string', description: 'Only deliveries from this store provider' },
      },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return {
        events: caps.salesOrders.listStoreEvents(brandId, {
          provider: optionalString(args.provider, 'provider')?.trim() || undefined,
          limit: 50,
        }),
        summary: caps.salesOrders.storeEventSummary(brandId),
      };
    },
  },
  {
    name: 'whatsapp_order_timeline',
    description: 'Chronological timeline for one store order: the deliveries that built it plus its payment milestone. Customer details are never returned.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        orderId: { type: 'string', description: 'Internal sales order ID' },
      },
      required: ['orderId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const orderId = requiredString(args.orderId, 'orderId').trim();
      const found = caps.salesOrders.orderTimeline(brandId, orderId);
      if (!found) throw new Error('Order not found');
      const timeline = withCancellationEntries(found, caps.cancellationRequests.forOrder(brandId, orderId));
      return {
        status: timeline.order.status,
        parked: timeline.order.parked,
        entries: timeline.entries,
      };
    },
  },
];
