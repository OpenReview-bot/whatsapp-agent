import {
  isSalesDialect,
  isSalesPersonaStyle,
  type CatalogItem,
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

export const salesTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_sales_config',
    description: 'Get Sales Agent playbook configuration (enabled, personaStyle, dialect, maxDiscountPct, autoFollowUpHours, followUpTemplate, valueProposition, guaranteeStatement).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string', description: 'Brand ID (default: default)' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return { config: caps.salesPipeline.getConfig(brandId) };
    },
  },
  {
    name: 'whatsapp_update_sales_config',
    description: 'Update Sales Agent playbook configuration for a brand.',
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
      return { sources: caps.salesCatalog.listFeedSources(brandId) };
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
    description: 'Apply a catalog feed sync. Price swings beyond the source threshold stay held unless their SKUs are confirmed.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sourceId: { type: 'string', description: 'Feed source ID' },
        content: { type: 'string', description: 'Optional feed content (JSON/CSV/XML); fetched from the source URL when omitted' },
        confirmSwings: { type: 'array', items: { type: 'string' }, description: 'SKUs whose price swings the owner confirms' },
      },
      required: ['sourceId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sourceId = requiredString(args.sourceId, 'sourceId').trim();
      const content = optionalString(args.content, 'content');
      const confirmSwings = Array.isArray(args.confirmSwings)
        ? args.confirmSwings.filter((s): s is string => typeof s === 'string').slice(0, 5000)
        : undefined;
      const result = await syncCatalogFeed(caps.salesCatalog, brandId, sourceId, { content, dryRun: false, confirmSwings });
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
    description: 'List store orders for a brand, optionally only parked (unknown-phone) ones awaiting triage.',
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
        }),
        parkedCount: caps.salesOrders.parkedOrderCount(brandId),
      };
    },
  },
];
