import { InvalidDeliveryEstimateError, parseDeliveryEstimate } from './delivery-estimate';
import type { Context, Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';
import type { SalesCatalogStore } from './catalog-store';
import type { SalesOrdersStore } from './orders-store';
import type { OrderCancellationStore } from './order-cancellation-store';
import {
  InvalidDealFieldError,
  InvalidPipelineSettingsError,
  InvalidSalesConfigError,
  LossReasonRequiredError,
  StageTransitionError,
  type PipelineSettingsPatch,
  type SalesPipelineStore
} from './pipeline-store';
import type { SalesAgent } from './sales-agent';
import type { ProposalStore } from './proposal-store';
import { decideProposal, ProposalDecisionError } from './proposal-decisions';
import { previewProposalCatalog } from './proposal-catalog-preview';
import { isLossCategory } from './pipeline-intelligence';
import {
  isRecurringPeriod,
  isSalesDialect,
  isSalesPersonaStyle,
  isSalesStage,
  type CatalogItem,
  type RadarAlertSettings,
  type SalesDealState,
  type SalesPlaybookConfig,
  type SalesStage
} from './types';
import { registerSalesFeedRoutes, validBrand } from './sales-feed-routes';

const validChat = (id: string) => id.length > 0 && id.length <= 128;

function dealErrorStatus(error: unknown): { body: { error: string | StageTransitionError['teaching']; code?: string; validReasons?: string[] }; status: 400 | 404 | 409 } | null {
  if (error instanceof StageTransitionError) return { body: { error: error.teaching }, status: 409 };
  if (error instanceof LossReasonRequiredError) {
    return { body: { error: error.message, code: error.code, validReasons: error.validReasons }, status: 400 };
  }
  if (error instanceof InvalidDealFieldError || error instanceof InvalidPipelineSettingsError) {
    return { body: { error: error.message, code: error.code }, status: 400 };
  }
  if (error instanceof Error && /not found/i.test(error.message)) {
    return { body: { error: error.message }, status: 404 };
  }
  if (error instanceof Error && /already resolved|Only a closed deal/i.test(error.message)) {
    return { body: { error: error.message }, status: 400 };
  }
  return null;
}

function parseStageNumberMap(raw: unknown): Partial<Record<SalesStage, number>> | null {
  if (!isRecord(raw)) return null;
  const out: Partial<Record<SalesStage, number>> = {};
  for (const [stage, value] of Object.entries(raw)) {
    if (!isSalesStage(stage) || typeof value !== 'number' || !Number.isFinite(value)) return null;
    out[stage] = value;
  }
  return out;
}

/** What the sales routes need; the optional stores are absent in runtimes without them. */
export interface SalesRoutesDeps {
  catalog: SalesCatalogStore;
  pipeline: SalesPipelineStore;
  salesAgent?: SalesAgent;
  /** #464: store orders + webhook intake; absent in runtimes without the orders store. */
  orders?: SalesOrdersStore;
  /** #944: cancellation requests, so an order's timeline shows its request and the owner's decision. */
  cancellations?: Pick<OrderCancellationStore, 'forOrder'>;
  /** #462: commercial proposals; absent in runtimes without the proposal store. */
  proposals?: { store: ProposalStore; brandId: string; owner: (context: Context) => boolean };
  /** #464: seals store API tokens; absent means credentials cannot be saved. */
  storeCredentialKey?: Buffer;
  /** #464 test seam: the HTTP client the store API fetch uses. */
  storeApiFetch?: typeof fetch;
  /** #903: unified append-only audit log for sales pipeline settings edits. */
  settingsAudit?: AuditRecorder;
}

export function registerSalesRoutes(app: Hono, deps: SalesRoutesDeps): void {
  app.get('/api/brands/:brandId/sales/config', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ config: deps.pipeline.getConfigView(brandId) });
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
    // #943: {minDays, maxDays} sets the delivery window, null clears it; the store validates it.
    if (raw.deliveryEstimateDays !== undefined) {
      try {
        patch.deliveryEstimateDays = parseDeliveryEstimate(raw.deliveryEstimateDays);
      } catch (error) {
        if (error instanceof InvalidDeliveryEstimateError) return c.json({ error: error.message }, 400);
        throw error;
      }
    }
    if (typeof raw.valueProposition === 'string' && raw.valueProposition.trim().length <= 500) {
      patch.valueProposition = raw.valueProposition.trim();
    }
    if (typeof raw.guaranteeStatement === 'string' && raw.guaranteeStatement.trim().length <= 500) {
      patch.guaranteeStatement = raw.guaranteeStatement.trim();
    }
    try {
      const config = deps.pipeline.saveConfig(brandId, patch);
      // #459: sales text edits land as campaign drafts; publish moves the live text.
      return c.json({ config, campaignDraftId: deps.pipeline.getCampaignDraftId() ?? null });
    } catch (error) {
      if (error instanceof InvalidSalesConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.get('/api/brands/:brandId/sales/catalog', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const q = c.req.query('q');
    const limitParam = Number(c.req.query('limit'));
    const limit = Number.isSafeInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 100;
    const items = q ? deps.catalog.searchItems(brandId, q, 50) : deps.catalog.listItems(brandId, limit);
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

  // #460: append-only stage history for one deal.
  app.get('/api/brands/:brandId/sales/pipeline/:chatId/transitions', (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !chatId || chatId.length > 128) {
      return c.json({ error: 'Invalid deal identity' }, 400);
    }
    if (!deps.pipeline.getDeal(brandId, chatId)) return c.json({ error: 'Deal not found' }, 404);
    return c.json({ transitions: deps.pipeline.listStageTransitions(brandId, chatId) });
  });

  // #465 remainder: active executive radar alerts and their decision ledger.
  app.get('/api/brands/:brandId/sales/pipeline/radar-alerts', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({
      alerts: deps.pipeline.listActiveRadarAlerts(brandId),
      recentEvents: deps.pipeline.listRadarAlertEvents(brandId, undefined, 50)
    });
  });

  // #465 pipeline intelligence: forecast, calibration, losses, at-risk radar.
  app.get('/api/brands/:brandId/sales/pipeline/intelligence', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json(deps.pipeline.getIntelligence(brandId));
  });

  // Commercial quotes are private; open-loopback access used by older tools isn't enough.
  const proposalScope = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!deps.proposals) return c.json({ error: 'Proposals unavailable' }, 404);
    if (!deps.proposals.owner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (c.req.param('brandId') !== deps.proposals.brandId) return c.json({ error: 'Proposals unavailable' }, 404);
    return deps.proposals;
  };

  app.get('/api/brands/:brandId/sales/proposals', (c) => {
    const scope = proposalScope(c);
    if (scope instanceof Response) return scope;
    return c.json({ proposals: scope.store.listProposals(scope.brandId) });
  });

  app.get('/api/brands/:brandId/sales/proposals/:proposalId/catalog-preview', (c) => {
    const scope = proposalScope(c);
    if (scope instanceof Response) return scope;
    const proposalId = c.req.param('proposalId');
    if (!validChat(proposalId)) return c.json({ error: 'Invalid proposal identity' }, 400);
    const proposal = scope.store.getProposal(scope.brandId, proposalId);
    if (!proposal) return c.json({ error: 'Proposal not found' }, 404);
    if (proposal.status !== 'draft') return c.json({ error: 'Only draft proposals use current catalog terms' }, 409);
    try {
      return c.json(previewProposalCatalog(proposal, (brand, sku) => deps.catalog.getItem(brand, sku)));
    } catch {
      return c.json({ error: 'Catalog preview unavailable' }, 503);
    }
  });
  app.get('/api/brands/:brandId/sales/proposals/:proposalId', (c) => {
    const scope = proposalScope(c);
    if (scope instanceof Response) return scope;
    const proposalId = c.req.param('proposalId');
    if (!validChat(proposalId)) return c.json({ error: 'Invalid proposal identity' }, 400);
    const proposal = scope.store.getProposal(scope.brandId, proposalId);
    if (!proposal) return c.json({ error: 'Proposal not found' }, 404);
    return c.json({ proposal, versions: scope.store.versions(scope.brandId, proposal.number) });
  });

  // #462: the customer's answer. Accepting moves the deal to post_sale; a deal that cannot be
  // advanced does not undo the acceptance. Declining leaves the deal and its value untouched.
  const decide = (decision: 'accepted' | 'declined') => async (c: Context) => {
    const scope = proposalScope(c);
    if (scope instanceof Response) return scope;
    const proposalId = c.req.param('proposalId');
    if (!proposalId || !validChat(proposalId)) return c.json({ error: 'Invalid proposal identity' }, 400);
    const raw: unknown = await c.req.json().catch(() => ({}));
    const reason = isRecord(raw) && typeof raw.reason === 'string' ? raw.reason : undefined;
    try {
      return c.json(decideProposal(
        { proposals: scope.store, pipeline: deps.pipeline },
        { brandId: scope.brandId, proposalId, decision, ...(reason ? { reason } : {}) }
      ));
    } catch (error) {
      if (error instanceof ProposalDecisionError) {
        return c.json({ error: error.message, code: error.code }, error.code === 'not_found' ? 404 : 409);
      }
      throw error;
    }
  };

  app.post('/api/brands/:brandId/sales/proposals/:proposalId/accept', decide('accepted'));
  app.post('/api/brands/:brandId/sales/proposals/:proposalId/decline', decide('declined'));

  app.get('/api/brands/:brandId/sales/pipeline/settings', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ settings: deps.pipeline.getPipelineSettings(brandId), lossReasons: deps.pipeline.listLossReasons(brandId) });
  });

  app.put('/api/brands/:brandId/sales/pipeline/settings', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw)) return c.json({ error: 'Invalid pipeline settings payload' }, 400);
    const patch: PipelineSettingsPatch = {};
    if (raw.stageProbabilities !== undefined) {
      const map = parseStageNumberMap(raw.stageProbabilities);
      if (!map) return c.json({ error: 'stageProbabilities must map stages to numbers' }, 400);
      patch.stageProbabilities = map;
    }
    if (raw.coolingDays !== undefined) {
      const map = parseStageNumberMap(raw.coolingDays);
      if (!map) return c.json({ error: 'coolingDays must map stages to numbers' }, 400);
      patch.coolingDays = map;
    }
    if (raw.probabilitySource !== undefined) {
      if (raw.probabilitySource !== 'stage' && raw.probabilitySource !== 'intent_when_present') {
        return c.json({ error: 'probabilitySource must be stage or intent_when_present' }, 400);
      }
      patch.probabilitySource = raw.probabilitySource;
    }
    for (const field of ['calibrationWindowDays', 'calibrationSampleFloor', 'monthlyGoalCents', 'quoteValidityDays'] as const) {
      const value = raw[field];
      if (value !== undefined) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return c.json({ error: `${field} must be a number` }, 400);
        patch[field] = value;
      }
    }
    if (raw.monthlyGoalCurrency !== undefined) {
      if (typeof raw.monthlyGoalCurrency !== 'string') return c.json({ error: 'monthlyGoalCurrency must be a string' }, 400);
      patch.monthlyGoalCurrency = raw.monthlyGoalCurrency;
    }
    if (raw.stageChecklists !== undefined) {
      if (!isRecord(raw.stageChecklists)) return c.json({ error: 'stageChecklists must map stages to item lists' }, 400);
      const checklists: Partial<Record<SalesStage, string[]>> = {};
      for (const [stage, items] of Object.entries(raw.stageChecklists)) {
        if (!isSalesStage(stage) || !Array.isArray(items) || items.some((i) => typeof i !== 'string')) {
          return c.json({ error: 'stageChecklists must map stages to item lists' }, 400);
        }
        checklists[stage] = items.filter((i): i is string => typeof i === 'string');
      }
      patch.stageChecklists = checklists;
    }
    if (raw.radarAlerts !== undefined) {
      if (!isRecord(raw.radarAlerts)) return c.json({ error: 'radarAlerts must be an object' }, 400);
      const radarAlerts: Partial<RadarAlertSettings> = {};
      if (raw.radarAlerts.enabled !== undefined) {
        if (typeof raw.radarAlerts.enabled !== 'boolean') return c.json({ error: 'radarAlerts.enabled must be a boolean' }, 400);
        radarAlerts.enabled = raw.radarAlerts.enabled;
      }
      if (raw.radarAlerts.minSeverityScore !== undefined) {
        if (typeof raw.radarAlerts.minSeverityScore !== 'number' || !Number.isFinite(raw.radarAlerts.minSeverityScore)) {
          return c.json({ error: 'radarAlerts.minSeverityScore must be a number' }, 400);
        }
        radarAlerts.minSeverityScore = raw.radarAlerts.minSeverityScore;
      }
      if (raw.radarAlerts.cooldownMinutes !== undefined) {
        if (typeof raw.radarAlerts.cooldownMinutes !== 'number' || !Number.isFinite(raw.radarAlerts.cooldownMinutes)) {
          return c.json({ error: 'radarAlerts.cooldownMinutes must be a number' }, 400);
        }
        radarAlerts.cooldownMinutes = raw.radarAlerts.cooldownMinutes;
      }
      patch.radarAlerts = radarAlerts;
    }
    try {
      const before = deps.pipeline.getPipelineSettings(brandId);
      const saved = deps.pipeline.savePipelineSettings(brandId, patch);
      emitAuditSafely(deps.settingsAudit, {
        actor: 'owner',
        resourceType: 'settings',
        resourceId: `sales-pipeline:${brandId}`,
        action: 'update',
        before,
        after: saved,
        summary: `Sales pipeline settings (${brandId})`,
      });
      return c.json({ settings: saved });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.post('/api/brands/:brandId/sales/pipeline/loss-reasons', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw) || typeof raw.code !== 'string' || !isLossCategory(raw.category) || typeof raw.label !== 'string') {
      return c.json({ error: 'Loss reason needs code, category and label' }, 400);
    }
    try {
      const reason = deps.pipeline.upsertLossReason(brandId, {
        code: raw.code,
        category: raw.category,
        label: raw.label,
        active: raw.active !== false
      });
      return c.json({ reason }, 201);
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.get('/api/brands/:brandId/sales/pipeline/next-actions', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ inbox: deps.pipeline.listNextActionInbox(brandId) });
  });

  app.post('/api/brands/:brandId/sales/pipeline/next-actions/:proposalId/resolve', async (c) => {
    const brandId = c.req.param('brandId');
    const proposalId = Number(c.req.param('proposalId'));
    if (!validBrand(brandId) || !Number.isSafeInteger(proposalId) || proposalId < 1) {
      return c.json({ error: 'Invalid proposal' }, 400);
    }
    const raw: unknown = await c.req.json().catch(() => ({}));
    const body = isRecord(raw) ? raw : {};
    try {
      const proposal = deps.pipeline.resolveNextAction(brandId, proposalId, {
        chatId: typeof body.chatId === 'string' ? body.chatId : undefined,
        dismiss: body.dismiss === true,
        actor: 'owner'
      });
      return c.json({ proposal });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.get('/api/brands/:brandId/sales/pipeline/:chatId/events', (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !validChat(chatId)) return c.json({ error: 'Invalid deal identity' }, 400);
    if (!deps.pipeline.getDeal(brandId, chatId)) return c.json({ error: 'Sales deal not found' }, 404);
    return c.json({
      events: deps.pipeline.listDealEvents(brandId, chatId),
      timeInStage: deps.pipeline.getTimeInStage(brandId, chatId)
    });
  });

  app.put('/api/brands/:brandId/sales/pipeline/:chatId', async (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !validChat(chatId)) return c.json({ error: 'Invalid deal identity' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw)) return c.json({ error: 'Invalid deal payload' }, 400);
    const patch: Partial<Pick<SalesDealState, 'valueCents' | 'currency' | 'expectedCloseAt' | 'probabilityPct' | 'recurringValueCents' | 'recurringPeriod' | 'quoteExpiresAt' | 'nextBestAction' | 'nextActionDueAt' | 'nextActionState' | 'quotedTotalCents' | 'wonReason'>> = {};
    for (const field of ['valueCents', 'expectedCloseAt', 'probabilityPct', 'recurringValueCents', 'quoteExpiresAt', 'nextActionDueAt', 'quotedTotalCents'] as const) {
      const value = raw[field];
      if (value !== undefined) {
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
          return c.json({ error: `${field} must be a number or null` }, 400);
        }
        patch[field] = value === null ? undefined : value;
      }
    }
    if (raw.currency !== undefined) {
      if (raw.currency !== null && typeof raw.currency !== 'string') return c.json({ error: 'currency must be a string or null' }, 400);
      patch.currency = raw.currency === null ? undefined : raw.currency;
    }
    if (raw.recurringPeriod !== undefined) {
      if (raw.recurringPeriod !== null && !isRecurringPeriod(raw.recurringPeriod)) return c.json({ error: 'recurringPeriod is invalid' }, 400);
      patch.recurringPeriod = raw.recurringPeriod === null ? undefined : raw.recurringPeriod;
    }
    if (raw.nextBestAction !== undefined) {
      if (typeof raw.nextBestAction !== 'string' || raw.nextBestAction.length > 300) return c.json({ error: 'nextBestAction must be a string up to 300 chars' }, 400);
      patch.nextBestAction = raw.nextBestAction;
    }
    if (raw.nextActionState !== undefined) {
      if (raw.nextActionState !== 'none' && raw.nextActionState !== 'open' && raw.nextActionState !== 'done' && raw.nextActionState !== 'proposed') {
        return c.json({ error: 'nextActionState is invalid' }, 400);
      }
      patch.nextActionState = raw.nextActionState;
    }
    if (raw.wonReason !== undefined) {
      if (typeof raw.wonReason !== 'string') return c.json({ error: 'wonReason must be a string' }, 400);
      patch.wonReason = raw.wonReason;
    }
    try {
      return c.json({ deal: deps.pipeline.updateDealFields(brandId, chatId, patch, 'owner') });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.post('/api/brands/:brandId/sales/pipeline/:chatId/lost', async (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !validChat(chatId)) return c.json({ error: 'Invalid deal identity' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw) || typeof raw.reason !== 'string' || !raw.reason) {
      return c.json({ error: 'A taxonomy loss reason is required', code: 'loss_reason_required', validReasons: deps.pipeline.listLossReasons(brandId).filter((r) => r.active).map((r) => r.code) }, 400);
    }
    try {
      return c.json({ deal: deps.pipeline.confirmLost(brandId, chatId, raw.reason, 'owner') });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.post('/api/brands/:brandId/sales/pipeline/:chatId/won', async (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !validChat(chatId)) return c.json({ error: 'Invalid deal identity' }, 400);
    const raw: unknown = await c.req.json().catch(() => ({}));
    const wonReason = isRecord(raw) && typeof raw.wonReason === 'string' ? raw.wonReason : undefined;
    try {
      return c.json({ deal: deps.pipeline.confirmWon(brandId, chatId, wonReason, 'owner') });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.post('/api/brands/:brandId/sales/pipeline/:chatId/reopen', async (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !validChat(chatId)) return c.json({ error: 'Invalid deal identity' }, 400);
    const raw: unknown = await c.req.json().catch(() => ({}));
    const reason = isRecord(raw) && typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : 'owner reopened';
    try {
      return c.json({ deal: deps.pipeline.reopenDeal(brandId, chatId, reason, 'owner') });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  app.get('/api/brands/:brandId/sales/pipeline/:chatId/checklist', (c) => {
    const { brandId, chatId } = c.req.param();
    if (!validBrand(brandId) || !validChat(chatId)) return c.json({ error: 'Invalid deal identity' }, 400);
    if (!deps.pipeline.getDeal(brandId, chatId)) return c.json({ error: 'Sales deal not found' }, 404);
    return c.json({ items: deps.pipeline.listChecklist(brandId, chatId) });
  });

  app.post('/api/brands/:brandId/sales/pipeline/:chatId/checklist/:itemId/toggle', async (c) => {
    const { brandId, chatId, itemId } = c.req.param();
    const id = Number(itemId);
    if (!validBrand(brandId) || !validChat(chatId) || !Number.isSafeInteger(id) || id < 1) {
      return c.json({ error: 'Invalid checklist identity' }, 400);
    }
    const raw: unknown = await c.req.json().catch(() => ({}));
    const done = isRecord(raw) ? raw.done !== false : true;
    try {
      return c.json({ item: deps.pipeline.toggleChecklistItem(brandId, chatId, id, done) });
    } catch (error) {
      const mapped = dealErrorStatus(error);
      if (mapped) return c.json(mapped.body, mapped.status);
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

  registerSalesFeedRoutes(app, deps);
}
