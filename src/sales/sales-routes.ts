import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';
import type { Context, Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import type { SalesCatalogStore } from './catalog-store';
import { CatalogFeedError, syncCatalogFeed } from './catalog-feed';
import type { SalesOrdersStore } from './orders-store';
import { createStoreOrderFetcher, getStoreAdapter, intakeStoreWebhook, MAX_STORE_WEBHOOK_BYTES, processPendingStoreEvents } from './store-webhooks';
import { FETCHABLE_STORE_PROVIDERS, STORE_CREDENTIAL_KEY_ENV, sealStoreToken, validateStoreCredentialInput } from './store-credentials';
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
  isFeedFormat,
  isRecurringPeriod,
  isSalesDialect,
  isSalesPersonaStyle,
  isSalesStage,
  type CatalogItem,
  type FeedFieldMapping,
  type RadarAlertSettings,
  type SalesDealState,
  type SalesPlaybookConfig,
  type SalesStage
} from './types';

const validBrand = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);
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
    /** #462: commercial proposals; absent in runtimes without the proposal store. */
    proposals?: { store: ProposalStore; brandId: string; owner: (context: Context) => boolean };
    /** #464: seals store API tokens; absent means credentials cannot be saved. */
    storeCredentialKey?: Buffer;
    /** #464 test seam: the HTTP client the store API fetch uses. */
    storeApiFetch?: typeof fetch;
  }
): void {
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
      return c.json({ settings: deps.pipeline.savePipelineSettings(brandId, patch) });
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
      return c.json(timeline);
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
      const result = intakeStoreWebhook({ orders }, { brandId, provider, rawBody, signature });
      if (result.status !== 200) return c.json({ error: result.error ?? 'Webhook rejected' }, result.status);
      void processPendingStoreEvents({ orders, pipeline: deps.pipeline, fetchOrder }).catch((err) => {
        logEvent('warn', 'store_webhook_drain_failed', { error: describeError(err) });
      });
      return c.json({ received: true, duplicate: result.duplicate ?? false, eventId: result.eventId });
    });
  }
}
