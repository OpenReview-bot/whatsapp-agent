import { validateInteractivePayload, type InteractivePayload } from '../../../src/domain/interactive-message';
import {
  validateContactCardPayload, validateLiveShareStart, validateLiveShareUpdate, validateLocationPayload,
  type ContactCardPayload, type LocationPayload,
} from '../../../src/domain/location-contact-message';
import { validatePollPayload, type PollPayload } from '../../../src/domain/poll-message';
import type { CompactionDecision, CompactionOutcome, CompactionProposal, GroupPolicy, MessageContextResult, MessageSearchPage, MessageSearchQuery, VoiceProfile, CallRecord, ChatListResponse, ChatListSort, ChatMessage, ChatSummary, ContactStage, ConversationLifecycleEvent, ConversationStatus, GroupAuditDto, GroupJoinDecisionDto, GroupJoinPolicyDto, GroupJoinPolicyUpdateDto, GroupJoinRequestsDto, GroupMetadataDto, GroupParticipantOutcomeDto, GroupSettingsPatchDto, ModeratorPersona, PolicyConfig, SystemStatus, AgentDraft, AgentDecision, ContactDossier, WorkspaceStats, WorkspaceCleanResult, ContextBudgetStatus, ConversationFold, BroadcastCampaignSummary, BroadcastRecipient, EligibleBroadcastContact, BroadcastTransport, BroadcastApprovalMode, BroadcastRichContent, BroadcastAudienceFilter, MetaTemplateSummary, MetaTemplateSyncState, FablePatchDocumentDto, FablePatchPreviewResponse, FablePatchApplyResponse, FablePatchSnapshotSummary, FablePatchSchemaResponse, FablePatchGenerateResponse, FablePatchMode, FlywheelApplyResult, FlywheelLessonView, FlywheelOverview, FlywheelProposalView, FlywheelTraceView, RuleWindowView, OutboundHealth, StatusPostKind, StatusPostSummary, StatusPostView, VerificationDecisionView, VerificationStats, DesignedVoiceRecord } from './types';

/** #501 slice 2: a group mutation either executed or waits on owner confirmation. */
export interface GroupMutationResult {
  group?: GroupMetadataDto;
  refreshed?: boolean;
  changedFields?: string[];
  results?: GroupParticipantOutcomeDto[];
  added?: string[];
  refused?: Array<{ jid: string; reason: string }>;
  left?: boolean;
  confirmationRequired?: boolean;
  confirmationToken?: string;
  expiresAt?: number;
  summary?: { action: string; groupId: string; targets: string[]; destructiveReasons: string[] };
}

/** #258 slice 9: a designed voice is only usable with its consented record. */
function isDesignedVoiceRecord(value: unknown): value is DesignedVoiceRecord {
  if (!record(value) || value.provider !== 'google' || typeof value.providerVoiceId !== 'string' || !/^voice_[A-Za-z0-9_-]{1,154}$/.test(value.providerVoiceId)) return false;
  if (value.createdBy !== 'owner' && value.createdBy !== 'mcp') return false;
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) return false;
  const consent = value.consent;
  if (!record(consent) || consent.attested !== true || typeof consent.attestedAt !== 'string' || Number.isNaN(Date.parse(consent.attestedAt))) return false;
  // #258 slice 13: clone provenance and the clone consent statement
  // must agree; a cloned voice under the design statement is invalid.
  // #258 slice 14: retained samples require the retention consent
  // fields (plus donor retention consent for donor clones) and a
  // bounded expiry; non-retained records carry no retention fields.
  if (value.clone !== undefined) {
    const clone = value.clone;
    if (consent.statement !== 'voice-clone-consent-v1' || !record(clone)) return false;
    if (clone.sampleOwnership !== 'own_voice' && clone.sampleOwnership !== 'consented_donor') return false;
    if (typeof clone.sourceAudioSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(clone.sourceAudioSha256)) return false;
    if (typeof clone.consentAudioSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(clone.consentAudioSha256)) return false;
    if (clone.consentVerifiedByProvider !== true) return false;
    if (clone.samplesRetained === false) {
      return clone.retentionConsentAttested === undefined && clone.donorRetentionConsentAttested === undefined
        && clone.retainedAt === undefined && clone.retentionExpiresAt === undefined;
    }
    return clone.samplesRetained === true && clone.retentionConsentAttested === true
      && (clone.sampleOwnership !== 'consented_donor' || clone.donorRetentionConsentAttested === true)
      && typeof clone.retainedAt === 'string' && !Number.isNaN(Date.parse(clone.retainedAt))
      && typeof clone.retentionExpiresAt === 'string' && !Number.isNaN(Date.parse(clone.retentionExpiresAt))
      && Date.parse(clone.retentionExpiresAt) > Date.parse(clone.retainedAt);
  }
  return consent.statement === 'synthetic-voice-design-v1';
}
import { record, responseContracts, type ResponseContract } from './response-contracts';

const BASE_URL = '/api';

/** WA-026: HTTP failures carry their status so callers can classify them (401 vs 503 vs offline). */
export class ApiError extends Error {
  readonly status?: number;
  /** Machine-readable error code from the response body, when the API sent one. */
  readonly code?: string;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function handleResponse<T>(res: Response, fallbackError: string, matches: ResponseContract<T>): Promise<T> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    const errorBody: unknown = await res.json().catch(() => null);
    const error = record(errorBody) ? errorBody.error : undefined;
    const message = record(errorBody) ? errorBody.message : undefined;
    throw new ApiError(
      (typeof error === 'string' && error) || (typeof message === 'string' && message) || fallbackError,
      res.status,
      typeof error === 'string' && error ? error : undefined,
    );
  }
  if (contentType && !contentType.includes('application/json')) {
    throw new ApiError(`${fallbackError} (unexpected ${contentType.split(';')[0]} response)`, res.status);
  }
  const value: unknown = await res.json();
  if (!matches(value)) throw new ApiError(`${fallbackError} (invalid response body)`, res.status);
  return value;
}

/** #456: one Jev fast-decision operator card. */
export interface FastDecisionCardDto {
  id: string;
  family: 'replace' | 'add' | 'cascade';
  incumbent: string;
  observeOnly: boolean;
  storedState: 'off' | 'observing' | 'deciding' | null;
  effectiveState: 'off' | 'observing' | 'deciding';
  blockers: string[];
  checklist: Array<{ id: string; label: string; met: boolean; detail: string }>;
  concordance: {
    d7: { compared: number; agreed: number; rate: number | null };
    d30: { compared: number; agreed: number; rate: number | null };
    replay: { compared: number; agreed: number; rate: number | null };
  };
  coverage: { count30d: number; rate30d: number; byReason: Record<string, unknown> };
  latency: { avgMs: number | null; p95Ms: number | null };
  costMicroUsd30d: number;
  breaker: { state: 'closed' | 'open' | 'half_open'; consecutiveFailures: number };
  lastObservationAt: number | null;
}

/** #297: one accuracy-by-confidence bucket of the calibration report. */
export interface DraftCalibrationBucketDto {
  min: number;
  max: number;
  decided: number;
  acceptedAsIs: number;
  acceptedEdited: number;
  rejected: number;
  acceptanceRate: number | null;
  wilsonLowerBound: number;
}

/** #297: per-intent calibration evidence (shadow mode; never feeds the gate). */
export interface DraftCalibrationIntentDto {
  intent: string;
  decisions: number;
  drafted: number;
  autoSent: number;
  coverage: number | null;
  decided: number;
  acceptedAsIs: number;
  acceptedEdited: number;
  rejected: number;
  expired: number;
  pending: number;
  acceptanceRate: number | null;
  wilsonLowerBound: number;
  estimatedErrorAtThreshold: { decided: number; errors: number; rate: number | null };
  calibrationReady: boolean;
  customerReplyRate: number | null;
  buckets: DraftCalibrationBucketDto[];
}

/** #297: GET /api/drafts/calibration response. */
export interface DraftCalibrationReportDto {
  generatedAt: number;
  brandId: string;
  since: number;
  until: number;
  threshold: number;
  minSample: number;
  totals: {
    decisions: number;
    drafted: number;
    autoSent: number;
    decided: number;
    pending: number;
    superseded: number;
    acceptedAsIs: number;
    acceptedEdited: number;
    rejected: number;
    expired: number;
    toolDrafts: number;
    deterministic: number;
    customerOutcomesRecorded: number;
    customerReplied: number;
  };
  coverage: number | null;
  acceptanceRate: number | null;
  estimatedErrorAtThreshold: { decided: number; errors: number; rate: number | null };
  buckets: DraftCalibrationBucketDto[];
  intents: DraftCalibrationIntentDto[];
}

