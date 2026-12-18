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
  DEFAULT_LOSS_REASONS,
  OPEN_STAGES,
  UNKNOWN_CURRENCY,
  type AtRiskEntry,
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
  verifyStoreWebhookSignature,
} from './store-webhooks';
export {
  SalesPipelineStore,
  defaultPlaybookConfig,
  InvalidDealFieldError,
  InvalidPipelineSettingsError,
  InvalidSalesConfigError,
  LossReasonRequiredError,
  type DealWriteInput,
  type PipelineIntelligence
} from './pipeline-store';
export { registerSalesTools } from './sales-tools';
export { SalesAgent, type SalesTurnResult } from './sales-agent';
export { registerSalesRoutes } from './sales-routes';
export { ProposalStore, PROPOSAL_TRANSITIONS, InvalidProposalError } from './proposal-store';
export { decideProposal, ProposalDecisionError } from './proposal-decisions';
export type { ProposalDecisionResult } from './proposal-decisions';
export { proposalFillTargets, suggestProposalFill } from './proposal-fill';
export type { FillRejectionReason, FillResult, FillSuggestion, FillTarget } from './proposal-fill';
export type { ProposalItem, ProposalItemInput, ProposalPricingStatus, ProposalStatus, SalesProposal } from './proposal-store';
