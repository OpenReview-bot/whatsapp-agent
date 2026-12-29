import { estimatedDelivery } from './delivery-estimate';
import { isRecord } from '../mcp/records';
import type { ToolRegistry } from '../agent/tools';
import type { FollowUpStore } from '../agent/follow-ups';
import type { SalesCatalogStore } from './catalog-store';
import { syncCatalogFeed } from './catalog-feed';
import type { SalesOrdersStore } from './orders-store';
import type { SalesPipelineStore } from './pipeline-store';
import {
  InvalidQualificationError,
  parseQualification,
  StageTransitionError,
  VacuousNextActionError,
  validNextStages
} from './stage-machine';
import { isRecurringPeriod, isSalesStage, type RecurringPeriod, type SalesQualification, type SalesStage } from './types';
import { proactiveDeliveryOff, scheduleSalesFollowUp, type SalesFollowUpContactResolver } from './follow-up-routing';
import { hashChatId, logEvent } from '../observability/safe-log';

const LOG_DEAL_STAGE_KEYS = new Set([
  'chatId', 'stage', 'intentScore', 'recommendedSkus', 'quotedTotalCents', 'nextBestAction', 'qualification', 'reason', 'valueCents', 'currency', 'expectedCloseAt', 'probabilityPct',
  'recurringValueCents', 'recurringPeriod', 'nextActionDueAt', 'lostReason'
]);
const optionalCents = (v: unknown): v is number | undefined =>
  v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
const optionalEpoch = optionalCents;