export interface ShadowCandidateDto {
  threshold: number;
  sample: number;
  errors: number;
  errorRate: number | null;
  errorUpperBound: number;
  meetsSample: boolean;
  meetsTarget: boolean;
  qualifies: boolean;
}

export interface ShadowProjectionDto {
  threshold: number;
  decidedAtOrAbove: number;
  errorsAtOrAbove: number;
  errorRate: number | null;
  errorUpperBound: number;
  coverage: number | null;
}

export interface ShadowScopeDto {
  intent: string | null;
  status: 'candidate_found' | 'insufficient_data' | 'no_qualifying_threshold';
  decided: number;
  acceptedAsIs: number;
  errors: number;
  minSample: number;
  candidateThreshold: number | null;
  direction: 'raise' | 'lower' | 'same' | null;
  clampedByRaiseOnlyFloor: boolean;
  current: ShadowProjectionDto;
  candidate: ShadowProjectionDto | null;
  deltas: {
    coverageDelta: number | null;
    errorRateDelta: number | null;
    errorUpperBoundDelta: number;
  } | null;
  frontier: ShadowCandidateDto[];
}

/** #297 slice 1c: GET /api/drafts/calibration/shadow response. Evidence only; `applied` is always false. */
export interface ShadowCalibrationReportDto {
  generatedAt: number;
  brandId: string;
  since: number;
  until: number;
  mode: 'shadow';
  applied: false;
  targetErrorRate: number;
  currentThreshold: number;
  minSample: number;
  global: ShadowScopeDto;
  intents: ShadowScopeDto[];
  candidateIntents: number;
}

export interface BrandScope { brandId: string; token?: string }
export interface BrandSourceInput { type: 'faq' | 'text' | 'csv'; authority: 'official' | 'working' | 'external'; locator: string; content: string }

