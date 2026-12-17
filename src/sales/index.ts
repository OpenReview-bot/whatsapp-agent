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
export { SalesCatalogStore } from './catalog-store';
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