// #943: a store order number as a customer types it: letters, digits, dot, dash, underscore.
const ORDER_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const normalizeOrderNumber = (value: string): string => value.trim().replace(/^#/, '');
const withEstimate = (estimate: ReturnType<typeof estimatedDelivery>) => (estimate ? { estimatedDelivery: estimate } : {});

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
    trust: 'official',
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
    description: 'Persist deal qualification, a legal stage move, forecast details and a concrete next action. A new lost stage is proposed for owner confirmation.',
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
        nextBestAction: { type: 'STRING' },
        qualification: {
          type: 'OBJECT',
          properties: {
            budget: { type: 'STRING' },
            authority: { type: 'STRING' },
            need: { type: 'STRING' },
            timeline: { type: 'STRING' }
          }
        },
        reason: { type: 'STRING' },
        valueCents: { type: 'INTEGER' },
        currency: { type: 'STRING' },
        expectedCloseAt: { type: 'INTEGER' },
        probabilityPct: { type: 'INTEGER' },
        recurringValueCents: { type: 'INTEGER' },
        recurringPeriod: { type: 'STRING', enum: ['weekly', 'monthly', 'quarterly', 'yearly'] },
        nextActionDueAt: { type: 'INTEGER' },
        lostReason: { type: 'STRING' }
      },
      required: ['chatId', 'stage', 'intentScore', 'nextBestAction']
    },
    // #460 strict whitelist: any key outside the payload contract (a forged
    // brandId, __proto__, ...) fails validation before execution.
    validate: (v): v is {
      chatId: string;
      stage: SalesStage;
      intentScore: number;
      recommendedSkus?: string[];
      quotedTotalCents?: number;
      nextBestAction: string;
      qualification?: SalesQualification;
      reason?: string;
      valueCents?: number;
      currency?: string;
      expectedCloseAt?: number;
      probabilityPct?: number;
      recurringValueCents?: number;
      recurringPeriod?: RecurringPeriod;
      nextActionDueAt?: number;
      lostReason?: string;
    } =>
      isRecord(v) &&
      Object.keys(v).every((key) => LOG_DEAL_STAGE_KEYS.has(key)) &&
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
      optionalCents(v.quotedTotalCents) &&
      optionalCents(v.valueCents) &&
      optionalCents(v.recurringValueCents) &&
      optionalEpoch(v.expectedCloseAt) &&
      optionalEpoch(v.nextActionDueAt) &&
      (v.currency === undefined || (typeof v.currency === 'string' && /^[A-Za-z]{3}$/.test(v.currency))) &&
      (v.probabilityPct === undefined ||
        (typeof v.probabilityPct === 'number' && Number.isSafeInteger(v.probabilityPct) && v.probabilityPct >= 0 && v.probabilityPct <= 100)) &&
      (v.recurringPeriod === undefined || isRecurringPeriod(v.recurringPeriod)) &&
      (v.lostReason === undefined || (typeof v.lostReason === 'string' && v.lostReason.length <= 40)) &&
      (v.qualification === undefined || parseQualification(v.qualification) !== null) &&
      (v.reason === undefined || (typeof v.reason === 'string' && v.reason.length <= 300)),
    execute: async (input, ctx) => {
      const chatId = ctx.customerChatId ?? workflowContact(brandId, ctx.workflowId) ?? input.chatId;
      const existing = pipeline.getDeal(brandId, chatId);
      const base = {
        brandId,
        chatId,
        intentScore: input.intentScore,
        detectedSignals: existing?.detectedSignals ?? [],
        activeObjection: existing?.activeObjection,
        recommendedSkus: input.recommendedSkus ?? existing?.recommendedSkus ?? [],
        quotedTotalCents: input.quotedTotalCents ?? existing?.quotedTotalCents,
        discountAppliedPct: existing?.discountAppliedPct ?? 0,
        nextBestAction: input.nextBestAction,
        qualification: input.qualification,
        valueCents: input.valueCents ?? existing?.valueCents,
        currency: input.currency ?? existing?.currency,
        expectedCloseAt: input.expectedCloseAt ?? existing?.expectedCloseAt,
        probabilityPct: input.probabilityPct ?? existing?.probabilityPct,
        recurringValueCents: input.recurringValueCents ?? existing?.recurringValueCents,
        recurringPeriod: input.recurringPeriod ?? existing?.recurringPeriod,
        nextActionDueAt: input.nextActionDueAt ?? existing?.nextActionDueAt,
        nextActionState: input.nextActionDueAt !== undefined ? 'open' as const : existing?.nextActionState,
        quoteExpiresAt: existing?.quoteExpiresAt,
        lostReason: existing?.stage === 'lost' ? existing.lostReason : undefined,
        lostFromStage: existing?.lostFromStage,
        wonReason: existing?.wonReason,
        outcomeAt: existing?.outcomeAt
      };
      try {
        if (input.stage === 'lost' && existing?.stage !== 'lost') {
          const deal = pipeline.upsertDeal({ ...base, stage: existing?.stage ?? 'discovery' }, { actor: 'sales_tool', reason: input.reason });
          const proposal = pipeline.proposeLossConfirmation(brandId, chatId, input.lostReason ?? 'other', 'sales_tool');
          return { held: true, reason: 'loss_confirmation', proposedReason: proposal.proposedReason, proposalId: proposal.id, deal };
        }
        const deal = pipeline.upsertDeal({ ...base, stage: input.stage }, { actor: 'sales_tool', reason: input.reason });
        return { ...deal, validNextStages: validNextStages(deal.stage) };
      } catch (error) {
        if (error instanceof StageTransitionError) return { ok: false, ...error.teaching };
        if (error instanceof VacuousNextActionError || error instanceof InvalidQualificationError) {
          return { ok: false, code: error.code, message: error.message };
        }
        throw error;
      }
    }
  });

  registry.register(brandId, {
    name: 'sales.pipeline_intelligence',
    kind: 'read',
    // #439: brand-global pipeline analytics (every deal, losses, inbox) — never a customer turn.
    customerLane: 'excluded',
    scope: 'sales:read',
    description: 'Read the pipeline forecast (per currency, weighted), stage calibration suggestions, loss analytics, at-risk radar and the owner next-action inbox',
    parameters: { type: 'OBJECT', properties: {} },
    validate: (v): v is Record<string, never> => isRecord(v),
    execute: async () => pipeline.getIntelligence(brandId)
  });

  registry.register(brandId, {
    name: 'sales.radar_alerts',
    kind: 'read',
    // #439: brand-global alert state (every at-risk deal) — never a customer turn.
    customerLane: 'excluded',
    scope: 'sales:read',
    description: 'Read active executive radar alerts: at-risk deals routed to the CEO path, with severity, score, risk codes and alert counts',
    parameters: { type: 'OBJECT', properties: {} },
    validate: (v): v is Record<string, never> => isRecord(v),
    execute: async () => ({
      alerts: pipeline.listActiveRadarAlerts(brandId),
      recentEvents: pipeline.listRadarAlertEvents(brandId, undefined, 50)
    })
  });

  registry.register(brandId, {
    name: 'sales.propose_next_action',
    kind: 'write',
    scope: 'sales:write',
    description: 'Propose a structured next action with a due date; it applies to the single active deal among the candidate chats, or lands in the owner inbox when routing is ambiguous',
    parameters: {
      type: 'OBJECT',
      properties: {
        candidateChatIds: { type: 'ARRAY', items: { type: 'STRING' } },
        text: { type: 'STRING' },
        dueAt: { type: 'INTEGER' }
      },
      required: ['candidateChatIds', 'text']
    },
    validate: (v): v is { candidateChatIds: string[]; text: string; dueAt?: number } =>
      isRecord(v) &&
      Array.isArray(v.candidateChatIds) &&
      v.candidateChatIds.length <= 50 &&
      v.candidateChatIds.every((s) => typeof s === 'string' && s.length <= 128) &&
      typeof v.text === 'string' &&
      v.text.trim().length > 0 &&
      v.text.length <= 300 &&
      optionalEpoch(v.dueAt),
    execute: async (input, ctx) => {
      const chatId = ctx.customerChatId ?? workflowContact(brandId, ctx.workflowId);
      const candidateChatIds = chatId ? [chatId] : input.candidateChatIds;
      return pipeline.proposeNextAction(brandId, { ...input, candidateChatIds, actor: 'sales_tool' });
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
      description: 'Look up a store order for the customer in this conversation: the latest one, or the one with the order number they gave. estimatedDelivery appears only when the owner set a delivery window; without it, state no delivery date',
      parameters: { type: 'OBJECT', properties: { orderId: { type: 'STRING', description: 'The order number the customer gave, without the # sign' } } },
      validate: (v): v is { chatId?: string; orderId?: string } =>
        isRecord(v) && (v.orderId === undefined || (typeof v.orderId === 'string' && ORDER_NUMBER.test(normalizeOrderNumber(v.orderId)))),
      execute: async (input, ctx) => {
        const chatId = ctx.customerChatId ?? workflowContact(brandId, ctx.workflowId);
        if (!chatId) return { found: false, reason: 'unknown_contact' };
        // #943: the number only picks among this chat's own orders; the chat comes from the turn.
        const order = input.orderId === undefined
          ? orders.latestOrderForChat(brandId, chatId)
          : orders.orderForChatByExternalId(brandId, chatId, normalizeOrderNumber(input.orderId));
        if (!order) return { found: false, reason: 'no_orders' };
        return {
          found: true,
          order: {
            externalId: order.externalId,
            ...(order.orderNumber ? { orderNumber: order.orderNumber } : {}),
            provider: order.provider,
            status: order.status,
            totalCents: order.totalCents,
            currency: order.currency,
            items: order.items,
            updatedAt: order.updatedAt
          },
          // #943: present only with an owner-set window and an order still on its way.
          ...withEstimate(estimatedDelivery(order, pipeline.getConfig(brandId).deliveryEstimateDays))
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
    customerLane: 'excluded',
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
    customerLane: 'excluded',
    scope: 'sales:write',
    description: 'Apply a catalog feed sync; price swings beyond the source threshold stay held for owner review in the dashboard',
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
      const result = await syncCatalogFeed(catalog, brandId, sourceId, { content, dryRun: false });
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
        if (!chatId) {
          // #509: a refusal the model is told about is still invisible to the owner.
          logEvent('info', 'sales_followup_not_scheduled', { reason: 'unknown_contact', via: 'tool' });
          return { scheduled: false, reason: 'unknown_contact' };
        }
        const result = scheduleSalesFollowUp(
          { followups, resolveContact: resolveFollowUpContact, followUpTemplate: pipeline.getConfig(brandId).followUpTemplate },
          { brandId, chatId, reason, dueAt: Date.now() + delayHours * 3_600_000, sourceWorkflowId: ctx.workflowId }
        );
        // #509: the automatic path already logs a refused follow-up (sales-agent); the tool
        // path returned the refusal to the model and nothing else, so a brand with no approved
        // template lost every follow-up the assistant promised without a trace. Same event
        // name, `via` tells the two paths apart, `chat` stays hashed.
        if (!result.scheduled) {
          logEvent('info', 'sales_followup_not_scheduled', { reason: result.reason, via: 'tool', chat: hashChatId(chatId) });
        }
        return result;
      }
    });
  }
}
