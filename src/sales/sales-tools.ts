import { isRecord } from '../mcp/records';
import type { ToolRegistry } from '../agent/tools';
import type { FollowUpStore } from '../agent/follow-ups';
import type { SalesCatalogStore } from './catalog-store';
import { syncCatalogFeed } from './catalog-feed';
import type { SalesOrdersStore } from './orders-store';
import type { SalesPipelineStore } from './pipeline-store';
import { isSalesStage, type SalesStage } from './types';
import { proactiveDeliveryOff, scheduleSalesFollowUp, type SalesFollowUpContactResolver } from './follow-up-routing';

export interface RegisterSalesToolsDeps {
  registry: ToolRegistry;
  brandId: string;
  catalog: SalesCatalogStore;
  pipeline: SalesPipelineStore;
  /** #464: store orders for order-status answers. */
  orders?: SalesOrdersStore;
  followups?: FollowUpStore;
  resolveFollowUpContact?: SalesFollowUpContactResolver;
  /** The contact a tool workflow was opened for. */
  workflowContact?: (brandId: string, workflowId: string) => string | undefined;
}

export function registerSalesTools({
  registry,
  brandId,
  catalog,
  pipeline,
  orders,
  followups,
  resolveFollowUpContact = proactiveDeliveryOff,
  workflowContact = () => undefined
}: RegisterSalesToolsDeps): void {
  registry.register(brandId, {
    name: 'sales.catalog_search',
    kind: 'read',
    // #439: customer-facing catalog data; carries no contact PII.
    customerLane: 'public_catalog',
    scope: 'sales:read',
    description: 'Search active brand products/services by keyword, category, or benefit',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING' },
        limit: { type: 'INTEGER' }
      },
      required: ['query']
    },
    validate: (v): v is { query: string; limit?: number } =>
      isRecord(v) &&
      typeof v.query === 'string' &&
      v.query.length <= 200 &&
      (v.limit === undefined || (typeof v.limit === 'number' && Number.isSafeInteger(v.limit) && v.limit >= 1 && v.limit <= 20)),
    execute: async ({ query, limit }) => ({
      items: catalog.searchItems(brandId, query, limit ?? 5)
    })
  });

  registry.register(brandId, {
    name: 'sales.calculate_offer',
    kind: 'read',
    // #439: customer-facing offer math bounded by the owner's discount policy; no contact PII.
    customerLane: 'public_catalog',
    scope: 'sales:read',
    description: 'Compute exact bundle pricing, anchor savings, and policy-bounded discount for SKUs',
    parameters: {
      type: 'OBJECT',
      properties: {
        skus: { type: 'ARRAY', items: { type: 'STRING' } },
        requestedDiscountPct: { type: 'INTEGER' }
      },
      required: ['skus']
    },
    validate: (v): v is { skus: string[]; requestedDiscountPct?: number } =>
      isRecord(v) &&
      Array.isArray(v.skus) &&
      v.skus.length > 0 &&
      v.skus.length <= 20 &&
      v.skus.every((s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 64) &&
      (v.requestedDiscountPct === undefined ||
        (typeof v.requestedDiscountPct === 'number' &&
          Number.isSafeInteger(v.requestedDiscountPct) &&
          v.requestedDiscountPct >= 0 &&
          v.requestedDiscountPct <= 90)),
    execute: async ({ skus, requestedDiscountPct }) => {
      const config = pipeline.getConfig(brandId);
      return catalog.computeBundleOffer(
        brandId,
        skus,
        requestedDiscountPct ?? 0,
        config.maxDiscountPct
      );
    }
  });

  registry.register(brandId, {
    name: 'sales.log_deal_stage',
    kind: 'write',
    scope: 'sales:write',
    description: 'Persist updated CRM deal stage, intent score, recommended SKUs, and next best action',
    parameters: {
      type: 'OBJECT',
      properties: {
        chatId: { type: 'STRING' },
        stage: {
          type: 'STRING',
          enum: ['discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost']
        },
        intentScore: { type: 'INTEGER' },
        recommendedSkus: { type: 'ARRAY', items: { type: 'STRING' } },
        quotedTotalCents: { type: 'INTEGER' },
        nextBestAction: { type: 'STRING' }
      },
      required: ['chatId', 'stage', 'intentScore', 'nextBestAction']
    },
    validate: (v): v is {
      chatId: string;
      stage: SalesStage;
      intentScore: number;
      recommendedSkus?: string[];
      quotedTotalCents?: number;
      nextBestAction: string;
    } =>
      isRecord(v) &&
      typeof v.chatId === 'string' &&
      v.chatId.trim().length > 0 &&
      v.chatId.length <= 128 &&
      typeof v.stage === 'string' &&
      isSalesStage(v.stage) &&
      typeof v.intentScore === 'number' &&
      Number.isSafeInteger(v.intentScore) &&
      v.intentScore >= 0 &&
      v.intentScore <= 100 &&
      typeof v.nextBestAction === 'string' &&
      v.nextBestAction.length <= 300 &&
      (v.recommendedSkus === undefined ||
        (Array.isArray(v.recommendedSkus) && v.recommendedSkus.every((s) => typeof s === 'string'))) &&
      (v.quotedTotalCents === undefined ||
        (typeof v.quotedTotalCents === 'number' && Number.isSafeInteger(v.quotedTotalCents) && v.quotedTotalCents >= 0)),
    execute: async (input) => {
      const existing = pipeline.getDeal(brandId, input.chatId);
      return pipeline.upsertDeal({
        brandId,
        chatId: input.chatId,
        stage: input.stage,
        intentScore: input.intentScore,
        detectedSignals: existing?.detectedSignals ?? [],
        activeObjection: existing?.activeObjection,
        recommendedSkus: input.recommendedSkus ?? existing?.recommendedSkus ?? [],
        quotedTotalCents: input.quotedTotalCents ?? existing?.quotedTotalCents,
        discountAppliedPct: existing?.discountAppliedPct ?? 0,
        nextBestAction: input.nextBestAction
      });
    }
  });

  // #464: order status is contact-private — the workflow's own contact only,
  // never a chat id the model supplies.
  if (orders) {
    registry.register(brandId, {
      name: 'sales.order_status',
      kind: 'read',
      // #439: order data is the current customer's own — chat-scoped, never public.
      customerLane: 'chat_scoped',
      scopeToChat: (input, chatId) => ({ ...(isRecord(input) ? input : {}), chatId }),
      scope: 'sales:read',
      description: 'Look up the latest store order for the customer in this conversation',
      parameters: { type: 'OBJECT', properties: {} },
      validate: (v): v is { chatId?: string } => isRecord(v),
      execute: async (_input, ctx) => {
        const chatId = ctx.customerChatId ?? workflowContact(brandId, ctx.workflowId);
        if (!chatId) return { found: false, reason: 'unknown_contact' };
        const order = orders.latestOrderForChat(brandId, chatId);
        if (!order) return { found: false, reason: 'no_orders' };
        return {
          found: true,
          order: {
            externalId: order.externalId,
            provider: order.provider,
            status: order.status,
            totalCents: order.totalCents,
            currency: order.currency,
            items: order.items,
            updatedAt: order.updatedAt
          }
        };
      }
    });
  }

  registry.register(brandId, {
    name: 'sales.catalog_sync_status',
    kind: 'read',
    // #439: sync health is operator data; customers never see it.
    customerLane: 'excluded',
    scope: 'sales:read',
    description: 'Report catalog feed sync health: sources, last runs, stale and retired item counts',
    parameters: { type: 'OBJECT', properties: {} },
    validate: (v): v is Record<string, never> => isRecord(v),
    execute: async () => ({
      health: catalog.getSyncHealth(brandId),
      parkedOrders: orders ? orders.parkedOrderCount(brandId) : 0
    })
  });

  registry.register(brandId, {
    name: 'sales.catalog_feed_plan',
    kind: 'write',
    scope: 'sales:write',
    description: 'Dry-run a catalog feed sync: compute added/changed/retired items and held price swings without writing',
    parameters: {
      type: 'OBJECT',
      properties: {
        sourceId: { type: 'STRING' },
        content: { type: 'STRING' }
      },
      required: ['sourceId']
    },
    validate: (v): v is { sourceId: string; content?: string } =>
      isRecord(v) &&
      typeof v.sourceId === 'string' && v.sourceId.length <= 128 &&
      (v.content === undefined || (typeof v.content === 'string' && v.content.length <= 10 * 1024 * 1024)),
    execute: async ({ sourceId, content }) => {
      const result = await syncCatalogFeed(catalog, brandId, sourceId, { content, dryRun: true });
      return { plan: result.plan, run: result.run };
    }
  });

  registry.register(brandId, {
    name: 'sales.catalog_feed_apply',
    kind: 'write',
    scope: 'sales:write',
    description: 'Apply a catalog feed sync; price swings beyond the source threshold stay held unless confirmed by SKU',
    parameters: {
      type: 'OBJECT',
      properties: {
        sourceId: { type: 'STRING' },
        content: { type: 'STRING' },
        confirmSwings: { type: 'ARRAY', items: { type: 'STRING' } }
      },
      required: ['sourceId']
    },
    validate: (v): v is { sourceId: string; content?: string; confirmSwings?: string[] } =>
      isRecord(v) &&
      typeof v.sourceId === 'string' && v.sourceId.length <= 128 &&
      (v.content === undefined || (typeof v.content === 'string' && v.content.length <= 10 * 1024 * 1024)) &&
      (v.confirmSwings === undefined ||
        (Array.isArray(v.confirmSwings) && v.confirmSwings.length <= 5000 && v.confirmSwings.every((s) => typeof s === 'string'))),
    execute: async ({ sourceId, content, confirmSwings }) => {
      const result = await syncCatalogFeed(catalog, brandId, sourceId, { content, dryRun: false, confirmSwings });
      return { applied: result.applied, heldSwings: result.heldSwings, summary: result.plan.summary, run: result.run };
    }
  });

  if (followups) {
    registry.register(brandId, {
      name: 'sales.schedule_followup',
      kind: 'write',
      scope: 'sales:write',
      description: 'Schedule a non-spammy value-driven follow-up for the hesitant lead in this conversation',
      parameters: {
        type: 'OBJECT',
        properties: {
          reason: { type: 'STRING' },
          delayHours: { type: 'INTEGER' }
        },
        required: ['reason', 'delayHours']
      },
      validate: (v): v is { reason: string; delayHours: number } =>
        isRecord(v) &&
        typeof v.reason === 'string' &&
        v.reason.trim().length > 0 &&
        v.reason.length <= 300 &&
        typeof v.delayHours === 'number' &&
        Number.isSafeInteger(v.delayHours) &&
        v.delayHours >= 1 &&
        v.delayHours <= 168,
      // The conversation that is running is the only one whose consent this follow-up may cite.
      execute: async ({ reason, delayHours }, ctx) => {
        const chatId = workflowContact(brandId, ctx.workflowId);
        if (!chatId) return { scheduled: false, reason: 'unknown_contact' };
        return scheduleSalesFollowUp(
          { followups, resolveContact: resolveFollowUpContact, followUpTemplate: pipeline.getConfig(brandId).followUpTemplate },
          { brandId, chatId, reason, dueAt: Date.now() + delayHours * 3_600_000, sourceWorkflowId: ctx.workflowId }
        );
      }
    });
  }
}