async function brandRequest<T>(scope: BrandScope, path: string, matches: ResponseContract<T>, method = 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (scope.token) headers['X-Agent-Owner-Token'] = scope.token;
  const response = await fetch(path, {
    method, cache: 'no-store',
    credentials: 'include',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return handleResponse(response, 'Customization request failed', matches);
}

const brandPath = (scope: BrandScope, suffix: string) => `${BASE_URL}/brands/${encodeURIComponent(scope.brandId)}${suffix}`;

export const brandBrainApi = {
  async load(scope: BrandScope) {
    const [sources, tools, conflicts] = await Promise.all([
      brandRequest(scope, brandPath(scope, '/sources'), responseContracts.brandSources),
      brandRequest(scope, brandPath(scope, '/tools'), responseContracts.brandTools),
      brandRequest(scope, brandPath(scope, '/conflicts'), responseContracts.brandConflicts),
    ]);
    return { ...sources, ...tools, ...conflicts };
  },
  save(scope: BrandScope, input: BrandSourceInput) {
    return brandRequest(scope, brandPath(scope, '/sources'), responseContracts.brandSaved, 'POST', input);
  },
  retire(scope: BrandScope, sourceId: string) {
    return brandRequest(scope, brandPath(scope, '/sources/' + encodeURIComponent(sourceId)), responseContracts.brandRetired, 'DELETE');
  },
  connect(scope: BrandScope, sheetId: string, gid?: string) {
    return brandRequest(scope, brandPath(scope, '/connectors/google-sheets'), responseContracts.brandConnected, 'POST', { sheetId, gid });
  },
  retrieve(scope: BrandScope, question: string) {
    return brandRequest(scope, brandPath(scope, '/retrieve'), responseContracts.brandRetrieval, 'POST', { question, limit: 5 });
  },
  simulate(scope: BrandScope, text: string) {
    return brandRequest(scope, BASE_URL + '/agent/resolve', responseContracts.brandResolution, 'POST', { brandId: scope.brandId, contactId: 'ui-simulator', text });
  },
};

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
  kind: 'order_created' | 'payment_confirmed' | 'store_event' | 'order_updated';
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

const isRecordObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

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
    return brandRequest(scope, brandPath(scope, '/sales/store/connections'), (v): v is { connections: StoreConnectionDto[] } => isRecordObj(v) && Array.isArray(v.connections));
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
  orderTimeline(scope: BrandScope, orderId: string) {
    return brandRequest(scope, brandPath(scope, '/sales/orders/' + encodeURIComponent(orderId) + '/timeline'), (v): v is OrderTimelineDto => isRecordObj(v) && isRecordObj(v.order) && Array.isArray(v.entries));
  },
};

export type FunnelMode = 'ALL_SETTLED' | 'FIRST_SUCCESS' | 'QUORUM';

export interface FunnelTargetMeta {
  id: string;
  name: string;
  enabled?: boolean;
  method?: string;
  timeoutMs?: number;
}

export interface FunnelMethodMeta {
  method: string;
  description: string;
  mode: FunnelMode;
  targets: FunnelTargetMeta[];
  timeoutMs: number;
  quorumCount?: number;
}

export interface CircuitBreakerStatus {
  targetId: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalCalls: number;
  totalFailures: number;
  lastFailureTime?: number;
  lastSuccessTime?: number;
  cooldownRemainingMs?: number;
}

export interface FunnelTargetResult {
  targetId: string;
  targetName: string;
  statusCode: number;
  durationMs: number;
  success: boolean;
  cancelled?: boolean;
  data?: unknown;
  error?: string;
}

export interface FunnelDispatchResult {
  traceId: string;
  method: string;
  mode: FunnelMode;
  startedAt: string;
  totalDurationMs: number;
  success: boolean;
  successfulCount: number;
  failedCount: number;
  results: FunnelTargetResult[];
  winningTargetId?: string;
  error?: string;
}

export interface ContactMemoryItem {
  id: string;
  content: string;
  created_at: number;
}

interface SimulationResult {
  success: boolean;
  simulatedMessage: ChatMessage;
  decision?: AgentDecision;
  draftCreated?: AgentDraft;
  shouldSendImmediately: boolean;
}

export interface StickerResult {
  success?: boolean;
  bytes?: number;
  stickerBase64?: string;
  error?: string;
  mimeType?: string;
}

export const api = {
  /** #212: owner-only redacted diagnostic bundle; the browser downloads it with the session cookie. */
  diagnosticsExportUrl(): string {
    return `${BASE_URL}/diagnostics/export`;
  },

  async getDashboardStatus(): Promise<{ required: boolean; authenticated: boolean }> {
    const res = await fetch(`${BASE_URL}/auth/status`, { cache: 'no-store' });
    return handleResponse(res, 'Owner access status unavailable', responseContracts.dashboardStatus);
  },

  async startDashboardSession(token: string): Promise<void> {
    const res = await fetch(`${BASE_URL}/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    if (!res.ok) throw new Error('Invalid owner access token');
  },

  async endDashboardSession(): Promise<void> {
    const res = await fetch(`${BASE_URL}/auth/session`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Could not sign out');
  },

  async getStatus(): Promise<SystemStatus> {
    const res = await fetch(`${BASE_URL}/status`);
    return handleResponse(res, 'Failed to fetch status', responseContracts.systemStatus);
  },

  async getDossier(chatId: string): Promise<{ dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier`);
    return handleResponse(res, 'Failed to fetch dossier', responseContracts.dossier);
  },

  async addFact(chatId: string, fact: string): Promise<{ success: boolean; dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier/facts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fact })
    });
    return handleResponse(res, 'Failed to add contact fact', responseContracts.updatedDossier);
  },

  async reextractDossier(chatId: string): Promise<{ success: boolean; dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier/reextract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    return handleResponse(res, 'Failed to re-extract dossier', responseContracts.updatedDossier);
  },

  async addCommitment(chatId: string, commitment: string): Promise<{ success: boolean; dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier/commitments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitment })
    });
    return handleResponse(res, 'Failed to add contact commitment', responseContracts.updatedDossier);
  },

  async connect(phoneNumber?: string, refresh?: boolean): Promise<{ status: string }> {
    const res = await fetch(`${BASE_URL}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingPhoneNumber: phoneNumber, refresh })
    });
    return handleResponse(res, 'Failed to initiate WhatsApp connection', responseContracts.status);
  },

  /** #218: omit clearSession to let the server decide (it keeps a registered account's credentials). */
  async disconnect(clearSession?: boolean): Promise<{ status: string }> {
    const res = await fetch(`${BASE_URL}/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(clearSession === undefined ? {} : { clearSession })
    });
    return handleResponse(res, 'Failed to disconnect WhatsApp', responseContracts.status);
  },

  async getRuntimeCapabilities(): Promise<{ capabilities: Array<{ capability: string; enabled: boolean; reason: string }> }> {
    const res = await fetch(`${BASE_URL}/runtime/capabilities`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch runtime capabilities', responseContracts.capabilities);
  },

  async listChats(filter?: {
    status?: ConversationStatus; assignee?: string; unassigned?: boolean; needsAttention?: boolean;
    // #585: discovery parity with the MCP whatsapp_list_chats surface.
    query?: string; sortBy?: ChatListSort; cursor?: string; limit?: number;
    isGroup?: boolean; unreadOnly?: boolean; tag?: string; stage?: ContactStage;
    includeLastMessage?: boolean;
  }): Promise<ChatListResponse> {
    const qs = new URLSearchParams();
    if (filter?.status) qs.set('status', filter.status);
    if (filter?.assignee) qs.set('assignee', filter.assignee);
    if (filter?.unassigned) qs.set('unassigned', '1');
    if (filter?.needsAttention) qs.set('needsAttention', '1');
    if (filter?.query) qs.set('query', filter.query);
    if (filter?.sortBy) qs.set('sortBy', filter.sortBy);
    if (filter?.cursor) qs.set('cursor', filter.cursor);
    if (filter?.limit !== undefined) qs.set('limit', String(filter.limit));
    if (filter?.isGroup !== undefined) qs.set('isGroup', filter.isGroup ? '1' : '0');
    if (filter?.unreadOnly) qs.set('unreadOnly', '1');
    if (filter?.tag) qs.set('tag', filter.tag);
    if (filter?.stage) qs.set('stage', filter.stage);
    if (filter?.includeLastMessage === false) qs.set('includeLastMessage', '0');
    const query = qs.toString();
    const res = await fetch(`${BASE_URL}/chats${query ? `?${query}` : ''}`);
    return handleResponse(res, 'Failed to list chats', responseContracts.chats);
  },

  async getMessages(chatId: string, options?: { signal?: AbortSignal }): Promise<{ messages: ChatMessage[] }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages`, { signal: options?.signal });
    return handleResponse(res, 'Failed to fetch messages', responseContracts.chatMessages);
  },

  /** #578: cross-chat message search. Read-only; never marks chats read. */
  async searchMessages(query: MessageSearchQuery, options?: { signal?: AbortSignal }): Promise<MessageSearchPage> {
    const qs = new URLSearchParams();
    if (query.q) qs.set('q', query.q);
    if (query.matchMode) qs.set('matchMode', query.matchMode);
    if (query.chatId) qs.set('chatId', query.chatId);
    if (query.senderJid) qs.set('senderJid', query.senderJid);
    if (query.senderPhone) qs.set('senderPhone', query.senderPhone);
    if (query.after !== undefined) qs.set('after', String(query.after));
    if (query.before !== undefined) qs.set('before', String(query.before));
    if (query.direction) qs.set('direction', query.direction);
    if (query.type) qs.set('type', query.type);
    if (query.hasMedia !== undefined) qs.set('hasMedia', query.hasMedia ? '1' : '0');
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    if (query.cursor) qs.set('cursor', query.cursor);
    const res = await fetch(`${BASE_URL}/messages/search?${qs.toString()}`, { signal: options?.signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to search messages', responseContracts.messageSearch);
  },

  /** #578: the messages surrounding one message, by id alone. */
  async getMessageContext(messageId: string, options?: { chatId?: string; before?: number; after?: number; signal?: AbortSignal }): Promise<MessageContextResult> {
    const qs = new URLSearchParams();
    if (options?.chatId) qs.set('chatId', options.chatId);
    if (options?.before !== undefined) qs.set('before', String(options.before));
    if (options?.after !== undefined) qs.set('after', String(options.after));
    const suffix = qs.toString();
    const res = await fetch(`${BASE_URL}/messages/${encodeURIComponent(messageId)}/context${suffix ? `?${suffix}` : ''}`, { signal: options?.signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch message context', responseContracts.messageContext);
  },

  /** #579: fetches a message's media lazily; returns the scoped download path for the bytes. */
  async loadMessageMedia(chatId: string, messageId: string): Promise<{ status: string; download: { path: string; expiresAt: number } }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media`, { method: 'POST' });
    return handleResponse(res, 'Failed to load media', responseContracts.mediaLoad);
  },

  /** #579: provider thumbnail URL for the viewer placeholder (owner session). */
  messageMediaThumbnailUrl(chatId: string, messageId: string): string {
    return `${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media/thumbnail`;
  },

  async listCalls(limit = 10): Promise<{ calls: CallRecord[]; total: number; limit: number; offset: number }> {
    const res = await fetch(`${BASE_URL}/calls?limit=${limit}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch calls', responseContracts.calls);
  },

  async getGroupMetadata(groupId: string, options?: { signal?: AbortSignal }): Promise<{ group: GroupMetadataDto; refreshed: boolean; changedFields: string[] }> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/metadata`, { cache: 'no-store', signal: options?.signal });
    return handleResponse(res, 'Failed to fetch group metadata', responseContracts.groupMetadata);
  },

  // #501 slice 2: group creation and management. Destructive calls answer
  // with a confirmation payload instead of executing; the caller confirms
  // with the owner and repeats the call carrying the token.
  async createGroup(subject: string, participants: string[]): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject, participants }),
    });
    return handleResponse(res, 'Failed to create group', responseContracts.groupMutation);
  },

  async updateGroupParticipants(
    groupId: string,
    action: 'add' | 'remove' | 'promote' | 'demote',
    participants: string[],
    confirmationToken?: string,
  ): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, participants, ...(confirmationToken ? { confirmationToken } : {}) }),
    });
    return handleResponse(res, 'Failed to update group participants', responseContracts.groupMutation);
  },

  async updateGroupSubject(groupId: string, subject: string): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/subject`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject }),
    });
    return handleResponse(res, 'Failed to update group subject', responseContracts.groupMutation);
  },

  async updateGroupDescription(groupId: string, description: string | null): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/description`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description }),
    });
    return handleResponse(res, 'Failed to update group description', responseContracts.groupMutation);
  },

  async updateGroupPicture(groupId: string, imageBase64: string): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/picture`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64 }),
    });
    return handleResponse(res, 'Failed to update group picture', responseContracts.groupMutation);
  },

  async updateGroupSettings(groupId: string, patch: GroupSettingsPatchDto): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return handleResponse(res, 'Failed to update group settings', responseContracts.groupMutation);
  },

  async leaveGroup(groupId: string, confirmationToken?: string): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(confirmationToken ? { confirmationToken } : {}),
    });
    return handleResponse(res, 'Failed to leave group', responseContracts.groupMutation);
  },

  async getGroupAudit(groupId: string, limit = 10): Promise<{ audit: GroupAuditDto[] }> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/audit?limit=${limit}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch group audit', responseContracts.groupAudit);
  },

  // #501 slice 3: the join-request approval queue. refresh polls WhatsApp
  // authoritatively; decisions answer per-request outcomes.
  async getGroupJoinRequests(groupId: string, refresh = false): Promise<GroupJoinRequestsDto> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-requests${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch group join requests', responseContracts.groupJoinRequests);
  },

  async decideGroupJoinRequests(
    groupId: string,
    action: 'approve' | 'reject',
    participants: string[],
  ): Promise<GroupJoinDecisionDto> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-requests/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, participants }),
    });
    return handleResponse(res, 'Failed to decide group join requests', responseContracts.groupJoinDecision);
  },

  // #501 slice 4: the join-request auto-policy editor surface.
  async getGroupJoinPolicy(groupId: string): Promise<{ policy: GroupJoinPolicyDto }> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-policy`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch group join policy', responseContracts.groupJoinPolicy);
  },

  async updateGroupJoinPolicy(
    groupId: string,
    patch: Partial<Omit<GroupJoinPolicyDto, 'groupId' | 'revision' | 'updatedAt' | 'updatedBy'>>,
  ): Promise<GroupJoinPolicyUpdateDto> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return handleResponse(res, 'Failed to save group join policy', responseContracts.groupJoinPolicyUpdate);
  },

  /** #257: number health (budget remaining, warm-up day, pause state). */
  async getOutboundHealth(): Promise<{ outbound: OutboundHealth }> {
    const res = await fetch(`${BASE_URL}/outbound/health`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch outbound health', responseContracts.outboundHealth);
  },

  async pauseOutbound(): Promise<{ outbound: OutboundHealth }> {
    const res = await fetch(`${BASE_URL}/outbound/pause`, { method: 'POST' });
    return handleResponse(res, 'Failed to pause outbound sends', responseContracts.outboundHealth);
  },

  async resumeOutbound(): Promise<{ outbound: OutboundHealth }> {
    const res = await fetch(`${BASE_URL}/outbound/resume`, { method: 'POST' });
    return handleResponse(res, 'Failed to resume outbound sends', responseContracts.outboundHealth);
  },

  async getVerificationStats(): Promise<VerificationStats> {
    const res = await fetch(`${BASE_URL}/verification/stats`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch verification stats', responseContracts.verificationStats);
  },

  async recheckVerification(phone: string): Promise<{ supported: boolean; decision: VerificationDecisionView }> {
    const res = await fetch(`${BASE_URL}/verification/recheck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    return handleResponse(res, 'Failed to recheck number', responseContracts.verificationRecheck);
  },

  async sendMessage(chatId: string, text: string, replyToMessageId?: string, clientMutationId?: string): Promise<{ success: boolean; message?: ChatMessage; state: string; intentId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, replyToMessageId, clientMutationId: clientMutationId || crypto.randomUUID() })
    });
    return handleResponse(res, 'Failed to send message', responseContracts.sendMessage);
  },

  async sendInteractive(chatId: string, payload: InteractivePayload, mutationId: string) {
    const validated = validateInteractivePayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid interactive prompt', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ payload: validated.value })
    });
    return handleResponse(res, 'Failed to send interactive prompt', responseContracts.sendInteractive);
  },

  /** #497: sends a native poll (direct chats and groups; Baileys transport only). */
  async sendPoll(chatId: string, payload: PollPayload, mutationId: string) {
    const validated = validatePollPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid poll', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ payload: validated.value })
    });
    return handleResponse(res, 'Failed to send poll', responseContracts.sendPoll);
  },

  async listPolls(chatId: string, limit = 20) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/polls?limit=${limit}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to list polls', responseContracts.polls);
  },

  async getPollResults(chatId: string, pollMessageId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/polls/${encodeURIComponent(pollMessageId)}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load poll results', responseContracts.pollResults);
  },

  async closePoll(chatId: string, pollMessageId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/polls/${encodeURIComponent(pollMessageId)}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return handleResponse(res, 'Failed to close poll', responseContracts.closePoll);
  },

  /** #498: sends a native location pin through the owner route. */
  async sendLocation(chatId: string, payload: LocationPayload, mutationId: string) {
    const validated = validateLocationPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid location payload', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ location: validated.value })
    });
    return handleResponse(res, 'Failed to send location', responseContracts.sendLocationContact);
  },

  /** #498: sends a native contact card through the owner route. */
  async sendContact(chatId: string, payload: ContactCardPayload, mutationId: string) {
    const validated = validateContactCardPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid contact card payload', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ contact: validated.value })
    });
    return handleResponse(res, 'Failed to send contact card', responseContracts.sendLocationContact);
  },

  /** #504: start an owner live-location share (Baileys only). */
  async startLiveShare(chatId: string, input: { latitude: number; longitude: number; durationSeconds: number; caption?: string; accuracyInMeters?: number; speedInMps?: number }, mutationId: string) {
    const validated = validateLiveShareStart(input);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid live-location start', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify(validated.value)
    });
    return handleResponse(res, 'Failed to start live location', responseContracts.liveShareStart);
  },

  /** #504: one GPS tick for the active share; the server bounds the wire rate. */
  async updateLiveShare(chatId: string, input: { latitude: number; longitude: number; clientSequence: number; accuracyInMeters?: number; speedInMps?: number }) {
    const validated = validateLiveShareUpdate(input);
    if (!validated.ok) throw new ApiError('Invalid live-location update', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(validated.value)
    });
    return handleResponse(res, 'Failed to update live location', responseContracts.liveShareUpdate);
  },

  /** #504: stop the active share; sends the final update server-side. */
  async stopLiveShare(chatId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({})
    });
    return handleResponse(res, 'Failed to stop live location', responseContracts.liveShareStop);
  },

  /** #504: the active share for a chat, if any. */
  async getLiveShare(chatId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location`, { redirect: 'error' });
    return handleResponse(res, 'Failed to fetch live location', responseContracts.liveShareStatus);
  },

  /** #622: send a configured location/card by id; the payload stays server-side. */
  async sendShareableSource(chatId: string, kind: 'location' | 'contact', sourceId: string, mutationId: string) {
    const res = await fetch(`${BASE_URL}/shareable-sources/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      body: JSON.stringify({ chatId, kind, sourceId })
    });
    return handleResponse(res, 'Failed to send shareable source', responseContracts.sendShareable);
  },

  async getShareAudit() {
    const res = await fetch(`${BASE_URL}/shareable-sources/audit`);
    return handleResponse(res, 'Failed to fetch share audit', responseContracts.shareAudit);
  },

  async materializeShareCard(contactId: string, fields: string[], extras: { organization?: string; title?: string; email?: string; url?: string }) {
    const res = await fetch(`${BASE_URL}/shareable-sources/cards/from-contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contactId, fields, extras })
    });
    return handleResponse(res, 'Failed to build shareable card', responseContracts.shareCardMaterialized);
  },

  /** #418: sends reply buttons/a list; deliveryMode says native choices vs numbered-text fallback. */
  async sendInteractiveMessage(chatId: string, interactive: InteractivePayload, replyToMessageId?: string, clientMutationId?: string): Promise<{ success: boolean; message?: ChatMessage; state: string; intentId: string; deliveryMode?: 'interactive' | 'text_fallback' }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactive, replyToMessageId, clientMutationId: clientMutationId || crypto.randomUUID() })
    });
    return handleResponse(res, 'Failed to send interactive message', responseContracts.sendInteractive);
  },

  async retrySendIntent(intentId: string, clientMutationId: string): Promise<{ success: boolean; state: string; intentId: string }> {
    const res = await fetch(`${BASE_URL}/send-intents/${encodeURIComponent(intentId)}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, clientMutationId })
    });
    return handleResponse(res, 'Failed to retry send intent', responseContracts.sendIntent);
  },

  async setGroupPolicy(chatId: string, policy: GroupPolicy): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/group-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy })
    });
    return handleResponse(res, 'Failed to set group reply rule', responseContracts.success);
  },

  async setChatMode(chatId: string, mode: 'autopilot' | 'copilot' | 'human'): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode })
    });
    return handleResponse(res, 'Failed to set chat mode', responseContracts.success);
  },

  async setConversationStatus(chatId: string, status: ConversationStatus): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    return handleResponse(res, 'Failed to set conversation status', responseContracts.success);
  },

  async setConversationAssignee(chatId: string, assignee: string | null): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/assignee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignee })
    });
    return handleResponse(res, 'Failed to set conversation assignee', responseContracts.success);
  },

  async getConversationLifecycle(chatId: string): Promise<{ chat: ChatSummary; events: ConversationLifecycleEvent[] }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/lifecycle`);
    return handleResponse(res, 'Failed to fetch conversation lifecycle', responseContracts.conversationLifecycle);
  },

  async sendReaction(chatId: string, messageId: string, emoji: string): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/reaction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, emoji, clientMutationId: crypto.randomUUID() })
    });
    return handleResponse(res, 'Failed to send reaction', responseContracts.success);
  },

  async listDrafts(): Promise<{ drafts: AgentDraft[] }> {
    const res = await fetch(`${BASE_URL}/drafts`);
    return handleResponse(res, 'Failed to list drafts', responseContracts.drafts);
  },

  async approveDraft(draftId: string, editedText?: string, asVoice?: boolean): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ editedText, asVoice })
    });
    return handleResponse(res, 'Failed to approve draft', responseContracts.success);
  },

  async rejectDraft(draftId: string): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/drafts/${draftId}/reject`, { method: 'POST' });
    return handleResponse(res, 'Failed to reject draft', responseContracts.success);
  },

  async previewVoice(profile: VoiceProfile, text: string, signal?: AbortSignal): Promise<Blob> {
    const res = await fetch(BASE_URL + '/persona/voice-preview', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({profile,text}), signal
    });
    if (!res.ok) {
      const body:unknown = await res.json().catch(()=>null);
      throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice preview failed',res.status);
    }
    if (!res.headers.get('Content-Type')?.startsWith('audio/ogg')) throw new ApiError('Unexpected voice preview format');
    return res.blob();
  },

  async designVoice(name: string, description: string, baseVoice: string | undefined, consentAttested: boolean): Promise<{voiceId:string;designed:DesignedVoiceRecord}> {
    const res = await fetch(BASE_URL + '/persona/voice-design', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name,description,baseVoice,consentAttested})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice creation could not be confirmed',res.status);
    if (!record(body) || typeof body.voiceId !== 'string' || !/^voice_[A-Za-z0-9_-]{1,154}$/.test(body.voiceId) || !isDesignedVoiceRecord(body.designed) || body.designed.providerVoiceId !== body.voiceId) throw new ApiError('Voice creation returned an invalid designed-voice record');
    return {voiceId:body.voiceId,designed:body.designed};
  },

  /** #258 slice 13: clone a voice from samples behind the clone consent gate. */
  async cloneVoice(name: string, sourceAudioBase64: string, consentAudioBase64: string, sampleOwnership: 'own_voice' | 'consented_donor', consentAttested: boolean, donorConsentAttested: boolean, retention?: { retainSamples: boolean; retentionDays: number; donorRetentionConsentAttested: boolean }): Promise<{voiceId:string;designed:DesignedVoiceRecord;retention?:string;retentionExpiresAt?:string}> {
    const res = await fetch(BASE_URL + '/persona/voice-clone', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name,sourceAudioBase64,consentAudioBase64,sampleOwnership,consentAttested,donorConsentAttested,...(retention ? {retainSamples:retention.retainSamples,retentionDays:retention.retentionDays,donorRetentionConsentAttested:retention.donorRetentionConsentAttested} : {})})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice cloning could not be confirmed',res.status);
    if (!record(body) || typeof body.voiceId !== 'string' || !/^voice_[A-Za-z0-9_-]{1,154}$/.test(body.voiceId) || !isDesignedVoiceRecord(body.designed) || body.designed.providerVoiceId !== body.voiceId || !body.designed.clone) throw new ApiError('Voice cloning returned an invalid cloned-voice record');
    return {voiceId:body.voiceId,designed:body.designed,...(typeof body.retention === 'string' ? {retention:body.retention} : {}),...(typeof body.retentionExpiresAt === 'string' ? {retentionExpiresAt:body.retentionExpiresAt} : {})};
  },

  /** #258 slice 14: re-clone from retained samples; returns the refreshed persona. */
  async recloneVoice(voiceId: string, consentAudioBase64?: string): Promise<{profiles: VoiceProfile[]; outcome: Record<string, unknown>}> {
    const res = await fetch(BASE_URL + '/persona/voice-design/' + encodeURIComponent(voiceId) + '/reclone', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(consentAudioBase64 ? {consentAudioBase64} : {})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice re-cloning could not be confirmed',res.status);
    if (!record(body) || !record(body.persona) || !Array.isArray(body.persona.voiceProfiles)) throw new ApiError('Voice re-cloning returned an invalid persona');
    const profiles: VoiceProfile[] = [];
    for (const candidate of body.persona.voiceProfiles) {
      if (!record(candidate) || typeof candidate.id !== 'string' || typeof candidate.name !== 'string'
        || typeof candidate.voice !== 'string' || typeof candidate.style !== 'string' || typeof candidate.enabled !== 'boolean'
        || (candidate.model !== 'gemini-3.8-flash-tts' && candidate.model !== 'gemini-3.8-flash-lite-tts')
        || (candidate.designed !== undefined && !isDesignedVoiceRecord(candidate.designed))) {
        throw new ApiError('Voice re-cloning returned an invalid voice profile');
      }
      profiles.push({
        id: candidate.id, name: candidate.name, voice: candidate.voice, model: candidate.model,
        style: candidate.style, enabled: candidate.enabled,
        ...(candidate.designed !== undefined ? { designed: candidate.designed } : {}),
      });
    }
    return { profiles, outcome: body };
  },

  /** #258 slice 14: destroy retained samples only; returns the refreshed persona. */
  async eraseVoiceSamples(voiceId: string): Promise<{profiles: VoiceProfile[]; outcome: Record<string, unknown>}> {
    const res = await fetch(BASE_URL + '/persona/voice-design/' + encodeURIComponent(voiceId) + '/samples', { method:'DELETE' });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Could not erase the retained voice samples',res.status);
    if (!record(body) || !record(body.persona) || !Array.isArray(body.persona.voiceProfiles)) throw new ApiError('Sample erasure returned an invalid persona');
    const profiles: VoiceProfile[] = [];
    for (const candidate of body.persona.voiceProfiles) {
      if (!record(candidate) || typeof candidate.id !== 'string' || typeof candidate.name !== 'string'
        || typeof candidate.voice !== 'string' || typeof candidate.style !== 'string' || typeof candidate.enabled !== 'boolean'
        || (candidate.model !== 'gemini-3.8-flash-tts' && candidate.model !== 'gemini-3.8-flash-lite-tts')
        || (candidate.designed !== undefined && !isDesignedVoiceRecord(candidate.designed))) {
        throw new ApiError('Sample erasure returned an invalid voice profile');
      }
      profiles.push({
        id: candidate.id, name: candidate.name, voice: candidate.voice, model: candidate.model,
        style: candidate.style, enabled: candidate.enabled,
        ...(candidate.designed !== undefined ? { designed: candidate.designed } : {}),
      });
    }
    return { profiles, outcome: body };
  },

  /** #258 slice 10: lifecycle mutations return the refreshed persona. */
  async designedVoiceLifecycle(voiceId: string, action: 'revoke' | 'delete' | 'erase' | 'rename', name?: string): Promise<{profiles: VoiceProfile[]; outcome: Record<string, unknown>}> {
    const path = BASE_URL + '/persona/voice-design/' + encodeURIComponent(voiceId);
    const init: RequestInit = action === 'revoke'
      ? { method: 'POST' }
      : action === 'rename'
        ? { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }
        : { method: 'DELETE' };
    const res = await fetch(action === 'revoke' ? path + '/revoke' : action === 'erase' ? path + '?erase=true' : path, init);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Designed voice lifecycle action failed', res.status);
    if (!record(body) || !record(body.persona) || !Array.isArray(body.persona.voiceProfiles)) throw new ApiError('Designed voice lifecycle returned an invalid persona');
    const profiles: VoiceProfile[] = [];
    for (const candidate of body.persona.voiceProfiles) {
      if (!record(candidate) || typeof candidate.id !== 'string' || typeof candidate.name !== 'string'
        || typeof candidate.voice !== 'string' || typeof candidate.style !== 'string' || typeof candidate.enabled !== 'boolean'
        || (candidate.model !== 'gemini-3.8-flash-tts' && candidate.model !== 'gemini-3.8-flash-lite-tts')
        || (candidate.designed !== undefined && !isDesignedVoiceRecord(candidate.designed))) {
        throw new ApiError('Designed voice lifecycle returned an invalid voice profile');
      }
      profiles.push({
        id: candidate.id, name: candidate.name, voice: candidate.voice, model: candidate.model,
        style: candidate.style, enabled: candidate.enabled,
        ...(candidate.designed !== undefined ? { designed: candidate.designed } : {}),
      });
    }
    return { profiles, outcome: body };
  },

  async designVoiceWithAI(description: string): Promise<{voice:string;name:string;style:string}> {
    const res = await fetch(BASE_URL + '/persona/voice-design/ai', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({description})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error==='string' ? body.error : 'AI voice creation failed',res.status);
    if (!record(body) || typeof body.voice!=='string' || !/^[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(body.voice) ||
        typeof body.name!=='string' || !body.name.trim() || body.name.length>120 || typeof body.style!=='string' || body.style.length>240) {
      throw new ApiError('Invalid AI voice design response');
    }
    return {voice:body.voice,name:body.name,style:body.style};
  },

  async getPersona(): Promise<{ persona: ModeratorPersona; policy: PolicyConfig; personaConfigured?: boolean }> {
    const res = await fetch(`${BASE_URL}/persona`);
    return handleResponse(res, 'Failed to fetch persona', responseContracts.persona);
  },

  async updatePersona(persona: Partial<ModeratorPersona>, policy?: Partial<PolicyConfig>): Promise<{ success: boolean; persona: ModeratorPersona; policy: PolicyConfig; personaConfigured?: boolean }> {
    const res = await fetch(`${BASE_URL}/persona`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persona, policy })
    });
    return handleResponse(res, 'Failed to update persona', responseContracts.personaUpdate);
  },

  async simulate(text: string, senderName?: string): Promise<SimulationResult> {
    const res = await fetch(`${BASE_URL}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, senderName })
    });
    return handleResponse(res, 'Could not preview assistant response', responseContracts.simulation);
  },

  async getFunnelMethods(signal?: AbortSignal): Promise<{ methods: FunnelMethodMeta[] }> {
    const res = await fetch(`${BASE_URL}/funnel/methods`, { signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch funnel methods', responseContracts.funnelMethods);
  },

  async getFunnelStats(signal?: AbortSignal): Promise<{ circuitBreakers: CircuitBreakerStatus[]; activeMethodsCount: number }> {
    const res = await fetch(`${BASE_URL}/funnel/stats`, { signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch funnel stats', responseContracts.funnelStats);
  },

  async dispatchFunnel(data: { method: string; payload?: Record<string, unknown>; queryParams?: Record<string, string>; timeoutMs?: number }, key: string): Promise<FunnelDispatchResult> {
    const res = await fetch(`${BASE_URL}/funnel/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key.trim() },
      body: JSON.stringify(data)
    });
    return handleResponse(res, 'Failed to dispatch funnel request', responseContracts.funnelDispatch);
  },

  async resetCircuitBreaker(targetId: string, key: string): Promise<{ success: boolean; targetId: string }> {
    const res = await fetch(`${BASE_URL}/funnel/circuit-breaker/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key.trim() },
      body: JSON.stringify({ targetId })
    });
    return handleResponse(res, 'Failed to reset circuit breaker', responseContracts.circuitBreakerReset);
  },

  async getMemories(chatId: string): Promise<{ memories: ContactMemoryItem[] }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/memories`);
    return handleResponse(res, 'Failed to fetch contact memories', responseContracts.contactMemories);
  },

  async addMemory(chatId: string, content: string): Promise<{ status: string; message?: string; memories?: ContactMemoryItem[] }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content })
    });
    return handleResponse(res, 'Failed to save contact memory', responseContracts.savedMemory);
  },

  async deleteMemory(chatId: string, memoryId: string): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/memories/${encodeURIComponent(memoryId)}`, {
      method: 'DELETE'
    });
    return handleResponse(res, 'Failed to delete contact memory', responseContracts.success);
  },

  async getChatStyle(chatId: string): Promise<{ style: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/style`);
    return handleResponse(res, 'Failed to fetch chat style', responseContracts.style);
  },

  async setChatStyle(chatId: string, style: string): Promise<{ success: boolean; style: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/style`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ style })
    });
    return handleResponse(res, 'Failed to update chat style', responseContracts.updatedStyle);
  },

  async sendSticker(chatId: string, stickerBase64: string, clientMutationId: string): Promise<{ success: boolean; message?: ChatMessage; state: string; intentId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/stickers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stickerBase64, clientMutationId })
    });
    return handleResponse(res, 'Failed to send sticker', responseContracts.sendMessage);
  },

  async createSticker(data: { imageBase64: string; mimeType: string; crop?: boolean; text?: string }): Promise<StickerResult> {
    const res = await fetch(`${BASE_URL}/media/sticker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    return handleResponse(res, 'Failed to generate sticker', responseContracts.sticker);
  },

  async deleteChat(chatId: string): Promise<{ success: boolean; chatId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}`, {
      method: 'DELETE'
    });
    return handleResponse(res, 'Failed to delete chat', responseContracts.chatMutation);
  },

  async clearChatMessages(chatId: string): Promise<{ success: boolean; chatId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'DELETE'
    });
    return handleResponse(res, 'Failed to clear chat messages', responseContracts.chatMutation);
  },

  /** #297: shadow-mode calibration report over recorded draft outcomes. Read-only. */
  async getDraftCalibration(threshold: number): Promise<DraftCalibrationReportDto> {
    const res = await fetch(`${BASE_URL}/drafts/calibration?threshold=${encodeURIComponent(String(threshold))}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load draft calibration', responseContracts.draftCalibration);
  },

  /** #297 slice 1c: shadow calibrator evaluation. Read-only evidence; never applied to the gate. */
  async getShadowCalibration(targetErrorRate: number): Promise<ShadowCalibrationReportDto> {
    const res = await fetch(`${BASE_URL}/drafts/calibration/shadow?targetErrorRate=${encodeURIComponent(String(targetErrorRate))}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load shadow calibration', responseContracts.shadowCalibration);
  },

  async getPendingCompaction(): Promise<CompactionProposal | null> {
    const res = await fetch(`${BASE_URL}/learning/state`);
    const state = await handleResponse(res, 'Failed to load learning state', responseContracts.learningCompaction);
    return state.pendingCompaction;
  },

  /** #319: 404, 409 and 422 still carry the outcome, so the body is read whatever the status. */
  async resolveCompaction(proposalId: string, decision: CompactionDecision): Promise<CompactionOutcome> {
    const res = await fetch(`${BASE_URL}/learning/compaction/${encodeURIComponent(proposalId)}/${decision}`, { method: 'POST' });
    const body: unknown = await res.json().catch(() => null);
    if (!responseContracts.compactionResolution(body)) throw new ApiError('Failed to save the decision on the rule merge', res.status);
    return body.status;
  },

  /** #458: Evolution gaps + flywheel proposal queue (read-only slice 1). */
  async getFlywheelOverview(): Promise<FlywheelOverview> {
    const res = await fetch(`${BASE_URL}/flywheel/overview`);
    return handleResponse(res, 'Failed to load the Evolution gaps', responseContracts.flywheelOverview);
  },

  async reviewFlywheelProposal(proposalId: string, state: 'reviewed' | 'rejected'): Promise<FlywheelProposalView> {
    const res = await fetch(`${BASE_URL}/flywheel/proposals/${encodeURIComponent(proposalId)}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state }),
    });
    const body = await handleResponse(res, 'Failed to save the proposal review', responseContracts.flywheelReview);
    return body.proposal;
  },

  /** #458 slice 2: owner approval — applies the proposal behind the evaluation gate. */
  async applyFlywheelProposal(proposalId: string, input: {
    editedBullet?: string;
    reviewByDays?: number;
    overrideGate?: boolean;
    overrideReason?: string;
    acknowledgeConflicts?: boolean;
  }): Promise<FlywheelApplyResult> {
    const res = await fetch(`${BASE_URL}/flywheel/proposals/${encodeURIComponent(proposalId)}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (res.ok) return handleResponse(res, 'Failed to apply the proposal', responseContracts.flywheelApply);
    // Gate blocks (422) and unacknowledged conflicts (409) are owner
    // decisions, not transport failures: surface them structured.
    const body: unknown = await res.json().catch(() => null);
    if (record(body) && body.error === 'gate_blocked' && responseContracts.flywheelGateBlocked(body)) {
      return { outcome: 'gate_blocked', gate: body.gate, proposal: body.proposal };
    }
    if (record(body) && body.error === 'conflict_unacknowledged' && responseContracts.flywheelConflict(body)) {
      return { outcome: 'conflict_unacknowledged', detail: body.detail, conflicts: body.conflicts };
    }
    const error = record(body) ? body.error : undefined;
    const detail = record(body) ? body.detail : undefined;
    throw new ApiError(
      (typeof detail === 'string' && detail) || (typeof error === 'string' && error) || 'Failed to apply the proposal',
      res.status,
    );
  },

  /** #458 slice 3: historical grounding trace for a past reply. */
  async getFlywheelTrace(turnId: string): Promise<FlywheelTraceView> {
    const res = await fetch(`${BASE_URL}/flywheel/traces/${encodeURIComponent(turnId)}`);
    const body = await handleResponse(res, 'Failed to load the grounding trace', responseContracts.flywheelTrace);
    return body.trace;
  },

  async revertFlywheelLesson(lessonId: string): Promise<FlywheelLessonView> {
    const res = await fetch(`${BASE_URL}/flywheel/lessons/${encodeURIComponent(lessonId)}/revert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = await handleResponse(res, 'Failed to revert the lesson', responseContracts.flywheelRevert);
    return body.lesson;
  },

  /** #456: Jev fast-decision operator cards. */
  async getFastDecisions(): Promise<{ tasks: FastDecisionCardDto[] }> {
    const res = await fetch(`${BASE_URL}/ai/fast-decisions`);
    return handleResponse(res, 'Failed to load fast-decision tasks', responseContracts.fastDecisions);
  },

  /** #456: explicit owner promotion/demotion; the server enforces confirmation and blockers. */
  async setFastDecisionState(
    taskId: string,
    input: { state: 'off' | 'observing' | 'deciding'; confirm: boolean; acknowledgeBlockers?: boolean; reason?: string },
  ): Promise<{ task: FastDecisionCardDto }> {
    const res = await fetch(`${BASE_URL}/ai/fast-decisions/${encodeURIComponent(taskId)}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return handleResponse(res, 'Fast-decision state change refused', responseContracts.fastDecisionState);
  },

  /** #459: prompt version operator surface (tenant layer of the default scope). */
  async getPromptVersions(layer: 'tenant' | 'campaign' = 'tenant') {
    const res = await fetch(`${BASE_URL}/prompts/default/versions?layer=${layer}`);
    return handleResponse(res, 'Failed to load prompt versions', responseContracts.promptVersions);
  },

  async getPromptVersion(versionId: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/versions/${encodeURIComponent(versionId)}`);
    return handleResponse(res, 'Failed to load prompt version', responseContracts.promptVersionDetail);
  },

  async getPromptDiff(from: string, to: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    return handleResponse(res, 'Failed to load prompt diff', responseContracts.promptDiff);
  },

  async testPromptVersion(versionId: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId }),
    });
    return handleResponse(res, 'Prompt version test failed', responseContracts.promptTest);
  },

  async publishPromptVersion(versionId: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId }),
    });
    return handleResponse(res, 'Prompt publish refused', responseContracts.promptPublish);
  },

  async rollbackPromptLayer(layer: 'tenant' | 'campaign') {
    const res = await fetch(`${BASE_URL}/prompts/default/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layer }),
    });
    return handleResponse(res, 'Prompt rollback refused', responseContracts.promptRollback);
  },

  async getWorkspaceStats(): Promise<WorkspaceStats> {
    const res = await fetch(`${BASE_URL}/workspace/stats`);
    return handleResponse(res, 'Failed to fetch workspace storage stats', responseContracts.workspaceStats);
  },

  async cleanWorkspace(): Promise<WorkspaceCleanResult> {
    const res = await fetch(`${BASE_URL}/workspace/clean`, {
      method: 'POST'
    });
    return handleResponse(res, 'Failed to clean workspace cache', responseContracts.workspaceClean);
  },

  async resetWorkspace(target: 'all' | 'session' | 'chats' | 'drafts' | 'memories' | 'learning' | 'cache'): Promise<{ success: boolean; target: string; [key: string]: unknown }> {
    const res = await fetch(`${BASE_URL}/workspace/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target })
    });
    return handleResponse(res, `Failed to reset workspace ${target}`, responseContracts.workspaceReset);
  },

  async getContextStatus(chatId: string): Promise<{ chatId: string; status: ContextBudgetStatus | null }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/context-status`);
    return handleResponse(res, 'Failed to fetch context status', responseContracts.contextStatus);
  },

  async getRuleWindows(chatId: string): Promise<{ windows: RuleWindowView[] }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/rule-windows`);
    return handleResponse(res, 'Failed to fetch rule windows', responseContracts.ruleWindows);
  },

  async getFolds(chatId: string, tier?: number): Promise<{ chatId: string; folds: ConversationFold[] }> {
    const q = tier ? `?tier=${tier}` : '';
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/folds${q}`);
    return handleResponse(res, 'Failed to fetch folds', responseContracts.folds);
  },

  async foldNow(chatId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/fold-now`, { method: 'POST' });
    return handleResponse(res, 'Failed to trigger context compression', responseContracts.foldCompression);
  },

  async getFoldJob(chatId: string, jobId: string, signal?: AbortSignal) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/fold-jobs/${encodeURIComponent(jobId)}`, { signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to check compression progress', responseContracts.foldJob);
  },

  async searchMemory(chatId: string, query: string, limit = 25): Promise<{ chatId: string; query: string; results: { messages: ChatMessage[]; folds: ConversationFold[] } }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/memory-search?query=${encodeURIComponent(query)}&limit=${limit}`);
    return handleResponse(res, 'Failed to search memory', responseContracts.memorySearch);
  },

  async decompressFold(chatId: string, foldId: string, aroundId?: string): Promise<{ foldId: string; chatId: string; total: number; messages: ChatMessage[] }> {
    const q = aroundId ? `?around=${encodeURIComponent(aroundId)}` : '';
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/folds/${encodeURIComponent(foldId)}/decompress${q}`);
    return handleResponse(res, 'Failed to decompress fold', responseContracts.decompressedFold);
  },

  async listBroadcasts(): Promise<{ campaigns: BroadcastCampaignSummary[] }> {
    const res = await fetch(`${BASE_URL}/broadcasts`);
    return handleResponse(res, 'Failed to load broadcasts', responseContracts.broadcasts);
  },

  async previewBroadcastAudience(audiencePrompt?: string, filter?: BroadcastAudienceFilter): Promise<{ contacts: EligibleBroadcastContact[]; excludedNoInbound?: number }> {
    const res = await fetch(`${BASE_URL}/broadcasts/audience`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audiencePrompt, filter })
    });
    return handleResponse(res, 'Failed to preview audience', responseContracts.broadcastAudience);
  },

  async createBroadcast(payload: {
    name: string;
    goal: string;
    transport: BroadcastTransport;
    approvalMode: BroadcastApprovalMode;
    audiencePrompt?: string;
    audienceFilter?: BroadcastAudienceFilter;
    permissionConfirmed?: boolean;
    pacing?: {minDelayMs: number; maxDelayMs: number; maxWindowMinutes?: number; quietHours?: {from:number;to:number;timeZone:string}};
    richContent: BroadcastRichContent;
    followUp?: { enabled: boolean; delayMinutes: number; triggerOn: 'read_no_reply' | 'delivered_no_reply'; messagePrompt: string };
  }): Promise<{ campaign: BroadcastCampaignSummary; recipients: BroadcastRecipient[] }> {
    const res = await fetch(`${BASE_URL}/broadcasts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return handleResponse(res, 'Failed to create broadcast', responseContracts.broadcastDetails);
  },

  async getBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary; recipients: BroadcastRecipient[] }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}`);
    return handleResponse(res, 'Failed to load broadcast details', responseContracts.broadcastDetails);
  },

  async updateBroadcastRecipient(
    campaignId: string,
    recipientId: string,
    patch: { personalizedText?: string; status?: 'draft' | 'approved' | 'skipped' }
  ): Promise<{ recipient: BroadcastRecipient }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(campaignId)}/recipients/${encodeURIComponent(recipientId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    return handleResponse(res, 'Failed to update recipient', responseContracts.broadcastRecipient);
  },

  async regenerateBroadcastRecipient(campaignId: string, recipientId: string, name?: string): Promise<{recipient:BroadcastRecipient}> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(campaignId)}/recipients/${encodeURIComponent(recipientId)}/regenerate`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name}),
    });
    return handleResponse(res,'Failed to regenerate draft',responseContracts.broadcastRecipient);
  },

  async approveBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}/approve`, { method: 'POST' });
    return handleResponse(res, 'Failed to approve broadcast', responseContracts.broadcastCampaign);
  },

  async pauseBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}/pause`, { method: 'POST' });
    return handleResponse(res, 'Failed to pause broadcast', responseContracts.broadcastCampaign);
  },

  async cancelBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    return handleResponse(res, 'Failed to cancel broadcast', responseContracts.broadcastCampaign);
  },

  async listStatusPosts(): Promise<{ posts: StatusPostSummary[] }> {
    const res = await fetch(`${BASE_URL}/status-posts`);
    return handleResponse(res, 'Failed to load status posts', responseContracts.statusPosts);
  },

  async getStatusPost(id: string): Promise<{ post: StatusPostSummary; views: StatusPostView[] }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}`);
    return handleResponse(res, 'Failed to load status post', responseContracts.statusPostDetails);
  },

  async previewStatusAudience(filter: BroadcastAudienceFilter): Promise<{ count: number; contacts: EligibleBroadcastContact[] }> {
    const res = await fetch(`${BASE_URL}/status-posts/audience`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter })
    });
    return handleResponse(res, 'Failed to preview status audience', responseContracts.statusAudience);
  },

  async createStatusPost(payload: {
    kind: StatusPostKind;
    text: string;
    mediaUrl?: string;
    backgroundColor?: string;
    font?: number;
    audienceFilter: BroadcastAudienceFilter;
    scheduledAt: number;
  }): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return handleResponse(res, 'Failed to create status post', responseContracts.statusPost);
  },

  async cancelStatusPost(id: string): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    return handleResponse(res, 'Failed to cancel status post', responseContracts.statusPost);
  },

  async rescheduleStatusPost(id: string, scheduledAt: number): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduledAt })
    });
    return handleResponse(res, 'Failed to reschedule status post', responseContracts.statusPost);
  },

  async repostStatusPost(id: string): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/repost`, { method: 'POST' });
    return handleResponse(res, 'Failed to repost status post', responseContracts.statusPost);
  },

  async deleteStatusPost(id: string): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/delete`, { method: 'POST' });
    return handleResponse(res, 'Failed to delete status post', responseContracts.statusPost);
  },

  async listMetaTemplates(): Promise<{ templates: MetaTemplateSummary[]; sync: MetaTemplateSyncState | null }> {
    const res = await fetch(`${BASE_URL}/broadcasts/templates`);
    return handleResponse(res, 'Failed to load Meta templates', responseContracts.metaTemplates);
  },

  async syncMetaTemplates(): Promise<{ synced: number; complete: boolean; pages: number; templates: MetaTemplateSummary[]; sync: MetaTemplateSyncState | null }> {
    const res = await fetch(`${BASE_URL}/broadcasts/templates/sync`, { method: 'POST' });
    return handleResponse(res, 'Failed to sync Meta templates', responseContracts.metaTemplateSyncResult);
  },

  async exportFablePatch(params?: { name?: string; description?: string; tags?: string[] }): Promise<FablePatchDocumentDto> {
    const query = new URLSearchParams();
    if (params?.name?.trim()) query.set('name', params.name.trim());
    if (params?.description?.trim()) query.set('description', params.description.trim());
    if (params?.tags?.length) query.set('tags', params.tags.join(','));
    const qs = query.toString() ? `?${query.toString()}` : '';
    const res = await fetch(`${BASE_URL}/fable-patch/export${qs}`, { credentials: 'include', cache: 'no-store' });
    return handleResponse(
      res,
      'Failed to export Fable-Patch',
      (v): v is FablePatchDocumentDto => isRecordObj(v) && v.format === 'fable-patch' && v.schemaVersion === 1 && isRecordObj(v.config),
    );
  },

  async getFablePatchSchema(): Promise<FablePatchSchemaResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/schema`, { credentials: 'include', cache: 'no-store' });
    return handleResponse(
      res,
      'Failed to load Fable-Patch schema',
      (v): v is FablePatchSchemaResponse => isRecordObj(v) && typeof v.aiPromptTemplate === 'string' && isRecordObj(v.jsonSchema),
    );
  },

  async previewFablePatch(patch: unknown, mode: FablePatchMode): Promise<FablePatchPreviewResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/preview`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch, mode }),
    });
    return handleResponse(
      res,
      'Invalid Fable-Patch payload',
      (v): v is FablePatchPreviewResponse => isRecordObj(v) && typeof v.valid === 'boolean' && Array.isArray(v.diff),
    );
  },

  async applyFablePatch(patch: unknown, mode: FablePatchMode): Promise<FablePatchApplyResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/apply`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch, mode }),
    });
    return handleResponse(
      res,
      'Failed to apply Fable-Patch',
      (v): v is FablePatchApplyResponse => isRecordObj(v) && v.success === true && isRecordObj(v.persona),
    );
  },

  async listFablePatchSnapshots(): Promise<{ snapshots: FablePatchSnapshotSummary[] }> {
    const res = await fetch(`${BASE_URL}/fable-patch/snapshots`, { credentials: 'include', cache: 'no-store' });
    return handleResponse(
      res,
      'Failed to load Fable-Patch snapshots',
      (v): v is { snapshots: FablePatchSnapshotSummary[] } => isRecordObj(v) && Array.isArray(v.snapshots),
    );
  },

  async rollbackFablePatch(snapshotId?: string): Promise<{ success: boolean; restoredSnapshotId: string; persona: ModeratorPersona; policy: PolicyConfig }> {
    const res = await fetch(`${BASE_URL}/fable-patch/rollback`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshotId ? { snapshotId } : {}),
    });
    return handleResponse(
      res,
      'Failed to rollback Fable-Patch',
      (v): v is { success: boolean; restoredSnapshotId: string; persona: ModeratorPersona; policy: PolicyConfig } =>
        isRecordObj(v) && v.success === true && isRecordObj(v.persona),
    );
  },

  async generateFablePatch(prompt: string, includeCurrentContext = true): Promise<FablePatchGenerateResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/generate`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, includeCurrentContext }),
    });
    return handleResponse(
      res,
      'Failed to generate AI Fable-Patch',
      (v): v is FablePatchGenerateResponse => isRecordObj(v) && isRecordObj(v.patch) && isRecordObj(v.preview),
    );
  },

  async getProactiveOverview(): Promise<ProactiveOverviewResponse> {
    const res = await fetch(`${BASE_URL}/proactive/overview`, {
      credentials: 'include',
      cache: 'no-store',
    });
    return handleResponse(
      res,
      'Failed to load proactive overview',
      (v): v is ProactiveOverviewResponse => isRecordObj(v) && Array.isArray(v.opportunities) && isRecordObj(v.morningBrief),
    );
  },

  async triggerProactiveSweep(): Promise<ProactiveOverviewResponse> {
    const res = await fetch(`${BASE_URL}/proactive/sweep`, {
      method: 'POST',
      credentials: 'include',
    });
    const payload = await handleResponse(
      res,
      'Failed to run proactive sweep',
      (v): v is { overview: ProactiveOverviewResponse } =>
        isRecordObj(v) && isRecordObj(v.overview) && Array.isArray(v.overview.opportunities),
    );
    return payload.overview;
  },

  async actOnProactiveOpportunity(id: string, action: 'draft' | 'dismiss' | 'convert' | 'opt_out'): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/opportunities/${encodeURIComponent(id)}/action`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) throw new Error('Failed to update opportunity');
  },

  async setProactivePlaybookMode(kind: string, mode: 'shadow' | 'copilot' | 'autopilot', weeklyCap = 2): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/playbooks/${encodeURIComponent(kind)}`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, weeklyCap }),
    });
    if (!res.ok) throw new Error('Failed to update playbook mode');
  },

  async fulfillProactiveCommitment(id: string): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/commitments/${encodeURIComponent(id)}/fulfill`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) throw new Error('Failed to fulfill commitment');
  },

  async resolveKnowledgeGap(id: string, decision: 'approve' | 'dismiss'): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/knowledge-gaps/${encodeURIComponent(id)}/${decision}`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) throw new Error('Failed to resolve knowledge gap');
  },
};

