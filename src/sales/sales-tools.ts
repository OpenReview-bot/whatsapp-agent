import { isRecord } from '../mcp/records';
import type { ToolRegistry } from '../agent/tools';
import type { FollowUpStore } from '../agent/follow-ups';
import type { SalesCatalogStore } from './catalog-store';
import type { SalesPipelineStore } from './pipeline-store';
import { LossReasonRequiredError } from './pipeline-store';
import { isRecurringPeriod, isSalesStage, type RecurringPeriod, type SalesStage } from './types';
import { proactiveDeliveryOff, scheduleSalesFollowUp, type SalesFollowUpContactResolver } from './follow-up-routing';

const optionalCents = (v: unknown): v is number | undefined =>
  v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
const optionalEpoch = optionalCents;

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
    description: 'Persist updated CRM deal stage, intent score, recommended SKUs, forecast fields (value, currency, expected close, probability, recurring) and next best action. A lost stage only proposes a taxonomy loss reason for owner confirmation; it never marks the deal lost by itself.',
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
    validate: (v): v is {
      chatId: string;
      stage: SalesStage;
      intentScore: number;
      recommendedSkus?: string[];
      quotedTotalCents?: number;
      nextBestAction: string;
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
      (v.lostReason === undefined || (typeof v.lostReason === 'string' && v.lostReason.length <= 40)),
    execute: async (input) => {
      const existing = pipeline.getDeal(brandId, input.chatId);
      const base = {
        brandId,
        chatId: input.chatId,
        intentScore: input.intentScore,
        detectedSignals: existing?.detectedSignals ?? [],
        activeObjection: existing?.activeObjection,
        recommendedSkus: input.recommendedSkus ?? existing?.recommendedSkus ?? [],
        quotedTotalCents: input.quotedTotalCents ?? existing?.quotedTotalCents,
        discountAppliedPct: existing?.discountAppliedPct ?? 0,
        nextBestAction: input.nextBestAction,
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
      if (input.stage === 'lost' && existing?.stage !== 'lost') {
        // #465: agent proposes, owner confirms. Persist the non-loss fields at
        // the current stage, then file the loss_confirmation inbox entry.
        const deal = pipeline.upsertDeal({ ...base, stage: existing?.stage ?? 'discovery' }, { actor: 'sales_tool' });
        try {
          const proposal = pipeline.proposeLossConfirmation(brandId, input.chatId, input.lostReason ?? 'other', 'sales_tool');
          return { held: true, reason: 'loss_confirmation', proposedReason: proposal.proposedReason, proposalId: proposal.id, deal };
        } catch (error) {
          if (error instanceof LossReasonRequiredError) return { held: true, reason: error.code, validReasons: error.validReasons, deal };
          throw error;
        }
      }
      return pipeline.upsertDeal({ ...base, stage: input.stage }, { actor: 'sales_tool' });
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
    execute: async (input) => pipeline.proposeNextAction(brandId, { ...input, actor: 'sales_tool' })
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
