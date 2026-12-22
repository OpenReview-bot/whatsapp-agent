export * from './types';
export {
  STAGE_TRANSITIONS,
  INITIAL_STAGE,
  validNextStages,
  isLegalTransition,
  isTerminalStage,
  clampToLegalAdvance,
  stageTeachingError,
  StageTransitionError,
  VacuousNextActionError,
  InvalidQualificationError,
  parseQualification,
  isQualified,
  mergeQualification,
  isVacuousNextAction,
  type StageTeachingError
} from './stage-machine';
export {
  atRiskRadar,
  buildForecast,
  calibrateStages,
  defaultPipelineSettings,
  intentCalibration,
  isLossCategory,
  lossAnalytics,
  monthlyEquivalentCents,
  normalizeCurrency,
  resolveProbability,
  routeNextAction,
  timeInStage,
  radarSeverityBand,
  radarSeverityRank,
  DEFAULT_LOSS_REASONS,
  OPEN_STAGES,
  UNKNOWN_CURRENCY,
  type AtRiskCode,
  type AtRiskEntry,
  type RadarAlertSeverity,
  type CurrencyForecast,
  type DealOutcomeHistory,
  type ForecastDeal,
  type IntentCalibrationReport,
  type LossAnalyticsRow,
  type PipelineForecast,
  type StageCalibration,
  type TimeInStageResult
} from './pipeline-intelligence';
export { analyzeSalesSignals, extractRequestedDiscountPct } from './signal-detector';
export { resolveFollowUpConfigWarning } from './followup-config-warning';
export { SalesCatalogStore, validateCatalogImageUrls, sanitizeCatalogImageUrls } from './catalog-store';
export {
  CatalogFeedError,
  MAX_FEED_ITEMS,
  STALE_FEED_MS,
  buildFeedPlan,
  catalogItemStaleness,
  fetchCatalogFeed,
  parseCatalogFeed,
  runDueCatalogFeedSyncs,
  syncCatalogFeed,
  type FeedSyncResult,
  type ParsedCatalogFeed,
} from './catalog-feed';
export { SalesOrdersStore, type StoreOrderInput, type StoreWebhookEventRecord } from './orders-store';
export {
  detectOrderStatusIntent,
  getStoreAdapter,
  intakeStoreWebhook,
  orderStatusReply,
  processPendingStoreEvents,
  createStoreOrderFetcher,
  verifyStoreWebhookSignature,
} from './store-webhooks';
export {
  SalesPipelineStore,
  defaultPlaybookConfig,
  InvalidDealFieldError,
  InvalidPipelineSettingsError,
  InvalidSalesConfigError,
  LossReasonRequiredError,
  type AtRiskEntryWithAlert,
  type DealWriteInput,
  type PipelineIntelligence,
  type PipelineSettingsPatch,
  type RadarAlertEventKind,
  type RadarAlertEventRecord,
  type RadarAlertRecord,
  type RadarAlertStatus,
  type RadarAlertSummary
} from './pipeline-store';
export {
  RadarAlertEngine,
  radarDealLabel,
  RADAR_DELIVERY_RETRY_MS,
  RADAR_QUIET_WINDOW_MS,
  type RadarAlertEngineDeps,
  type RadarDigestData,
  type RadarExecutiveContext,
  type RadarTickResult
} from './radar-alerts';
export { registerSalesTools } from './sales-tools';
export { SalesAgent, type SalesTurnResult } from './sales-agent';
export { registerSalesRoutes } from './sales-routes';
export { ProposalStore, PROPOSAL_TRANSITIONS, InvalidProposalError } from './proposal-store';
export { decideProposal, ProposalDecisionError } from './proposal-decisions';
export type { ProposalDecisionResult } from './proposal-decisions';
export { proposalFillTargets, suggestProposalFill } from './proposal-fill';
export type { FillRejectionReason, FillResult, FillSuggestion, FillTarget } from './proposal-fill';
export type { ProposalItem, ProposalItemInput, ProposalPricingStatus, ProposalStatus, SalesProposal } from './proposal-store';
export { resolveStoreCredentialKey, STORE_CREDENTIAL_KEY_ENV } from './store-credentials';