export interface ProactiveOverviewResponse {
  brandId: string;
  generatedAt: number;
  opportunities: Array<{
    id: string;
    kind: string;
    chatId: string;
    title: string;
    reason: string;
    suggestedMessage: string;
    estimatedValue: number;
    priorityScore: number;
    state: string;
    playbookMode: 'shadow' | 'copilot' | 'autopilot';
  }>;
  commitments: Array<{
    id: string;
    chatId: string;
    party: 'agent' | 'customer';
    description: string;
    dueAt: number;
    status: string;
  }>;
  commitmentMetrics: {
    total: number;
    open: number;
    overdue: number;
    fulfilled: number;
    promiseKeptRate: number;
  };
  outcomeMetrics: {
    totalOpportunities: number;
    sentCount: number;
    repliedCount: number;
    convertedCount: number;
    optOutCount: number;
    replyRate: number;
    conversionRate: number;
    optOutRate: number;
  };
  playbooks: Array<{
    kind: string;
    mode: 'shadow' | 'copilot' | 'autopilot';
    weeklyCap: number;
  }>;
  knowledgeGaps: Array<{
    id: string;
    topic: string;
    sampleQuestion: string;
    occurrenceCount: number;
  }>;
  morningBrief: {
    unansweredChatsCount: number;
    pendingDraftsCount: number;
    knowledgeGapsCount: number;
    expectedPipelineValue: number;
    promiseKeptRate: number;
    proactiveReplyRate: number;
    proactiveOptOutRate: number;
  };
}
