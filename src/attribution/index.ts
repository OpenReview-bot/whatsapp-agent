export { captureFunnelParams, captureMetaReferral, captureOrganic } from './capture';
export type { CaptureContext } from './capture';
export { bindFunnelRef, captureFunnelClick, extractFunnelRefToken, funnelClickOf, funnelRefLine, parseFunnelParams } from './funnel-capture';
export type { FunnelCaptureResult, FunnelParams } from './funnel-capture';
export { AttributionStore, PENDING_CLICK_TTL_MS } from './store';
export type {
  AttributionCarryPreview, AttributionCarryResult, CarryOriginSummary, ConversionHealth,
  ConversionSuppressionCounts, ConversionSuppressionReason, LeadAdState, ListedConversion,
  PlatformConversionHealth,
} from './store';
export type {
  AttributionOrigin, AttributionPlatform, AttributionTouch, AttributionTouchInput,
  ClickIdKind, FunnelEntrySurface, PendingClickCounts, PendingClickInput,
} from './types';
export { campaignRevenue } from './rollup';
export { CONVERSION_EVENTS, DEFAULT_STAGE_EVENTS, planConversion } from './conversions';
export type { ConversionInput, ConversionPlan, ConversionSkipReason, PlannedConversion } from './conversions';
export { createOptOutSuppressionChecker } from './suppression';
export type { SuppressionChecker, SuppressionSources, SuppressionVerdict } from './suppression';
export { syncConversions } from './conversion-sync';
export type { ConversionSyncOptions, ConversionSyncResult, SyncableDeal } from './conversion-sync';
export {
  ATTRIBUTION_WINDOW_ENV, GOOGLE_SENDER_ENV, META_SENDER_ENV, PLATFORM_WINDOW_MAXIMA,
  createConversionSenderRouter, googleSenderFromEnv, metaSenderFromEnv, platformWindowsFromEnv,
} from './sender-config';
export type { AttributionWindows, MetaSenderEnv, PlatformWindows } from './sender-config';
export { buildMetaEventPayload, classifyMetaResponse, createMetaConversionsSender } from './meta-capi';
export type { MetaConversionsConfig, MetaEventPayload } from './meta-capi';
export {
  buildGoogleConversionPayload, classifyGoogleResponse, createGoogleConversionsSender,
  googleConversionDateTime, hashEmailForGoogle, hashPhoneForGoogle,
} from './google-ads';
export type { GoogleClickConversion, GoogleConversionsConfig, GoogleUploadPayload } from './google-ads';
export {
  DEFAULT_ATTRIBUTION_SETTINGS, attributionSettingsWarnings, decodeAttributionSettings,
  effectiveWindows, mergeAttributionSettings, parseAttributionSettingsPatch,
} from './settings';
export type {
  AttributionSettings, AttributionSettingsPatch, AttributionSettingsWarningContext,
} from './settings';
export { createGraphLeadFetcher, parseLeadFieldData, parseLeadgenChanges, processLeadAdsWebhook } from './lead-ads';
export type { LeadAdsDeps, LeadAdsResult, LeadFieldData, LeadIntake, LeadgenChange } from './lead-ads';
export { agentVisibleOrigin, formatAgentOriginLine } from './agent-origin';
export type { AgentVisibleOrigin } from './agent-origin';
export { CONVERSION_RETRY_LADDER_MS, MAX_CONVERSION_ATTEMPTS, SUPPRESSION_DEFER_MS, flushConversions, nextConversionRetryAt } from './outbox';
export type { ConversionGate, ConversionSender, DueConversion, FlushResult } from './outbox';
export type { AttributedDeal, CampaignRevenueReport, CampaignRevenueRow } from './rollup';
