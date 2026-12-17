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
export { analyzeSalesSignals, extractRequestedDiscountPct } from './signal-detector';
export { SalesCatalogStore } from './catalog-store';
export { SalesPipelineStore, defaultPlaybookConfig, InvalidSalesConfigError } from './pipeline-store';
export { registerSalesTools } from './sales-tools';
export { SalesAgent, type SalesTurnResult } from './sales-agent';
export { registerSalesRoutes } from './sales-routes';
