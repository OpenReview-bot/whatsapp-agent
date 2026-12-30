import { BASE_URL, brandPath, brandRequest, isRecordObj, type BrandScope } from './http';

/**
 * The sales agent's owner API (playbook, catalog and store sync, orders, pipeline, radar alerts,
 * attribution and simulation) and the DTOs it returns. Split out of client.ts for #270, which
 * re-exports everything here.
 */

/** #509: follow-ups cannot be scheduled with the current config; null when they can. */
export interface SalesFollowUpConfigWarningDto {
  code: 'missing_template' | 'invalid_template';
  reason: 'no_followup_template' | 'invalid_followup_template';
  message: string;
  field: 'followUpTemplate';
}

export interface SalesPlaybookConfigDto {
  brandId: string;
  enabled: boolean;
  personaStyle: 'consultative_closer' | 'warm_advisor' | 'direct_deal_maker';
  dialect: 'ar-EG' | 'ar-SA' | 'en';
  maxDiscountPct: number;
  requireApprovalAboveCents: number;
  autoFollowUpHours: number;
  followUpTemplate: string;
  valueProposition: string;
  guaranteeStatement: string;
  updatedAt: number;
  followUpConfigWarning: SalesFollowUpConfigWarningDto | null;
}

export interface SalesCatalogItemDto {
  sku: string;
  name: string;
  category: string;
  priceCents: number;
  currency: string;
  stockCount: number;
  benefits: string[];
  anchorPriceCents?: number;
  externalId?: string;
  imageUrls?: string[];
  source?: 'manual' | 'feed' | 'store';
  feedSourceId?: string;
  active?: boolean;
  syncedAt?: number;
  presentationText?: string;
}

export interface CatalogFeedSourceDto {
  id: string;
  brandId: string;
  name: string;
  url?: string;
  format: 'json' | 'csv' | 'xml' | 'auto';
  mapping: Record<string, string>;
  currency: string;
  priceSwingThresholdPct: number;
  syncIntervalMinutes: number;
  enabled: boolean;
  lastSyncAt?: number;
  lastSyncStatus?: 'planned' | 'applied' | 'failed';
}

export interface FeedPlanSummaryDto {
  added: number;
  changed: number;
  retired: number;
  unchanged: number;
  rejected: number;
  swingsHeld: number;
}

export interface FeedPlanChangeDto {
  sku: string;
  externalId: string;
  kind: 'added' | 'changed' | 'retired' | 'unchanged';
  before?: { priceCents: number; stockCount: number; name: string };
  after?: SalesCatalogItemDto;
  priceSwingPct?: number | null;
  swingHeld?: boolean;
  confirmationId?: string;
}

export interface CatalogSyncRunDto {
  id: string;
  sourceId: string;
  startedAt: number;
  finishedAt?: number;
  status: 'planned' | 'applied' | 'failed';
  dryRun: boolean;
  summary: FeedPlanSummaryDto;
  heldSwings: string[];
  rejections?: Array<{ rowIndex: number; externalId?: string; reason: string }>;
  error?: string;
}

export interface FeedPlanDto {
  sourceId: string;
  generatedAt: number;
  totalRows: number;
  changes: FeedPlanChangeDto[];
  rejections: Array<{ rowIndex: number; externalId?: string; reason: string }>;
  warnings: Array<{ rowIndex: number; externalId?: string; reason: string }>;
  summary: FeedPlanSummaryDto;
}

export interface CatalogSyncHealthDto {
  sources: Array<{
    source: CatalogFeedSourceDto;
    lastRun?: CatalogSyncRunDto;
    activeItems: number;
    retiredItems: number;
    staleItems: number;
  }>;
  totalStaleItems: number;
  totalRetiredItems: number;
}

export interface StoreEventSummaryDto {
  id: string;
  provider: string;
  eventId: string;
  eventType: string;
  status: 'pending' | 'processed' | 'ignored' | 'failed';
  error?: string;
  receivedAt: number;
  processedAt?: number;
}

