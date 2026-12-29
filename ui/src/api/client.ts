export { brandBrainApi } from './client-shared';
export type {
  CircuitBreakerStatus,
  ContactMemoryItem,
  DraftCalibrationBucketDto,
  DraftCalibrationIntentDto,
  DraftCalibrationReportDto,
  FastDecisionCardDto,
  FunnelDispatchResult,
  FunnelMethodMeta,
  FunnelMode,
  FunnelTargetMeta,
  FunnelTargetResult,
  GroupMutationResult,
  ProactiveOverviewResponse,
  ShadowCalibrationReportDto,
  ShadowCandidateDto,
  ShadowProjectionDto,
  ShadowScopeDto,
  StickerResult,
} from './client-shared';
export { ApiError, type BrandScope, type BrandSourceInput } from './http';
export * from './sales-agent-client';

import { apiCore } from './client-core';
import { apiOps } from './client-ops';
import { apiInsights } from './client-insights';
import { auditApi } from './audit';
import { slaApi } from './sla';

export const api = {
  ...apiCore,
  ...apiOps,
  ...apiInsights,
  ...auditApi,
  ...slaApi,
};
