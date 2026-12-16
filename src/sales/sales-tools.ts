import { isRecord } from '../mcp/records';
import type { ToolRegistry } from '../agent/tools';
import type { FollowUpStore } from '../agent/follow-ups';
import type { SalesCatalogStore } from './catalog-store';
import type { SalesPipelineStore } from './pipeline-store';
import { isSalesStage, type SalesStage } from './types';
import { proactiveDeliveryOff, scheduleSalesFollowUp, type SalesFollowUpContactResolver } from './follow-up-routing';

export interface RegisterSalesToolsDeps {
  registry: ToolRegistry;
  brandId: string;
  catalog: SalesCatalogStore;
  pipeline: SalesPipelineStore;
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