export interface StoreEventCountsDto {
  byStatus: Record<'pending' | 'processed' | 'ignored' | 'failed', number>;
  idOnlyIgnored: number;
  lastEventAt?: number;
}

export interface OrderTimelineEntryDto {
  kind: 'order_created' | 'payment_confirmed' | 'store_event' | 'order_updated' | 'cancellation_requested' | 'cancellation_approved' | 'cancellation_rejected';
  at: number;
  eventType?: string;
  status?: string;
  error?: string;
}

export interface OrderTimelineDto {
  order: SalesOrderDto;
  entries: OrderTimelineEntryDto[];
}

export interface SalesOrderDto {
  id: string;
  provider: string;
  externalId: string;
  chatId?: string;
  phone?: string;
  customerName?: string;
  status: string;
  totalCents: number;
  currency: string;
  items: Array<{ sku?: string; name: string; qty: number; priceCents: number }>;
  parked: boolean;
  parkedReason?: string;
  paidAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** #1044: the store providers an older server supports, before it lists its own. */
export const DEFAULT_STORE_PROVIDERS = ['generic', 'nuvemshop', 'tiendanube'];

export interface StoreConnectionDto {
  id: string;
  provider: string;
  enabled: boolean;
  createdAt: number;
  /** #464: store API credentials are saved (write-only; never returned). */
  apiCredentialsConfigured?: boolean;
}

export interface SalesQualificationDto {
  budget?: string;
  authority?: string;
  need?: string;
  timeline?: string;
}

export interface SalesDealDto {
  brandId: string;
  chatId: string;
  stage: string;
  intentScore: number;
  detectedSignals: string[];
  activeObjection?: string;
  recommendedSkus: string[];
  quotedTotalCents?: number;
  discountAppliedPct: number;
  nextBestAction: string;
  qualification?: SalesQualificationDto;
  qualified?: boolean;
  turnCount: number;
  lastUpdatedAt: number;
  valueCents?: number;
  currency?: string;
  expectedCloseAt?: number;
  stageEnteredAt: number;
  createdAt: number;
  lostReason?: string;
  lostFromStage?: string;
  wonReason?: string;
  outcomeAt?: number;
  nextActionDueAt?: number;
  nextActionState: string;
  recurringValueCents?: number;
  recurringPeriod?: string;
  probabilityPct?: number;
  quoteExpiresAt?: number;
}

export interface SalesPipelineMetricsDto {
  totalDeals: number;
  avgIntentScore: number;
  totalQuotedCents: number;
  byStage: Record<string, number>;
  qualifiedDeals?: number;
  qualificationRate?: number;
  openDeals: number;
  atRiskCount: number;
  radarAlertCount?: number;
  weightedCentsByCurrency: Record<string, number>;
}

export interface CurrencyForecastDto {
  currency: string;
  openDeals: number;
  openValueCents: number;
  weightedCents: number;
  recurringMonthlyCents: number;
  recurringWeightedMonthlyCents: number;
  buckets: { month: string; deals: number; valueCents: number; weightedCents: number; recurringMonthlyCents: number; recurringWeightedMonthlyCents: number }[];
  semProbabilidade: { deals: number; valueCents: number };
  semData: { deals: number; valueCents: number; weightedCents: number };
  semValor: { deals: number };
  goal?: { goalCents: number; wonThisMonthCents: number; forecastThisMonthWeightedCents: number; progressPct: number };
}

export interface RadarAlertSettingsDto {
  enabled: boolean;
  minSeverityScore: number;
  cooldownMinutes: number;
}

export interface RadarAlertDto {
  brandId: string;
  chatId: string;
  status: string;
  severity: string;
  severityScore: number;
  peakSeverityScore: number;
  risks: { code: string; days: number; severity: string }[];
  stage: string;
  firstRaisedAt: number;
  lastEvaluatedAt: number;
  lastAlertedAt?: number;
  alertCount: number;
  nextDueAt?: number;
  resolvedAt?: number;
  resolvedReason?: string;
}

export interface PipelineSettingsDto {
  brandId: string;
  stageProbabilities: Record<string, number>;
  probabilitySource: 'stage' | 'intent_when_present';
  calibrationWindowDays: number;
  calibrationSampleFloor: number;
  coolingDays: Record<string, number>;
  monthlyGoalCents?: number;
  monthlyGoalCurrency?: string;
  quoteValidityDays: number;
  stageChecklists: Record<string, string[]>;
  radarAlerts: RadarAlertSettingsDto;
  updatedAt: number;
}

export interface LossReasonDto { code: string; category: string; label: string; active: boolean }

export interface NextActionProposalDto {
  id: number;
  seq: number;
  brandId: string;
  chatId: string | null;
  kind: 'next_action' | 'loss_confirmation';
  text: string;
  dueAt?: number;
  proposedReason?: string;
  status: string;
  inboxReason?: string;
  actor: string;
  createdAt: number;
}

export interface PipelineIntelligenceDto {
  forecast: { generatedAt: number; currencies: CurrencyForecastDto[]; warnings: string[] };
  calibration: { stage: string; sampleSize: number; wins: number; winRatePct: number | null; currentPct: number | null; suggestedPct: number | null; suppressed: boolean }[];
  intentCalibration: { deciles: { decile: number; rangeLabel: string; sampleSize: number; wins: number; actualRatePct: number | null; expectedMidpointPct: number; drift: boolean }[]; driftFlagged: boolean; sampleSize: number };
  losses: { reason: string; category: string; lostFromStage: string; currency: string; deals: number; valueCents: number }[];
  atRisk: {
    chatId: string; stage: string; risks: { code: string; days: number; severity: string }[]; severityScore: number;
    alert?: { severity: string; severityScore: number; alertCount: number; lastAlertedAt?: number; nextDueAt?: number };
  }[];
  radarAlerts: RadarAlertDto[];
  settings: PipelineSettingsDto;
  lossReasons: LossReasonDto[];
  inbox: NextActionProposalDto[];
}

export interface AttributionSettingsDto {
  stageEvents: Record<string, string>;
  windowsDays: { metaClick: number; metaSend: number; googleClick: number; googleSend: number };
  sendersEnabled: { meta: boolean; google: boolean };
  agentOriginEnabled: boolean;
}

export interface AttributionPlatformHealthDto {
  pending: number;
  sent: number;
  dead: number;
  suppressed: number;
  lastError?: string;
}

export interface AttributionLedgerRowDto {
  idempotencyKey: string;
  eventName: string;
  platform: 'meta' | 'google';
  state: string;
  attempts: number;
  nextAttemptAt: number;
  suppressionReason?: string;
  lastError?: string;
  clickIdKind?: string;
}

export interface AttributionCampaignRowDto {
  platform: string;
  campaign: string;
  conversations: number;
  qualifiedConversations: number;
  wonConversations: number;
  revenueCents: Record<string, number>;
  wonWithoutValue: number;
}

export interface AttributionReportDto {
  campaigns: AttributionCampaignRowDto[];
  unattributed: { conversations: number; wonConversations: number };
  zeroQualifiedCampaigns: string[];
  conversions?: AttributionLedgerRowDto[];
  suppression?: { optedOut: number; clickExpired: number; clickAgeUnknown: number };
  capture?: {
    pending: number; bound: number; expired: number;
    boundByPlatform: Record<string, number>;
  };
  health?: { meta: AttributionPlatformHealthDto; google: AttributionPlatformHealthDto };
}

export interface AttributionSettingsResponseDto {
  settings: AttributionSettingsDto;
  warnings: string[];
  configured: { meta: boolean; google: boolean };
}

export interface AgentVisibleOriginDto {
  platform: string;
  source?: string;
  medium?: string;
  campaign?: string;
}

export interface SalesSimulationDto {
  decision: {
    action: string;
    intent: string;
    replyText?: string;
    reasoning: string;
  };
  shouldSendImmediately: boolean;
  deal: SalesDealDto;
  analysis: {
    isSalesRelevant: boolean;
    signals: string[];
    objection?: string;
    tactic: string;
    recommendedStage: string;
  };
}

export const salesAgentApi = {
  async load(scope: BrandScope) {
    const [cfg, cat, pipe] = await Promise.all([
      brandRequest(scope, brandPath(scope, '/sales/config'), (v): v is { config: SalesPlaybookConfigDto } => isRecordObj(v) && isRecordObj(v.config)),
      brandRequest(scope, brandPath(scope, '/sales/catalog'), (v): v is { items: SalesCatalogItemDto[] } => isRecordObj(v) && Array.isArray(v.items)),
      brandRequest(scope, brandPath(scope, '/sales/pipeline'), (v): v is { deals: SalesDealDto[]; metrics: SalesPipelineMetricsDto } => isRecordObj(v) && Array.isArray(v.deals) && isRecordObj(v.metrics)),
    ]);
    return { config: cfg.config, items: cat.items, deals: pipe.deals, metrics: pipe.metrics };
  },
  getConfig(scope: BrandScope) {
    return brandRequest(scope, brandPath(scope, '/sales/config'), (v): v is { config: SalesPlaybookConfigDto } => isRecordObj(v) && isRecordObj(v.config));
  },
  saveConfig(scope: BrandScope, patch: Partial<SalesPlaybookConfigDto>) {
    return brandRequest(scope, brandPath(scope, '/sales/config'), (v): v is { config: SalesPlaybookConfigDto } => isRecordObj(v) && isRecordObj(v.config), 'PUT', patch);
  },
  upsertItem(scope: BrandScope, item: SalesCatalogItemDto) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog'), (v): v is { item: SalesCatalogItemDto } => isRecordObj(v) && isRecordObj(v.item), 'POST', item);
  },
  deleteItem(scope: BrandScope, sku: string) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/' + encodeURIComponent(sku)), (v): v is { deleted: boolean } => isRecordObj(v) && v.deleted === true, 'DELETE');
  },
  simulate(scope: BrandScope, text: string) {
    return brandRequest(scope, brandPath(scope, '/sales/simulate'), (v): v is SalesSimulationDto => isRecordObj(v) && isRecordObj(v.decision), 'POST', { text });
  },
  intelligence(scope: BrandScope) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/intelligence'), (v): v is PipelineIntelligenceDto => isRecordObj(v) && isRecordObj(v.forecast) && Array.isArray(v.atRisk));
  },
  savePipelineSettings(scope: BrandScope, patch: Partial<PipelineSettingsDto>) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/settings'), (v): v is { settings: PipelineSettingsDto } => isRecordObj(v) && isRecordObj(v.settings), 'PUT', patch);
  },
  attributionReport(scope: BrandScope) {
    return brandRequest(scope, `${BASE_URL}/sales/attribution/${encodeURIComponent(scope.brandId)}`,
      (v): v is AttributionReportDto => isRecordObj(v) && Array.isArray(v.campaigns));
  },
  attributionSettings(scope: BrandScope) {
    return brandRequest(scope, `${BASE_URL}/sales/attribution/${encodeURIComponent(scope.brandId)}/settings`,
      (v): v is AttributionSettingsResponseDto => isRecordObj(v) && isRecordObj(v.settings) && Array.isArray(v.warnings));
  },
  saveAttributionSettings(scope: BrandScope, patch: Partial<AttributionSettingsDto>) {
    return brandRequest(scope, `${BASE_URL}/sales/attribution/${encodeURIComponent(scope.brandId)}/settings`,
      (v): v is AttributionSettingsResponseDto => isRecordObj(v) && isRecordObj(v.settings) && Array.isArray(v.warnings), 'PUT', patch);
  },
  retryAttributionConversion(scope: BrandScope, idempotencyKey: string) {
    return brandRequest(scope, `${BASE_URL}/sales/attribution/${encodeURIComponent(scope.brandId)}/conversions/retry`,
      (v): v is { retried: boolean } => isRecordObj(v) && v.retried === true, 'POST', { idempotencyKey });
  },
  attributionOrigins(scope: BrandScope, chatIds: string[]) {
    const query = chatIds.map(encodeURIComponent).join(',');
    return brandRequest(scope, `${BASE_URL}/sales/attribution/${encodeURIComponent(scope.brandId)}/origins?chatIds=${query}`,
      (v): v is { origins: Record<string, AgentVisibleOriginDto | undefined> } => isRecordObj(v) && isRecordObj(v.origins));
  },
  updateDeal(scope: BrandScope, chatId: string, patch: Record<string, unknown>) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/' + encodeURIComponent(chatId)), (v): v is { deal: SalesDealDto } => isRecordObj(v) && isRecordObj(v.deal), 'PUT', patch);
  },
  confirmLost(scope: BrandScope, chatId: string, reason: string) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/' + encodeURIComponent(chatId) + '/lost'), (v): v is { deal: SalesDealDto } => isRecordObj(v) && isRecordObj(v.deal), 'POST', { reason });
  },
  confirmWon(scope: BrandScope, chatId: string, wonReason?: string) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/' + encodeURIComponent(chatId) + '/won'), (v): v is { deal: SalesDealDto } => isRecordObj(v) && isRecordObj(v.deal), 'POST', { wonReason });
  },
  reopenDeal(scope: BrandScope, chatId: string) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/' + encodeURIComponent(chatId) + '/reopen'), (v): v is { deal: SalesDealDto } => isRecordObj(v) && isRecordObj(v.deal), 'POST', {});
  },
  resolveProposal(scope: BrandScope, proposalId: number, body: { chatId?: string; dismiss?: boolean }) {
    return brandRequest(scope, brandPath(scope, '/sales/pipeline/next-actions/' + proposalId + '/resolve'), (v): v is { proposal: NextActionProposalDto } => isRecordObj(v) && isRecordObj(v.proposal), 'POST', body);
  },
  listFeedSources(scope: BrandScope) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/feed/sources'), (v): v is { sources: CatalogFeedSourceDto[] } => isRecordObj(v) && Array.isArray(v.sources));
  },
  createFeedSource(scope: BrandScope, source: Partial<CatalogFeedSourceDto> & { name: string }) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/feed/sources'), (v): v is { source: CatalogFeedSourceDto } => isRecordObj(v) && isRecordObj(v.source), 'POST', source);
  },
  updateFeedSource(scope: BrandScope, sourceId: string, patch: Partial<CatalogFeedSourceDto>) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/feed/sources/' + encodeURIComponent(sourceId)), (v): v is { source: CatalogFeedSourceDto } => isRecordObj(v) && isRecordObj(v.source), 'PUT', patch);
  },
  deleteFeedSource(scope: BrandScope, sourceId: string) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/feed/sources/' + encodeURIComponent(sourceId)), (v): v is { deleted: boolean } => isRecordObj(v) && v.deleted === true, 'DELETE');
  },
  planFeedSync(scope: BrandScope, sourceId: string, content?: string) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/feed/sources/' + encodeURIComponent(sourceId) + '/plan'), (v): v is { plan: FeedPlanDto; applied: boolean; heldSwings: string[]; run: CatalogSyncRunDto } => isRecordObj(v) && isRecordObj(v.plan), 'POST', content ? { content } : {});
  },
  applyFeedSync(scope: BrandScope, sourceId: string, options: { content?: string; confirmSwings?: string[] } = {}) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/feed/sources/' + encodeURIComponent(sourceId) + '/apply'), (v): v is { plan: FeedPlanDto; applied: boolean; heldSwings: string[]; run: CatalogSyncRunDto } => isRecordObj(v) && isRecordObj(v.plan), 'POST', options);
  },
  syncHealth(scope: BrandScope) {
    return brandRequest(scope, brandPath(scope, '/sales/catalog/sync-health'), (v): v is { health: CatalogSyncHealthDto; parkedOrders: number } => isRecordObj(v) && isRecordObj(v.health));
  },
  listSyncRuns(scope: BrandScope, sourceId?: string) {
    const query = sourceId ? `?sourceId=${encodeURIComponent(sourceId)}` : '';
    return brandRequest(scope, brandPath(scope, '/sales/catalog/sync-runs' + query), (v): v is { runs: CatalogSyncRunDto[] } => isRecordObj(v) && Array.isArray(v.runs));
  },
  catalogItems(scope: BrandScope, limit = 500) {
    return brandRequest(scope, brandPath(scope, `/sales/catalog?limit=${limit}`), (v): v is { items: SalesCatalogItemDto[] } => isRecordObj(v) && Array.isArray(v.items));
  },
  listStoreConnections(scope: BrandScope) {
    return brandRequest(scope, brandPath(scope, '/sales/store/connections'), (v): v is { connections: StoreConnectionDto[]; providers?: string[] } => isRecordObj(v) && Array.isArray(v.connections));
  },
  createStoreConnection(scope: BrandScope, provider: string, secret: string) {
    return brandRequest(scope, brandPath(scope, '/sales/store/connections'), (v): v is { connection: StoreConnectionDto; webhookPath: string } => isRecordObj(v) && isRecordObj(v.connection), 'POST', { provider, secret });
  },
  listOrders(scope: BrandScope, parked?: boolean) {
    const query = parked === undefined ? '' : `?parked=${parked ? '1' : '0'}`;
    return brandRequest(scope, brandPath(scope, '/sales/orders' + query), (v): v is { orders: SalesOrderDto[]; parkedCount: number } => isRecordObj(v) && Array.isArray(v.orders));
  },
  assignOrder(scope: BrandScope, orderId: string, target: { chatId?: string; phone?: string }) {
    return brandRequest(scope, brandPath(scope, '/sales/orders/' + encodeURIComponent(orderId) + '/assign'), (v): v is { order: SalesOrderDto } => isRecordObj(v) && isRecordObj(v.order), 'POST', target);
  },
  /** #464: write-only store API credentials; the token is never sent back. */
  saveStoreApiCredentials(scope: BrandScope, provider: string, storeId: string, accessToken: string) {
    return brandRequest(scope, brandPath(scope, '/sales/store/connections/' + encodeURIComponent(provider) + '/api-credentials'), (v): v is { connection: StoreConnectionDto } => isRecordObj(v) && isRecordObj(v.connection), 'PUT', { storeId, accessToken });
  },
  clearStoreApiCredentials(scope: BrandScope, provider: string) {
    return brandRequest(scope, brandPath(scope, '/sales/store/connections/' + encodeURIComponent(provider) + '/api-credentials'), (v): v is { connection: StoreConnectionDto } => isRecordObj(v) && isRecordObj(v.connection), 'DELETE');
  },
  deleteStoreConnection(scope: BrandScope, provider: string) {
    return brandRequest(scope, brandPath(scope, '/sales/store/connections/' + encodeURIComponent(provider)), (v): v is { deleted: boolean } => isRecordObj(v) && v.deleted === true, 'DELETE');
  },
  listStoreEvents(scope: BrandScope, provider?: string) {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : '';
    return brandRequest(scope, brandPath(scope, '/sales/store/events' + query), (v): v is { events: StoreEventSummaryDto[]; summary: StoreEventCountsDto } => isRecordObj(v) && Array.isArray(v.events) && isRecordObj(v.summary));
  },
  retryStoreEvent(scope: BrandScope, eventId: string) {
    return brandRequest(scope, brandPath(scope, '/sales/store/events/' + encodeURIComponent(eventId) + '/retry'), (v): v is { retried: boolean; eventId: string } => isRecordObj(v) && v.retried === true, 'POST', {});
  },
  /** #945: the delivery address of an order taken in the chat; each read is audited. */
  orderDeliveryAddress(scope: BrandScope, orderId: string) {
    return brandRequest(scope, brandPath(scope, '/sales/orders/' + encodeURIComponent(orderId) + '/delivery-address'), (v): v is { orderId: string; address: string } => isRecordObj(v) && typeof v.address === 'string');
  },
  orderTimeline(scope: BrandScope, orderId: string) {
    return brandRequest(scope, brandPath(scope, '/sales/orders/' + encodeURIComponent(orderId) + '/timeline'), (v): v is OrderTimelineDto => isRecordObj(v) && isRecordObj(v.order) && Array.isArray(v.entries));
  },
};
