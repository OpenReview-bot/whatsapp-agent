import { sendOperationView } from '../domain/send-operation';
import { buildDiagnosticBundle, diagnosticBundleFileName, readAppVersion } from '../observability/diagnostic-bundle';
import { capabilityMatrix, resolveRuntimeProfile } from '../runtime-profile';
import { registerOwnerAttributionReport, type OwnerAttributionReport } from '../attribution/owner-report';
import { registerFunnelCaptureRoutes, type FunnelCaptureDeps } from './funnel-capture-routes';
import { registerLeadAdsRoutes, type LeadAdsRouteDeps } from './lead-ads-routes';
import type { AttributionStore } from '../attribution/store';
import { registerOwnerPromptRoutes, type OwnerPromptReport } from '../prompts/routes';
import { registerOwnerAgendaRoutes, type OwnerAgenda } from '../agenda/owner-agenda';
import { registerPublicBookingRoutes } from '../agenda/public-booking';
import { secureHeaders } from 'hono/secure-headers';
import { createHash } from 'node:crypto';
import { decodeAssistantSettings, isVoiceProfile, replyDelayRangeError } from '../domain/assistant-settings';
import {
  materializeShareableCard, parseShareSelection, resolveSharePayload, shareSourceMetadata,
  SHAREABLE_CARD_FIELDS, type ShareableCardField,
} from '../domain/shareable-sources';
import { CALL_STATUSES } from '../domain/call-log-store';
import { GroupAdminError, type GroupAdminService } from '../agent/group-admin-service';
import type { GroupRecord } from '../domain/group-store';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { MEDIA_LIMITS, sniffImageMime, sharedMediaLimiter, decodeStickerBase64, readRequestBodyTextWithCap, readRequestBodyBytesWithCap, MediaTooLargeError, fetchGuardedImage } from '../agent/media-bounds';
import { admitMedia, mediaOutboxDir, MediaRefusalError, prepareMediaForSend, resolveMediaRoots, writeOutboxFile, type MediaDescriptor } from '../media/media-store';
import { sharedAudioPrep } from '../media/audio-prep';
import type { MediaRetrievalService } from '../agent/media-retrieval';
import {
  MEDIA_ERROR_HTTP_STATUS,
  MediaReferenceError,
  MediaRetrievalError,
  mediaAffordance,
  safeMediaFileName,
  verifyMediaReference,
} from '../domain/media-descriptor';
import { buildSpawnEnv } from '../spawn-env';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { VoiceDesignPlan } from '../ai/voice-design-planner';
import { selectVoiceProfile, VoiceCreationError } from '../ai/voice-synthesizer';
import { TtsUnavailableError, type TtsProvider } from '../ai/providers/speech';
import { DesignedVoiceError, isDesignedVoiceId, syntheticAudioDisclosure, syntheticAudioDisclosureComment, CLONE_CONSENT_MAX_BYTES, CLONE_SOURCE_MAX_BYTES } from '../domain/designed-voices';
import { cloneVoiceLifecycle, deleteDesignedVoiceLifecycle, eraseRetainedSamplesLifecycle, listDesignedVoices, recloneDesignedVoiceLifecycle, renameDesignedVoiceLifecycle, revokeDesignedVoiceLifecycle } from '../ai/designed-voice-lifecycle';
import type { VoiceSampleStore } from '../ai/voice-sample-store';
import type { MemoryStore } from '../domain/memory-store';
import type { DossierReextractionService } from '../domain/dossier-reextract';
import type { HistoryBackfillService } from '../domain/history-backfill';
import { ConversationWorkPendingError } from '../domain/db';
import { resolveDataDir } from '../domain/data-dir';
import { isValidReaction } from '../domain/send-ledger';
import { renderInteractiveSummary, validateInteractivePayload } from '../domain/interactive-message';
import { renderPollSummary, validatePollPayload, type PollResults } from '../domain/poll-message';
import { mapPollClosed } from '../domain/event-catalog';
import { PollUnavailableError } from '../domain/send-intent-service';
import { SendIntentService } from '../domain/send-intent-service';
import { BAILEYS_ACCOUNT_KEY, OutboundGate, outboundPolicyFromPersona } from '../domain/outbound-budget';
import { createWhatsAppVerificationService, type WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { registerVerificationRoutes } from './verification-routes';
import {
  renderContactSummary, renderLocationSummary, validateContactCardPayload, validateLiveShareStart,
  validateLiveShareUpdate, validateLocationPayload,
} from '../domain/location-contact-message';
import type { LiveShareService } from '../domain/live-share-service';
import { isRecord } from '../domain/sqlite-values';
import type { ChatListFilter, ChatMessage } from '../domain/types';
import { parsedRulePreview, ruleTextContinuousIssue, ruleTextValuesIssue, rulesFromEnforcedRules } from '../domain/conditional-rules';
import { attachClaimGateTraces, attachRuleTraces } from '../domain/rule-trace-pairing';
import { CONTACT_STAGES, CONVERSATION_STATUSES, GROUP_POLICIES } from '../domain/types';
import { CHAT_LIST_SORTS, ChatListCursorError, parseChatListSort } from '../domain/chat-list-query';
import {
  MESSAGE_TYPES,
  MessageSearchError,
  type MessageSearchFilters,
  type MessageType,
} from '../domain/message-search';
import { isValidAssignee, parseConversationStatus } from '../domain/conversation-lifecycle';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { ProactiveCoordinator } from '../agent/proactive-coordinator';
import {
  isOpportunityKind,
  isPlaybookMode,
  type ProactiveIntelligenceStore,
} from '../agent/proactive-intelligence-store';
import {
  RECYCLE_WINDOW_MS,
  evaluateMuteSignal,
  evaluateStuckConnecting,
  type MuteEvaluation,
} from '../transport/mute-signal';
import type { TransportHealthSnapshot } from '../transport/transport-health-store';
import { diffPhoneHealth, type MetaHealthTransition, type MetaPhoneHealth } from '../transport/meta-error';
import { MetaCloudTransportError } from '../transport/meta-cloud-api';
import type { SSEBroadcaster } from './sse';
import { parseFunnelMethodConfig, type FableFunnelEngine } from '../funnel';
import { createDefaultFunnelEngine } from '../funnel/default-engine';
import { registerDashboardAuth, isAppLocalOwner, isAppOpenLocal, isAppOwnerSession } from './dashboard-auth';
import { evaluateHostPinning, resolveHostPinningConfig, type HostPinningConfig } from './host-pinning';
import { registerTeamCoordinatorApprovalPreviewRoutes } from './team-coordinator-approval-preview-routes';
import { registerTeamCoordinatorApprovalRoutes, type TeamCoordinatorApprovalRoutes } from './team-coordinator-approval-routes';
import { registerTeamCoordinatorHostRoutes, type ProductionHostState } from './team-coordinator-host-routes';
import { registerTeamCoordinatorGrantRoutes, type TeamCoordinatorGrantRoutes } from './team-coordinator-grant-routes';
import { registerProjectEnrollmentRequests, type ProjectEnrollmentConfig } from './team-coordinator-enrollment-requests';
import { registerProjectLibraryRoutes, type ProjectLibraryConfig } from './team-coordinator-library-routes';
import { registerTeamCoordinatorDraftProposeRoutes, type TeamCoordinatorDraftProposeRoutes } from './team-coordinator-draft-propose-routes';
import { registerTeamCoordinatorDraftAssignmentRoutes, type TeamCoordinatorDraftAssignmentRoutes } from './team-coordinator-draft-assignment-routes';
import { registerTeamCoordinatorContextRoutes } from './team-coordinator-context-routes';
import { registerTeamCoordinatorMemberRoutes } from './team-coordinator-member-routes';
import { registerTeamCoordinatorMutationRoutes, type TeamCoordinatorMutationConfig } from './team-coordinator-mutation-routes';
import { registerTeamCoordinatorMetadataRoutes } from './team-coordinator-metadata-routes';
import type { CapabilityEngine } from '../agent/capabilities-api';
import { executeApprovedPlannerAction, PLANNER_DRAFT_SERVER } from '../agent/bounded-planner';
import { executeApprovedHarnessTool } from '../agent/approved-tool-execution';
import { createMcpHttpHandler, registerMcpHttpRoute, type McpHttpRouteDeps } from '../mcp/http-endpoint';
import { grantTrifectaApproval, isTrifectaDraft } from '../mcp/trifecta-guard';
import { runtimeAttachAllowedTools, type RuntimeReadMcpHandler } from './runtime-attach';
import { registerTeamCoordinatorProjectRoutes, type TeamCoordinatorProjectRoutes } from './team-coordinator-project-routes';
import { registerTeamCoordinatorRoutes, type TeamCoordinatorDigestRoutes } from './team-coordinator-routes';
import { registerCeoExecutiveSettingsRoutes } from './team-coordinator-executive-routes';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import { recordDraftDecision } from '../agent/team-coordinator/executive/owner-preferences';
import { UserMemoryManager } from '../domain/user-memory';
import { handleGitHubWebhook } from './github-webhook';
import { cleanWorkspaceData } from './workspace-cleaner';
import { registerBroadcastRoutes } from './broadcast-routes';
import { registerStatusRoutes } from './status-routes';
import type { StatusService } from '../agent/status-service';
import { registerOwnerIdentityReview, type OwnerIdentityReview } from './owner-identity-review';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import { registerCrmRoutes } from '../crm/crm-routes';
import { registerClaimBackfillRoutes } from './claim-backfill-routes';
import type { LabelSyncService } from '../crm/label-sync-service';
import { registerChatwootRoutes } from '../integrations/chatwoot/chatwoot-routes';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import { IDEMPOTENCY_RESERVATION_MS, IDEMPOTENCY_TTL_MS, normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { respondIdempotent, runIdempotent } from './idempotency';
import { BroadcastComposer } from '../agent/broadcast-composer';
import { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { DualMemoryManager } from '../domain/learning-memory';
import type { ReflectionWorker } from '../agent/reflection-worker';
import type { ReflectionEngine } from '../ai/reflection-engine';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import { isWebhookArchiveStatus, type WebhookArchiveRow, type WebhookReplayService } from '../domain/webhook-archive';
import type { RsiLedger } from '../domain/rsi-ledger';
import type { RsiCycleOrchestrator } from '../ai/rsi-loop';
import type { JepaWorldModel } from '../ai/jepa-world-model';
import type { McpClientManager } from '../mcp/client-manager';
import { AiUsageLedger } from '../ai/usage-ledger';
import { AiTrafficRadar } from './ai-traffic-radar';
import { registerOpsSecurityRoutes } from './ops-security-routes';
import { registerControlPlaneRoutes } from './control-plane-routes';
import { AutonomousRunBrake } from '../agent/run-brake';
import { BudgetPolicyStore } from '../ai/budget-policy-store';
import { DecisionQueueStore } from '../domain/decision-queues';
import { ToolSafeguardAuditLedger } from '../security/tool-safeguard-audit';
import { SecretProposalStore } from '../security/secret-proposals';
import { registerFounderRoutes } from './founder-routes';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import type { SalesPipelineStore } from '../sales/pipeline-store';
import { RetentionScheduler, type RetentionSweepReport } from '../persistence/retention-sweep';
import type { ResolvedRetentionPolicy } from '../persistence/retention-policy';
import { registerFablePatchRoutes } from './fable-patch-routes';
import { registerFlywheelRoutes, type FlywheelRouteDeps } from './flywheel-routes';
import type { FablePatchConfig, FablePatchDocument } from '../domain/fable-patch';

// #501 slice 1: group route helpers. The invite code is a bearer credential:
// metadata and list responses omit it; only the invite endpoints return it,
// to the authenticated owner surface.
function publicGroup(record: GroupRecord) {
  const { inviteCode: _inviteCode, ...group } = record;
  return group;
}

function groupError(c: Context, error: unknown) {
  if (error instanceof GroupAdminError) {
    const status = error.code.startsWith('invalid_') ? 400
      : error.code === 'not_admin' || error.code === 'not_participant' ? 403
      : error.code === 'recipient_opted_out' || error.code === 'confirmation_invalid' ? 409
      : error.code === 'rate_limited' ? 429
      : 502;
    return c.json({ error: error.message, code: error.code }, status);
  }
  logEvent('warn', 'group_admin_route_failed', { error: describeErrorDetail(error) });
  return c.json({ error: 'Group operation failed' }, 500);
}

function groupAdminUnavailable(c: Context) {
  return c.json({ error: 'Group administration is not available on this transport (Baileys group operations required)' }, 501);
}

/** #258 slice 13: strict base64 decode for cloning samples; WAV validation runs later. */
function decodeCloneSampleBase64(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  return Buffer.from(value, 'base64');
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function funnelDeclaredBodyTooLarge(c: Context, maxBytes: number): boolean {
  return Number(c.req.header('content-length') ?? 0) > maxBytes;
}

function stringRecordValue(value: unknown): Record<string, string> | undefined {
  if (!isRecordValue(value)) return undefined;
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
  return out;
}

/**
 * Read a funnel JSON body with a byte cap (#446). The declared
 * Content-Length is only a pre-check (chunked bodies carry none), so
 * the actual bytes are capped while streaming, before parsing.
 */
async function readFunnelJson(
  c: Context,
  maxBytes: number
): Promise<{ tooLarge: boolean; body: Record<string, unknown> | null }> {
  try {
    const parsed: unknown = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, maxBytes));
    if (!isRecordValue(parsed)) return { tooLarge: false, body: null };
    return { tooLarge: false, body: parsed };
  } catch (err) {
    return { tooLarge: err instanceof MediaTooLargeError, body: null };
  }
}

/** Latest of the present timestamps, or null when none is known. */
function maxTimestamp(...values: (number | null | undefined)[]): number | null {
  const present = values.filter((value): value is number => typeof value === 'number');
  return present.length ? Math.max(...present) : null;
}

function effectiveOriginFor(c: Context, hostPinning: HostPinningConfig): string {
  const result = evaluateHostPinning(
    { url: c.req.url, header: (name) => c.req.header(name) },
    hostPinning,
  );
  // The host-pinning middleware rejects unpinned hosts before any route or
  // origin check runs; a failed evaluation here can only mean the request
  // never reaches a handler, so fall back to the transport origin.
  return result.ok ? result.effectiveOrigin : new URL(c.req.url).origin;
}

// A short heartbeat survives reverse proxies that drop idle HTTP streams after 10 seconds.
export const SSE_KEEP_ALIVE_MS = 5000;

/** #452: compact sweep summary for the health surface; the full report lives on /api/db/retention. */
function summarizeSweep(report: RetentionSweepReport): Record<string, unknown> {
  return {
    ok: report.ok,
    dryRun: report.dryRun,
    startedAt: report.startedAt,
    durationMs: report.durationMs,
    emptied: report.tables.reduce((sum, t) => sum + t.emptied, 0),
    deleted: report.tables.reduce((sum, t) => sum + t.deleted, 0),
    budgetExhausted: report.budgetExhausted,
    failedTables: report.tables.filter((t) => t.status === 'failed').map((t) => t.table),
  };
}

/** #452: operator-readable resolved retention policy, rationale included. */
function serializeRetentionPolicy(policy: ResolvedRetentionPolicy): Record<string, unknown> {
  return {
    enabled: policy.enabled,
    batchSize: policy.batchSize,
    runBudgetRows: policy.runBudgetRows,
    intervalMs: policy.intervalMs,
    dbWarnBytes: policy.dbWarnBytes,
    tableWarnBytes: policy.tableWarnBytes,
    warnings: policy.warnings,
    tables: Object.fromEntries(Object.values(policy.tables).map((t) => [t.table, {
      ...(t.emptyAfterMs === undefined ? {} : { emptyAfterMs: t.emptyAfterMs }),
      ...(t.emptyFailedAfterMs === undefined ? {} : { emptyFailedAfterMs: t.emptyFailedAfterMs }),
      deleteAfterMs: t.deleteAfterMs,
      floorMs: t.floorMs,
      ceilingMs: t.ceilingMs,
      rationale: t.rationale,
    }])),
  };
}

export interface ApiDependencies {
  registerRuntimeReadMcp?: (handler: RuntimeReadMcpHandler) => void;
  /** #497: owner-closed polls reach the runtime's poll automation runner. */
  onPollClosed?: (results: PollResults) => void;
  memoryStore: MemoryStore;
  whatsappClient?: WhatsAppSocketClient;
  /** #502: two-way WhatsApp label ↔ CRM tag sync (Baileys runtimes only). */
  labelSync?: LabelSyncService;
  /** WA-023: explicit profile state for capability reporting and disabled responses. */
  runtimeProfile?: string;
  capabilityMatrix?: Array<{ capability: string; enabled: boolean; reason: string }>;
  funnelDisabled?: boolean;
  /**
   * #265: the founder pricing calculators (/api/founder/*) are seller tools,
   * registered only when set here or with FOUNDER_TOOLS_ENABLED=1. Off by default.
   */
  founderTools?: boolean;
  moderatorAgent: ModeratorAgent;
  /** #625: dossier re-extraction service for the operator re-extract route. */
  dossierReextraction?: Pick<DossierReextractionService, 'requestReextraction' | 'flush'>;
  sse: SSEBroadcaster;
  audioTranscriber?: AudioTranscriber;
  /** #258 slice 3: the TTS capability slot (Google synthesizer or an honest unavailable slot). */
  voiceSynthesizer?: TtsProvider;
  /** #258 slice 14: encrypted voice-sample store for retention/re-clone. */
  voiceSampleStore?: VoiceSampleStore;
  voiceDesignPlanner?: (brief: string) => Promise<VoiceDesignPlan>;
  fablePatchPlanner?: (brief: string, current?: FablePatchConfig) => Promise<FablePatchDocument>;
  funnelEngine?: FableFunnelEngine;
  dashboardToken?: string;
  ownerAgenda?: OwnerAgenda;
  ownerAttributionReport?: OwnerAttributionReport;
  /** #463 slice b: public funnel-click capture; absent when the brand has not opted in. */
  funnelCapture?: FunnelCaptureDeps;
  /** #463: Meta Lead Ads webhook intake; absent until the owner configures it. */
  leadAds?: LeadAdsRouteDeps;
  /** #463: attribution store for the #424 merge carry, when the runtime captures attribution. */
  crmAttribution?: { brandId: string; store: AttributionStore };
  /** #459: the composed prompt a scope resolves to right now; read-only. */
  ownerPromptReport?: OwnerPromptReport;
  ownerIdentityReview?: OwnerIdentityReview;
  /** #582: verified identity components for contact retrieval; meta-cloud runtimes only. */
  contactDirectory?: Pick<ContactIdentityDirectory, 'componentAliases' | 'resolve'>;
  brandId?: string;
  /** #442 host pinning overrides; default to AGENT_ALLOWED_HOSTS / AGENT_TRUSTED_PROXY / HOST env. */
  allowedHosts?: string[];
  trustedProxy?: boolean;
  bindHost?: string;
  teamCoordinatorDigest?: TeamCoordinatorDigestRoutes;
  /** Opt-in browser context; uses the same owner mapping as the digest and catalog. */
  teamCoordinatorContext?: boolean;
  teamCoordinatorContextReady?: ()=>boolean;
  /** Opt-in reads use the exact dashboard owner, database and project grant supplied with the digest. */
  teamCoordinatorMetadata?: boolean;
  /** Member roster is a separate opt-in using the same exact project read grant. */
  teamCoordinatorRoster?: boolean;
  /** Optional installed catalog candidates; the existing digest workspace and project grant still authorize every ID. */
  teamCoordinatorProjects?: Pick<TeamCoordinatorProjectRoutes, 'candidateProjectIds'|'readProjectPage'>;
  teamCoordinatorProductionHost?: ProductionHostState;
  proactiveCoordinator?: ProactiveCoordinator;
  proactiveIntelligenceStore?: ProactiveIntelligenceStore;
  teamCoordinatorEnrollment?: Pick<ProjectEnrollmentConfig,'canManageProject'>;
  teamCoordinatorGrants?: Omit<TeamCoordinatorGrantRoutes,'database'|'dashboardOwner'>;
  /** Opt-in decision persistence; authority and resolver are explicit, identity/database are shared with the digest. */
  teamCoordinatorApproval?: Omit<TeamCoordinatorApprovalRoutes, 'database' | 'dashboardOwner'>;
  /** Exact pending preview only, using the same initialized store and resolver as decisions. */
  teamCoordinatorApprovalPreview?: boolean;
  teamCoordinatorLibraries?: Pick<ProjectLibraryConfig,'canManageProject'|'readRoomMembers'>;
  teamCoordinatorDraft?: Omit<TeamCoordinatorDraftProposeRoutes,'dashboardOwner'>;
  /** #258 slice 11: consented-roster reads and owner draft assignments; scope comes from the shared coordinator scope. */
  teamCoordinatorDraftAssignments?: Pick<TeamCoordinatorDraftAssignmentRoutes,'roster'|'assignments'>;
  teamCoordinatorMutation?: Omit<TeamCoordinatorMutationConfig, 'database' | 'dashboardOwner'>;
  sseHeartbeatMs?: number;
  dualMemoryManager?: DualMemoryManager;
  reflectionWorker?: ReflectionWorker;
  reflectionEngine?: ReflectionEngine;
  /** #458: live flywheel judge surface (Evolution gaps + proposal review queue). */
  flywheel?: FlywheelRouteDeps;
  rsiLedger?: RsiLedger;
  rsiOrchestrator?: RsiCycleOrchestrator;
  jepaWorldModel?: JepaWorldModel;
  sendIntents?: SendIntentService;
  /** #501: group metadata + invite lifecycle; absent on Meta Cloud (no group admin there). */
  groupAdmin?: GroupAdminService;
  /** #493: shared onWhatsApp verification service; built from the store + transport when absent. */
  verification?: WhatsAppVerificationService;
  /** #504: owner live-share sessions; routes answer 503 when unwired. */
  liveShares?: LiveShareService;
  /** #504: Chatwoot bridge; routes register only when the runtime wires it. */
  chatwootBridge?: ChatwootBridge;
  diagnostics?: DiagnosticsCore;
  transportMode?: 'baileys' | 'meta-cloud';
  webhookReplay?: WebhookReplayService;
  /** #413: Meta phone quality + messaging tier for the status surface (meta-cloud mode only). */
  metaPhoneHealth?: () => Promise<MetaPhoneHealth>;
  /**
   * #413: called when the Meta phone-health observation changes meaningfully
   * (quality/tier transition, lookup outage or recovery). The runtime wires
   * this to its operator surfaces; the API also logs and exposes the last
   * transition on /api/status regardless.
   */
  onMetaPhoneHealthTransition?: (event: {
    transitions: MetaHealthTransition[];
    health: MetaPhoneHealth | 'unavailable';
    atMs: number;
  }) => void;
  /** #413: background Meta health poll interval; defaults to 5 minutes. Tests may raise it. */
  metaPhoneHealthPollMs?: number;
  dataDir?: string;
  mcpClientManager?: McpClientManager;
  broadcastOrchestrator?: BroadcastOrchestrator;
  statusService?: StatusService;
  ceoSettings?: CeoExecutiveSettingsStore;
  usageLedger?: AiUsageLedger;
  runBrake?: AutonomousRunBrake;
  budgetPolicies?: BudgetPolicyStore;
  decisionQueues?: DecisionQueueStore;
  safeguardAudits?: ToolSafeguardAuditLedger;
  secretProposals?: SecretProposalStore;
  /** #258: active LLM provider facts for the status surface. */
  llmProvider?: { id: string; capabilities: Record<string, boolean>; supportedModels: readonly { id: string; name: string }[]; webSearch?: { available: boolean; provider: string }; transcription?: { available: boolean; provider: string }; tts?: { available: boolean; provider: string; streaming?: boolean; storedVoices?: boolean; voiceCloning?: boolean; designedVoices?: number; clonedVoices?: number; designedVoiceLifecycle?: { active: number; consentRevoked: number; deleted: number; providerDeleteFailed: number }; sampleRetention?: { available: boolean; retained: number; nearestExpiry?: string } }; draft?: { available: boolean; provider: string; model?: string; implementation?: string; tokenSource?: string; location?: string; tokenCached?: boolean; consentedRoster?: { available: boolean; consentedMembers: number; ownerId: string } } };
  trafficRadar?: AiTrafficRadar;
  capabilities?: CapabilityEngine;
  salesPipeline?: SalesPipelineStore;
  /** #452: retention lifecycle owner; an unstarted one is created when absent. */
  retention?: RetentionScheduler;
  /** #579: lazy media retrieval behind the media endpoints and viewer. */
  mediaRetrieval?: MediaRetrievalService;
  /** #580: composed older-history fetch service; absent refuses backfill honestly. */
  historyBackfill?: HistoryBackfillService;
}

function archiveRowView(row: WebhookArchiveRow, includeRaw = false): Record<string, unknown> {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    receivedAt: row.receivedAt,
    signatureValid: row.signatureValid,
    attempts: row.attempts,
    replayCount: row.replayCount,
    droppedCount: row.droppedCount,
    reasonCode: row.reasonCode,
    lastError: row.lastError,
    truncated: row.truncated,
    historical: row.historical,
    nextAttemptAt: row.nextAttemptAt,
    processedAt: row.processedAt,
    rawBytes: row.rawBody.length,
    ...(includeRaw ? { rawBody: row.rawBody, headers: row.headers } : {}),
  };
}

// #578: query parsing for the message-search routes. Typed errors map to
// HTTP statuses in the handlers; these helpers only narrow raw strings.
function searchErrorStatus(error: MessageSearchError): 400 | 404 | 409 {
  return error.code === 'message_not_found' ? 404 : error.code === 'ambiguous_message_id' ? 409 : 400;
}

function searchTimestamp(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new MessageSearchError('invalid_filter', `${field} must be a ms epoch timestamp or ISO date`);
  return parsed;
}

function searchBoolean(raw: string | undefined, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new MessageSearchError('invalid_filter', `${field} must be 1, 0, true, or false`);
}

function searchCount(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new MessageSearchError('invalid_filter', `${field} must be a non-negative integer`);
  return Number(raw);
}

function searchMatchMode(raw: string | undefined): MessageSearchFilters['matchMode'] {
  if (raw !== undefined && raw !== 'all' && raw !== 'any') {
    throw new MessageSearchError('invalid_filter', "matchMode must be 'all' or 'any'");
  }
  return raw;
}

function searchMessageType(raw: string | undefined): MessageType | undefined {
  if (raw === undefined) return undefined;
  const found = MESSAGE_TYPES.find((type) => type === raw);
  if (!found) throw new MessageSearchError('invalid_filter', `type must be one of ${MESSAGE_TYPES.join(', ')}`);
  return found;
}

/** #579: typed media failures map to their HTTP status; anything else is a retryable 503. */
function mediaErrorResponse(c: Context, error: unknown) {
  if (error instanceof MediaRetrievalError) {
    return c.json({ status: error.code, message: error.message }, MEDIA_ERROR_HTTP_STATUS[error.code]);
  }
  return c.json({ status: 'transport_unavailable', message: 'Media retrieval failed' }, 503);
}

/** #504: the wire view of a live-share session (coordinates are the owner's own). */
function liveShareSessionView(session: ReturnType<LiveShareService['getActive']>) {
  return session ? {
    id: session.id, chatId: session.chatId, state: session.state,
    ...(session.anchorMessageId ? { anchorMessageId: session.anchorMessageId } : {}),
    ...(session.caption ? { caption: session.caption } : {}),
    durationSeconds: session.durationSeconds, startedAt: session.startedAt, expiresAt: session.expiresAt,
    ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
    ...(session.endReason ? { endReason: session.endReason } : {}),
    lastSequence: session.lastSequence, lastClientSequence: session.lastClientSequence,
    latitude: session.lastLatitude, longitude: session.lastLongitude,
    lastSentAt: session.lastSentAt, lastUpdateAt: session.lastUpdateAt,
  } : null;
}

export function createApiServer(deps: ApiDependencies): Hono {
  const app = new Hono();
  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      mediaSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      workerSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      frameSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
      manifestSrc: ["'self'"],
    },
    xFrameOptions: 'DENY',
    referrerPolicy: 'no-referrer',
    // Keep existing cross-origin API compatibility and local HTTP development.
    strictTransportSecurity: false,
    crossOriginResourcePolicy: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
  }));
  const getWorkspaceDataDir = () => deps.dataDir ?? deps.memoryStore.getDataDir?.() ?? resolveDataDir();
  // #415: an owner send answers the chat, so held stand-down drafts for it are stale.
  const supersedeHeldDraftsAfterHumanSend = (chatId: string, state: string, createdAt: number) => {
    if (!['accepted', 'delivered', 'read'].includes(state)) return;
    let expired: string[];
    try {
      expired = deps.memoryStore.expireHeldDraftsForChat(chatId, undefined, createdAt);
    } catch (error: unknown) {
      logEvent('warn', 'held_drafts_expiry_failed', { error: describeErrorDetail(error) });
      return;
    }
    if (expired.length === 0) return;
    logEvent('info', 'held_drafts_superseded', { chat: hashChatId(chatId), count: expired.length, by: 'human_send' });
    for (const draftId of expired) deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
  };

  // #493: one verification service for the gate, broadcast preflight,
  // import preflight, and the operator routes. The runtime passes its
  // instance; embedded/test use builds one from the store and (on
  // Baileys) the socket probe. Meta Cloud gets no probe: unsupported,
  // honestly reported.
  const verificationProbeClient = deps.transportMode !== 'meta-cloud' ? deps.whatsappClient : undefined;
  const verification = deps.verification ?? deps.sendIntents?.verificationRef() ?? createWhatsAppVerificationService({
    store: deps.memoryStore.getWhatsAppVerificationStore(),
    ...(verificationProbeClient
      ? { probe: { verifyBatch: (digits: readonly string[]) => verificationProbeClient.verifyOnWhatsApp(digits) } }
      : {}),
    getPersona: () => deps.moderatorAgent.getPersona(),
    hasInboundHistory: (chatId) => deps.memoryStore.hasInboundMessage(chatId),
    emitCatalog: (emission) => {
      try {
        deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
      } catch (err) {
        logEvent('warn', 'catalog_event_emit_failed', { event: emission.event, error: describeErrorDetail(err) });
      }
    },
  });
  let delivery = deps.sendIntents;
  const interactiveDelivery = () =>
    deps.transportMode === 'meta-cloud' && delivery?.interactiveAvailable ? delivery : undefined;
  const getDelivery = () => delivery ??= new SendIntentService({
    memoryStore: deps.memoryStore,
    diagnostics: deps.diagnostics,
    verification,
    sendText: (chatId, text, options) => {
      if (!deps.whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return deps.whatsappClient.sendMessage(chatId, text, options);
    },
    sendReaction: deps.whatsappClient
      ? (chatId, messageId, emoji) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendReaction(chatId, messageId, emoji);
        }
      : undefined,
    sendSticker: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? (chatId, bytes, options) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendSticker(chatId, bytes, options);
        }
      : undefined,
    // #464: image intents (catalog product photos) retry through this service too.
    prepareImage: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? (mediaUrl) => fetchGuardedImage(mediaUrl)
      : undefined,
    sendImage: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? (chatId, bytes, options) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendRichMedia(chatId, {
            kind: 'image', buffer: bytes, caption: options?.caption, mimetype: options?.mimetype
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    prepareVoice: deps.voiceSynthesizer?.available
      ? async (text, chatId) => {
          if (!deps.voiceSynthesizer) throw new Error('Voice synthesizer unavailable');
          const opus = await deps.voiceSynthesizer.synthesizeVoice(text, selectVoiceProfile(deps.moderatorAgent.getPersona(), chatId));
          const enriched = await sharedAudioPrep.enrichOpus(opus, false);
          return { bytes: enriched.bytes, seconds: enriched.seconds, durationSeconds: enriched.durationSeconds, waveform: enriched.waveform, waveformPresent: enriched.waveformPresent };
        }
      : undefined,
    sendVoice: deps.whatsappClient
      ? (chatId, audio, options) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendVoiceNote(chatId, audio, {
            replyToMessageId: options?.replyToMessageId, seconds: options?.seconds, waveform: options?.waveform
          });
        }
      : undefined,
    // #497: native polls ride the Baileys socket in the fallback service too.
    pollTransport: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? {
          send: (chatId, payload) => {
            if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
            return deps.whatsappClient.sendPoll(chatId, payload);
          }
        }
      : undefined,
    // #584: file/voice media sends through the same ledger as text.
    prepareMedia: (media) => prepareMediaForSend(media, resolveMediaRoots(getWorkspaceDataDir())),
    sendDocument: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? (chatId, prepared, options) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendRichMedia(chatId, {
            kind: 'document', buffer: prepared.bytes, fileName: prepared.fileName,
            mimetype: prepared.mimetype, caption: options?.caption
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    sendAudioFile: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? (chatId, prepared, options) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendRichMedia(chatId, {
            kind: 'audio', buffer: prepared.bytes, mimetype: prepared.mimetype
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    // #504 final: video sends + mirror staging parity with the runtime service.
    sendVideoFile: deps.whatsappClient && deps.transportMode !== 'meta-cloud'
      ? (chatId, prepared, options) => {
          if (!deps.whatsappClient) throw new Error('WhatsApp client unavailable');
          return deps.whatsappClient.sendRichMedia(chatId, {
            kind: 'video', buffer: prepared.bytes, caption: options?.caption, mimetype: prepared.mimetype
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    stageSentMedia: (input) => deps.chatwootBridge?.stageOutboundMedia({ ...input, kind: input.mediaKind }),
    publish: (event, data) => deps.sse.broadcast(event, data)
  });
  // #497: native polls ride Baileys; Meta-only runtimes refuse with the capability reason.
  const pollDelivery = () => {
    const service = getDelivery();
    return service.pollAvailable ? service : undefined;
  };
  // WA-023: when the profile disables the funnel, routes answer with explicit disabled
  // responses instead of silently creating an engine.
  const funnelEngine = deps.funnelDisabled ? undefined : (deps.funnelEngine ?? createDefaultFunnelEngine());

  // #452: retention lifecycle. The runtime passes its started scheduler; an
  // unstarted one keeps the operator routes functional in embedded/test use.
  const retention = deps.retention ?? new RetentionScheduler({
    runSweep: (policy, options) => deps.memoryStore.runRetentionSweep(policy, options),
    diagnostics: deps.diagnostics,
    onVacuum: () => deps.memoryStore.checkpointAndVacuum(),
  });

  // #442: pin Host before anything else can act on the request. Only loopback
  // and operator-configured hosts reach the API in any mode, so a rebound
  // foreign origin cannot match itself into a same-origin pass below.
  const dashboardToken = deps.dashboardToken ?? '';
  const hostPinning = resolveHostPinningConfig(process.env, {
    dashboardToken,
    allowedHosts: deps.allowedHosts,
    trustedProxy: deps.trustedProxy,
    bindHost: deps.bindHost,
  });
  const trustedOrigin = (origin: string) => hostPinning.allowedOrigins.has(origin);
  const getEffectiveRequestOrigin = (c: Context) => effectiveOriginFor(c, hostPinning);
  app.use('*', async (c, next) => {
    const result = evaluateHostPinning(
      { url: c.req.url, header: (name) => c.req.header(name) },
      hostPinning,
    );
    if (!result.ok) {
      logEvent('warn', 'host_pinning_rejected', { reason: result.reason });
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Forbidden host' }, 403);
    }
    await next();
    return undefined;
  });

  // Only configured origins may issue browser mutations or read cross-origin API responses.
  // CLI/service callers without a browser Origin remain supported; bind the server to loopback by default.
  app.use('*',async(c,next)=>{
    const origin=c.req.header('origin');
    if(origin && origin !== getEffectiveRequestOrigin(c) && !trustedOrigin(origin) && !['GET','HEAD','OPTIONS'].includes(c.req.method))return c.json({error:'Cross-origin request forbidden'},403);
    await next();
    return undefined;
  });
  app.use('*', cors({origin:(origin,c)=>trustedOrigin(origin)||origin===getEffectiveRequestOrigin(c)?origin:''}));
  const isVerifiedDashboardOwner = registerDashboardAuth(app, dashboardToken, hostPinning);
  if (deps.ownerAgenda && dashboardToken.trim()) {
    registerOwnerAgendaRoutes(app, deps.ownerAgenda, isVerifiedDashboardOwner, deps.ownerAgenda.publicBooking());
    registerPublicBookingRoutes(app, deps.ownerAgenda.publicBooking());
  }
  if (deps.ownerIdentityReview && dashboardToken.trim()) {
    registerOwnerIdentityReview(app, deps.ownerIdentityReview, isVerifiedDashboardOwner);
  }
  if (deps.ownerAttributionReport && dashboardToken.trim()) {
    registerOwnerAttributionReport(app, deps.ownerAttributionReport, isVerifiedDashboardOwner);
  }
  if (deps.funnelCapture) registerFunnelCaptureRoutes(app, deps.funnelCapture);
  if (deps.leadAds) registerLeadAdsRoutes(app, deps.leadAds);
  if (deps.ownerPromptReport && dashboardToken.trim()) {
    registerOwnerPromptRoutes(app, deps.ownerPromptReport, isVerifiedDashboardOwner);
  }
  // #454: dashboard writes reserve idempotency receipts scoped to the
  // owner session (browser epoch) or the shared owner identity for
  // bearer/local callers, so one session's keys never replay into another.
  const idempotency = deps.memoryStore.getIdempotencyReceipts();
  const ownerScope = (c: Context): string => {
    const epoch = isVerifiedDashboardOwner.browserSessionEpoch(c);
    return epoch === undefined ? 'owner' : `session-${epoch}`;
  };
  if (deps.teamCoordinatorProductionHost) registerTeamCoordinatorHostRoutes(app, isVerifiedDashboardOwner, deps.teamCoordinatorProductionHost, getEffectiveRequestOrigin);
  registerCeoExecutiveSettingsRoutes(
    app,
    (c) => !dashboardToken.trim() || isVerifiedDashboardOwner(c),
    deps.ceoSettings,
    // #465 remainder: the CEO dashboard snapshot carries active radar alerts.
    () => {
      const pipeline = deps.salesPipeline ?? deps.capabilities?.salesPipeline;
      if (!pipeline) return [];
      return pipeline.listRadarBrandIds()
        .flatMap((brandId) => pipeline.listActiveRadarAlerts(brandId))
        .toSorted((a, b) => b.severityScore - a.severityScore || a.chatId.localeCompare(b.chatId));
    },
    // #304 remainder: contract edits fan out through the same catalog outbox as every other event.
    (emission) => {
      try {
        deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'crm' });
      } catch (err) {
        logEvent('warn', 'catalog_event_emit_failed', { event: emission.event, error: describeErrorDetail(err) });
      }
    }
  );
  registerTeamCoordinatorRoutes(app, isVerifiedDashboardOwner, deps.teamCoordinatorDigest);
  const sharedCoordinatorScope = dashboardToken.trim() ? deps.teamCoordinatorDigest : undefined;
  registerTeamCoordinatorContextRoutes(app, isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorContext ? { dashboardOwner: sharedCoordinatorScope.dashboardOwner, isReady: deps.teamCoordinatorContextReady } : undefined);
  registerTeamCoordinatorMetadataRoutes(app, isVerifiedDashboardOwner,
    deps.teamCoordinatorMetadata ? sharedCoordinatorScope : undefined);
  registerTeamCoordinatorMemberRoutes(app, isVerifiedDashboardOwner,
    deps.teamCoordinatorRoster ? sharedCoordinatorScope : undefined);
  registerTeamCoordinatorProjectRoutes(app, isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorProjects ? {
      ...sharedCoordinatorScope,
      ...deps.teamCoordinatorProjects
    } : undefined);
  const approvalConfig = sharedCoordinatorScope && deps.teamCoordinatorApproval ? {
    ...deps.teamCoordinatorApproval,
    database: sharedCoordinatorScope.database,
    dashboardOwner: sharedCoordinatorScope.dashboardOwner
  } : undefined;
  const approvals = registerTeamCoordinatorApprovalRoutes(app, isVerifiedDashboardOwner, approvalConfig);
  registerTeamCoordinatorApprovalPreviewRoutes(app, isVerifiedDashboardOwner,
    deps.teamCoordinatorApprovalPreview && approvals && approvalConfig && sharedCoordinatorScope ? {
      store: approvals, dashboardOwner: approvalConfig.dashboardOwner, now: approvalConfig.now,
      resolveApproval: approvalConfig.resolveApproval,
      canReadProject: (scope, db) => Object.is(sharedCoordinatorScope.canReadProject(scope, db), true)
        && Object.is(approvalConfig.canDecideProject(scope, db), true)
    } : undefined);
  registerProjectEnrollmentRequests(app, deps.teamCoordinatorProductionHost
    ? c => isVerifiedDashboardOwner.browserSessionEpoch(c) !== undefined
    : isVerifiedDashboardOwner,
    sharedCoordinatorScope&&deps.teamCoordinatorEnrollment?{...sharedCoordinatorScope,...deps.teamCoordinatorEnrollment}:undefined,
    deps.teamCoordinatorProductionHost ? getEffectiveRequestOrigin : undefined);
  registerTeamCoordinatorGrantRoutes(app,isVerifiedDashboardOwner,()=>{
    if(!sharedCoordinatorScope)return undefined;
    const configured=deps.teamCoordinatorGrants;
    if(configured)return {
      ...configured,database:sharedCoordinatorScope.database,dashboardOwner:sharedCoordinatorScope.dashboardOwner,
      canManageProject:(scope,db)=>Object.is(sharedCoordinatorScope.canReadProject(scope,db),true)&&Object.is(configured.canManageProject(scope,db),true)
    };
    const production=deps.teamCoordinatorProductionHost;
    if(production?.state!=='configured'||!production.authorization)return undefined;
    const authorization=production.authorization,policy=authorization.policy();
    return policy?{
      database:sharedCoordinatorScope.database,dashboardOwner:sharedCoordinatorScope.dashboardOwner,policy,
      canManageProject:sharedCoordinatorScope.canReadProject,currentPolicyRevision:authorization.currentPolicyRevision,
      isAvailable:projectId=>authorization.readiness(projectId).grants==='ready',
      canIssueGrant:authorization.canIssueGrant,inspectGrant:authorization.inspectGrant,
      canApproveInstructions:(_scope,ids)=>ids.length===0,
    }:undefined;
  },getEffectiveRequestOrigin);
  registerProjectLibraryRoutes(app,isVerifiedDashboardOwner,
    sharedCoordinatorScope&&deps.teamCoordinatorLibraries?{...sharedCoordinatorScope,...deps.teamCoordinatorLibraries}:undefined);
  registerTeamCoordinatorDraftProposeRoutes(app,isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorDraft ? {...deps.teamCoordinatorDraft,dashboardOwner:sharedCoordinatorScope.dashboardOwner} : undefined);
  registerTeamCoordinatorDraftAssignmentRoutes(app,isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorDraftAssignments ? {
      database: sharedCoordinatorScope.database,
      dashboardOwner: sharedCoordinatorScope.dashboardOwner,
      canReadProject: sharedCoordinatorScope.canReadProject,
      ...deps.teamCoordinatorDraftAssignments,
    } : undefined, getEffectiveRequestOrigin);
  registerTeamCoordinatorMutationRoutes(app, isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorMutation ? {
      ...deps.teamCoordinatorMutation,
      database: sharedCoordinatorScope.database,
      dashboardOwner: sharedCoordinatorScope.dashboardOwner,
    } : undefined);

  // Both scopes are explicit: persisted SQLite counts survive restarts; traces do not.
  app.get('/api/diagnostics', (c) => {
    c.header('Cache-Control', 'no-store');
    let snapshot = null as ReturnType<DiagnosticsCore['snapshot']> | null;
    try {
      snapshot = deps.diagnostics?.snapshot() ?? null;
    } catch {
      // A failed in-memory collector cannot hide durable delivery statistics.
    }
    return c.json({
      persisted: deps.memoryStore.getSendLedger().getDiagnosticsSummary(),
      inboundArchive: deps.memoryStore.getWebhookArchive().summary(Date.now()),
      inboundJobs: { failed: deps.memoryStore.getInboundJobLedger().failedCount() },
      process: {
        scope: 'current_process',
        status: snapshot ? 'available' : 'unavailable',
        snapshot
      }
    });
  });

  // #212: the same counts as /api/diagnostics, redacted into a bundle the
  // owner can attach to a support request. Behind the dashboard owner
  // session like every /api route; nothing here uploads anywhere.
  app.get('/api/diagnostics/export', (c) => {
    const generatedAt = Date.now();
    const sections: Record<string, unknown> = {
      deliveryLedger: deps.memoryStore.getSendLedger().getDiagnosticsSummary(),
      inboundArchive: deps.memoryStore.getWebhookArchive().summary(generatedAt),
      inboundJobs: { failed: deps.memoryStore.getInboundJobLedger().failedCount() },
    };
    try {
      sections.processDiagnostics = deps.diagnostics?.snapshot() ?? { status: 'unavailable' };
    } catch {
      sections.processDiagnostics = { status: 'unavailable' };
    }
    const transport = (process.env.WHATSAPP_TRANSPORT ?? 'baileys').trim().toLowerCase() === 'meta-cloud' ? 'meta-cloud' : 'baileys';
    let runtimeProfile: string | undefined;
    let capabilities: ReturnType<typeof capabilityMatrix> | undefined;
    try {
      const profile = resolveRuntimeProfile();
      runtimeProfile = profile.name;
      capabilities = capabilityMatrix(profile, transport);
    } catch {
      sections.runtimeProfile = { status: 'invalid' };
    }
    const bundle = buildDiagnosticBundle({
      appVersion: readAppVersion(),
      bunVersion: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      runtimeProfile,
      transport,
      generatedAt,
      env: process.env,
      capabilities,
      sections,
    });
    c.header('Cache-Control', 'no-store');
    c.header('Content-Disposition', `attachment; filename="${diagnosticBundleFileName(generatedAt)}"`);
    return c.json(bundle);
  });

  // Liveness & Readiness Probes (#451: truthful health — every check is a
  // real probe, every failure carries a cause and a runbook, and no payload
  // ever carries message targets such as chat ids or phone numbers).
  type HealthCause = 'config' | 'unavailable' | 'degraded';
  interface HealthFailure { check: string; cause: HealthCause; runbook: string }
  const INBOUND_BACKLOG_DEGRADED_MS = 15 * 60_000;

  const handleLiveness = (c: Context) => {
    const probe = deps.memoryStore.probeDatabase();
    const failures: HealthFailure[] = [];
    if (!probe.ok) {
      failures.push({
        check: 'database',
        cause: probe.cause,
        runbook: probe.cause === 'config'
          ? 'The database answers but records no schema version from this app. Point DATA_DIR at the app data directory or restore a backup, then restart.'
          : 'The database did not answer a probe query. Check the data directory is writable and the disk is not full, then restart the process.',
      });
    }
    const isHealthy = probe.ok;
    return c.json({
      status: isHealthy ? 'ok' : 'unhealthy',
      uptimeSeconds: Math.round(process.uptime()),
      database: isHealthy ? 'available' : 'unavailable',
      checks: {
        database: {
          status: isHealthy ? 'pass' : 'fail',
          ...(probe.ok ? {} : { cause: probe.cause, runbook: failures[0]?.runbook }),
        },
        // Schema detail is operator information; unauthenticated probes get
        // status, cause and runbook only.
        ...(probe.ok && isVerifiedDashboardOwner(c) ? { schema: { status: 'pass', stores: probe.schemaVersions } } : {}),
      },
      failures,
      timestamp: Date.now()
    }, isHealthy ? 200 : 503);
  };
  app.get('/health', handleLiveness);
  app.get('/api/health', handleLiveness);
  app.get('/healthz', handleLiveness);
  app.get('/api/healthz', handleLiveness);

  /**
   * #451: merge durable transport facts (TransportHealthStore) with the
   * client's in-memory liveness. The durable store wins where it has data —
   * it survives restarts — and the client's state stays authoritative for
   * the current connection state.
   */
  const transportHealthFacts = (now: number) => {
    const transportMode = deps.transportMode ?? 'baileys';
    const state = deps.whatsappClient && typeof deps.whatsappClient.getState === 'function'
      ? deps.whatsappClient.getState()
      : { state: 'disconnected' as const, updatedAt: now };
    const liveness = deps.whatsappClient?.getLiveness?.();
    let snapshot: TransportHealthSnapshot;
    let evidence: { sends: { sentAt: number; ackLevel: 0 }[]; transportFailures: { failedAt: number }[] } = { sends: [], transportFailures: [] };
    let recycleAttemptsInWindow = 0;
    let alertActive = false;
    try {
      const store = deps.memoryStore.getTransportHealthStore();
      snapshot = store.snapshot();
      evidence = deps.memoryStore.getSendLedger().getMuteEvidence(now);
      recycleAttemptsInWindow = store.recycleAttempts(now - RECYCLE_WINDOW_MS).length;
      alertActive = snapshot.alertActiveSince !== null;
    } catch (err) {
      logEvent('warn', 'readiness_transport_facts_failed', { error: describeErrorDetail(err) });
      snapshot = { state: 'disconnected', stateChangedAt: 0, lastInboundAt: null, lastReceiptAt: null, alertActiveSince: null, alertEpisodeStartedAt: null };
    }
    const stateChangedAt = snapshot.state === state.state && snapshot.stateChangedAt > 0
      ? snapshot.stateChangedAt
      : (liveness?.state === state.state ? liveness.stateChangedAt : state.updatedAt);
    const connectedSince = transportMode === 'meta-cloud'
      ? (snapshot.stateChangedAt > 0 ? snapshot.stateChangedAt : null)
      : state.state === 'connected'
        ? (snapshot.state === 'connected' && snapshot.stateChangedAt > 0 ? snapshot.stateChangedAt : (liveness?.connectedAt ?? state.updatedAt))
        : null;
    const evaluation: MuteEvaluation = evaluateMuteSignal({
      now,
      mode: transportMode,
      state: transportMode === 'meta-cloud' ? 'meta-cloud' : state.state,
      connectedSince,
      lastInboundAt: maxTimestamp(snapshot.lastInboundAt, liveness?.lastInboundAt),
      lastReceiptAt: maxTimestamp(snapshot.lastReceiptAt, liveness?.lastReceiptAt),
      sends: evidence.sends,
      transportFailures: evidence.transportFailures,
    });
    const stuck = evaluateStuckConnecting({ now, state: state.state, stateChangedAt });
    // #494: egress proxy facts ride the same merge — the client's agent
    // outcomes are the live evidence, credential-free by construction.
    const egressProxy = deps.whatsappClient?.getEgressProxyStatus?.()
      ?? { configured: false, state: 'none' as const };
    return { transportMode, state, evaluation, stuck, recycleAttemptsInWindow, alertActive, egressProxy };
  };

  const handleReadiness = (c: Context) => {
    const now = Date.now();
    const probe = deps.memoryStore.probeDatabase();
    let dbOk = probe.ok;
    let chatsCount = 0;
    let ledger: { oldestUncertainAgeMs: number; oldestPendingInboundAgeMs: number; pendingInboundCount: number } | null = null;
    if (dbOk) {
      try {
        chatsCount = deps.memoryStore.listChats().length;
        const pending = deps.memoryStore.getInboundJobLedger().getPendingSummary(now);
        ledger = {
          oldestUncertainAgeMs: deps.memoryStore.getSendLedger().getDiagnosticsSummary(now).oldestUncertainAgeMs,
          oldestPendingInboundAgeMs: pending.oldestPendingAgeMs,
          pendingInboundCount: pending.pendingCount,
        };
      } catch (err) {
        // The probe answered but real queries fail: readiness must not
        // claim ready on a datastore it cannot actually use.
        logEvent('warn', 'readiness_database_check_failed', { error: describeErrorDetail(err) });
        dbOk = false;
      }
    }

    const { transportMode, state, evaluation, stuck, recycleAttemptsInWindow, alertActive, egressProxy } = transportHealthFacts(now);
    // WA-010: readiness must reflect the serving channel, not the datastore
    // alone. Baileys serves only when connected; meta-cloud is a stateless
    // webhook channel, so mode configuration is the readiness signal and
    // outbound credential validity is enforced per send. #413: a RED Meta
    // quality rating means Meta restricts sending, so the channel is not
    // ready; stale or unavailable health stays ready but is named below.
    // #451: a mute channel (connected but not moving messages) is not ready
    // in either mode — the watchdog recycles Baileys sockets and alerts on
    // Meta silence, and readiness must say so while it lasts.
    if (transportMode === 'meta-cloud' && deps.metaPhoneHealth
      && (!metaHealthCache || Date.now() - metaHealthCache.atMs >= META_HEALTH_TTL_MS)) {
      void refreshMetaHealth();
    }
    const metaQualityRed = transportMode === 'meta-cloud' && lastGoodMetaHealth?.qualityRating === 'RED';
    const channelReady = transportMode === 'meta-cloud'
      ? !metaQualityRed && !evaluation.mute
      : state.state === 'connected' && !evaluation.mute;
    const backlogStuck = ledger !== null && ledger.oldestPendingInboundAgeMs > INBOUND_BACKLOG_DEGRADED_MS;
    const isReady = dbOk && channelReady && !backlogStuck;

    const failures: HealthFailure[] = [];
    if (!dbOk) {
      failures.push({
        check: 'database',
        cause: probe.ok ? 'unavailable' : probe.cause,
        runbook: !probe.ok && probe.cause === 'config'
          ? 'The database answers but records no schema version from this app. Point DATA_DIR at the app data directory or restore a backup, then restart.'
          : 'The database did not answer a probe query. Check the data directory is writable and the disk is not full, then restart the process.',
      });
    }
    if (transportMode === 'baileys' && state.state !== 'connected') {
      failures.push({
        check: 'transport',
        cause: state.state === 'failed' ? 'config' : 'unavailable',
        runbook: state.state === 'failed'
          ? 'The WhatsApp session ended terminally (logged out or forbidden). Re-pair the device from the dashboard; the watchdog never auto-restarts terminal states.'
          : 'The WhatsApp socket is not connected. Check network reachability and the session state on the dashboard; reconnects run automatically within their bounded budget.',
      });
    }
    // #494: a configured proxy that is invalid or unreachable is its own
    // readiness failure with its own runbook — "socket not connected"
    // alone would send the owner debugging the session instead of the
    // proxy. The socket fails closed, so channelReady already excludes
    // this state; the failure entry names why.
    if (transportMode === 'baileys' && egressProxy.configured && egressProxy.state !== 'reachable' && egressProxy.state !== 'unknown') {
      failures.push({
        check: 'transport.proxy',
        cause: egressProxy.state === 'invalid' ? 'config' : 'unavailable',
        runbook: egressProxy.state === 'invalid'
          ? 'The egress proxy configuration is invalid and the socket refuses to connect directly. Fix WA_EGRESS_PROXY_URL (http, https, socks5 or socks5h) or unset it, then restart.'
          : 'The configured egress proxy cannot tunnel to WhatsApp and the socket fails closed instead of connecting directly. Check the proxy process, its credentials and its own egress, or unset WA_EGRESS_PROXY_URL to restore direct egress.',
      });
    }
    if (stuck.stuck) {
      failures.push({
        check: 'transport.stuck-connecting',
        cause: 'degraded',
        runbook: 'The socket has been connecting past the stuck deadline. The watchdog recycles it (bounded); if this persists, check network reachability and restart the process.',
      });
    }
    if (evaluation.mute) {
      failures.push({
        check: 'transport.mute',
        cause: 'degraded',
        runbook: transportMode === 'meta-cloud'
          ? 'Meta webhooks have been silent while sends fail at the transport layer. Verify the webhook subscription and callback URL in the Meta app, and check the phone number health below.'
          : 'The socket reports connected but no inbound message or receipt has confirmed flow within the mute window while sends go unacknowledged. The watchdog recycles the socket (bounded); if the alert is active, check the phone connection and restart the process.',
      });
    }
    if (metaQualityRed) {
      failures.push({
        check: 'transport.meta-quality',
        cause: 'degraded',
        runbook: 'Meta rates this phone number RED and restricts sending. Review quality signals and messaging limits in WhatsApp Manager.',
      });
    }
    if (backlogStuck) {
      failures.push({
        check: 'inbound.backlog',
        cause: 'degraded',
        runbook: 'Inbound jobs have been pending past the backlog threshold, so message processing is stalled. Check the process logs for inbound recovery errors and restart if the stall persists.',
      });
    }

    const payload = {
      status: isReady ? 'ready' : 'unready',
      checks: {
        database: dbOk ? 'healthy' : 'unhealthy',
        chatsCount,
        transport: {
          mode: transportMode,
          state: state.state,
          ready: channelReady,
          mute: {
            mute: evaluation.mute,
            capability: evaluation.capability,
            episodeAgeMs: evaluation.episodeAgeMs,
            unackedCount: evaluation.unackedCount,
            transportFailureCount: evaluation.transportFailureCount,
            lastConfirmationAt: evaluation.lastConfirmationAt,
            recycleAttemptsInWindow,
            alertActive,
          },
          stuckConnecting: stuck.stuck,
          // #494: proxy state is public readiness signal; the endpoint
          // (host:port) is operator information gated like schema detail.
          proxy: {
            configured: egressProxy.configured,
            state: egressProxy.state,
            ...(egressProxy.scheme ? { scheme: egressProxy.scheme } : {}),
            ...(egressProxy.endpoint && isVerifiedDashboardOwner(c) ? { endpoint: egressProxy.endpoint } : {}),
            ...(egressProxy.lastCheckedAt ? { lastCheckedAt: egressProxy.lastCheckedAt } : {}),
          },
        },
        ledger: ledger ?? { oldestUncertainAgeMs: 0, oldestPendingInboundAgeMs: 0, pendingInboundCount: 0 },
        ...(transportMode === 'meta-cloud' ? {
          metaPhoneHealth: {
            state: metaHealthCache ? (metaHealthCache.ok ? (Date.now() - metaHealthCache.atMs < META_HEALTH_TTL_MS ? 'fresh' : 'stale') : 'unavailable') : 'pending',
            ...(lastGoodMetaHealth ? { qualityRating: lastGoodMetaHealth.qualityRating } : {}),
            ...(lastMetaHealthTransition ? { lastTransition: lastMetaHealthTransition } : {})
          }
        } : {})
      },
      failures,
      timestamp: now
    };

    return c.json(payload, isReady ? 200 : 503);
  };
  app.get('/readyz', handleReadiness);
  app.get('/api/readyz', handleReadiness);

  // #413: Meta phone health is an operator signal with explicit freshness.
  // A background poller keeps it current without depending on status polls;
  // every refresh is diffed against the last good observation so quality or
  // tier degradation surfaces as a transition (log + hook + status payload)
  // instead of silently flipping. Stale, pending and unavailable are named
  // states — never presented as healthy. Status never blocks on Graph:
  // serve the cache while a refresh runs and cap the first-ever wait.
  const META_HEALTH_TTL_MS = 60_000;
  let metaHealthCache: { atMs: number; payload: Record<string, unknown>; ok: boolean } | undefined;
  let metaHealthInFlight: Promise<Record<string, unknown>> | undefined;
  let lastGoodMetaHealth: MetaPhoneHealth | undefined;
  let lastMetaHealthTransition: { atMs: number; kinds: string[]; severity: string; summary: string } | undefined;
  const recordMetaHealthTransitions = (next: MetaPhoneHealth | 'unavailable'): void => {
    const transitions = diffPhoneHealth(lastGoodMetaHealth, next);
    if (next !== 'unavailable') lastGoodMetaHealth = next;
    if (!transitions.length) return;
    const atMs = Date.now();
    const severity = transitions.some((t) => t.severity === 'critical') ? 'critical'
      : transitions.some((t) => t.severity === 'warn') ? 'warn' : 'info';
    lastMetaHealthTransition = {
      atMs,
      kinds: transitions.map((t) => t.kind),
      severity,
      summary: transitions.map((t) => t.summary).join(' ')
    };
    logEvent(severity === 'info' ? 'info' : 'warn', 'meta_phone_health_transition', {
      kinds: lastMetaHealthTransition.kinds.join(','),
      severity,
      quality: next === 'unavailable' ? 'unavailable' : next.qualityRating
    });
    try {
      deps.onMetaPhoneHealthTransition?.({ transitions, health: next, atMs });
    } catch {
      // A broken operator hook must not break health reporting.
    }
  };
  const refreshMetaHealth = (): Promise<Record<string, unknown>> => {
    metaHealthInFlight ??= (async (): Promise<Record<string, unknown>> => {
      const atMs = Date.now();
      let payload: Record<string, unknown>;
      let ok = false;
      try {
        const health = await deps.metaPhoneHealth?.();
        if (!health) throw new Error('Meta phone health probe is not configured');
        recordMetaHealthTransitions(health);
        ok = true;
        payload = {
          ...health,
          state: 'fresh',
          stale: false,
          fetchedAtMs: atMs,
          ...(lastMetaHealthTransition ? { lastTransition: lastMetaHealthTransition } : {})
        };
      } catch (err) {
        recordMetaHealthTransitions('unavailable');
        const explanation = err instanceof MetaCloudTransportError ? err.metaError : undefined;
        payload = explanation
          ? {
            unavailable: true,
            state: 'unavailable',
            stale: false,
            fetchedAtMs: atMs,
            classification: explanation.classification,
            summary: explanation.summary,
            nextAction: explanation.nextAction,
            ...(explanation.code !== undefined ? { code: explanation.code } : {}),
            ...(explanation.subcode !== undefined ? { subcode: explanation.subcode } : {}),
            ...(explanation.fbtraceId ? { fbtraceId: explanation.fbtraceId } : {}),
            ...(explanation.details ? { details: explanation.details } : {}),
            ...(lastGoodMetaHealth ? {
              lastKnown: {
                qualityRating: lastGoodMetaHealth.qualityRating,
                messagingLimit: lastGoodMetaHealth.messagingLimit
              }
            } : {}),
            ...(lastMetaHealthTransition ? { lastTransition: lastMetaHealthTransition } : {})
          }
          : {
            unavailable: true, state: 'unavailable', stale: false, fetchedAtMs: atMs,
            classification: 'meta_side', nextAction: 'contact_meta_support',
            summary: 'Meta phone health lookup failed.'
          };
      }
      metaHealthCache = { atMs, payload, ok };
      return payload;
    })().finally(() => { metaHealthInFlight = undefined; });
    return metaHealthInFlight;
  };
  const metaHealthPayload = async (): Promise<unknown> => {
    if (deps.transportMode !== 'meta-cloud' || !deps.metaPhoneHealth) return undefined;
    if (metaHealthCache && Date.now() - metaHealthCache.atMs < META_HEALTH_TTL_MS) return metaHealthCache.payload;
    const refresh = refreshMetaHealth();
    if (metaHealthCache) {
      // Serving past the TTL while a refresh runs: say so, and say how old it is.
      return {
        ...metaHealthCache.payload,
        stale: true,
        ...(metaHealthCache.ok ? { state: 'stale' } : {})
      };
    }
    return Promise.race([
      refresh,
      new Promise((resolve) => setTimeout(() => resolve({
        unavailable: true, state: 'pending', stale: true,
        classification: 'meta_side', nextAction: 'wait_and_retry',
        summary: 'Meta phone health lookup is still in progress.'
      }), 2_500))
    ]);
  };
  if (deps.transportMode === 'meta-cloud' && deps.metaPhoneHealth) {
    // No fetch at construction: the first observation comes from the first
    // status/readiness poll or the first interval tick, so embedding the API
    // (tests, tooling) never touches the network by itself.
    const pollMs = deps.metaPhoneHealthPollMs ?? 5 * 60_000;
    const poller = setInterval(() => { void refreshMetaHealth(); }, pollMs);
    (poller as { unref?: () => void }).unref?.();
  }

  // Status & Connection
  // #257: number-health read model + operator pause/resume. The live gate
  // on the send service is authoritative; the fallback gate reads the same
  // durable store so status stays truthful in profiles without one wired.
  const outboundGateFor = (): OutboundGate => delivery?.outboundGateRef() ?? new OutboundGate({
    store: deps.memoryStore.getOutboundBudgetStore(),
    policy: () => outboundPolicyFromPersona(deps.moderatorAgent.getPersona()),
    hasPriorInbound: (chatId) => deps.memoryStore.getMessages(chatId, 100).some((message) => !message.isFromMe),
  });

  app.get('/api/outbound/health', (c) => {
    return c.json({ outbound: outboundGateFor().health(BAILEYS_ACCOUNT_KEY) });
  });

  app.post('/api/outbound/pause', (c) => {
    const gate = outboundGateFor();
    gate.pause(BAILEYS_ACCOUNT_KEY, 'manual', 'owner');
    return c.json({ outbound: gate.health(BAILEYS_ACCOUNT_KEY) });
  });

  app.post('/api/outbound/resume', (c) => {
    const gate = outboundGateFor();
    gate.resume(BAILEYS_ACCOUNT_KEY, 'owner');
    void getDelivery().dispatchDue().catch((error) => logEvent('warn', 'outbound_resume_dispatch_failed', { error: describeErrorDetail(error) }));
    return c.json({ outbound: gate.health(BAILEYS_ACCOUNT_KEY) });
  });

  app.get('/api/status', async (c) => {
    const metaPhoneHealth = isVerifiedDashboardOwner(c) ? await metaHealthPayload() : undefined;
    // #451: the dashboard status carries the same mute facts readiness
    // reports, so "connected but silent" is visible where the owner looks.
    const { evaluation, stuck, recycleAttemptsInWindow, alertActive, egressProxy } = transportHealthFacts(Date.now());
    const transportHealth = {
      mute: evaluation.mute,
      capability: evaluation.capability,
      episodeAgeMs: evaluation.episodeAgeMs,
      unackedCount: evaluation.unackedCount,
      transportFailureCount: evaluation.transportFailureCount,
      lastConfirmationAt: evaluation.lastConfirmationAt,
      stuckConnecting: stuck.stuck,
      recycleAttemptsInWindow,
      alertActive,
      // #494: the dashboard shows proxied egress where the owner looks;
      // the endpoint is credential-free (scheme://host:port).
      egressProxy,
    };
    // #453: webhook alert counts ride the status the owner already polls,
    // so a tripped breaker is visible before any SSE event arrives.
    const webhookAlerts = deps.memoryStore.getCrmStore().webhookAlertSummary();
    // #297: the status surface carries the draft-outcome tally so calibration
    // progress is visible where the owner already looks.
    const draftOutcomes = deps.memoryStore.getDraftOutcomeSummary();
    if (!deps.whatsappClient) {
      return c.json({
        state: 'disabled',
        transportMode: deps.transportMode ?? 'baileys',
        metaCloudConfigured: deps.transportMode === 'meta-cloud',
        reason: 'Baileys transport is not enabled in this runtime profile',
        transportHealth,
        webhookAlerts,
        draftOutcomes,
        outbound: outboundGateFor().health(BAILEYS_ACCOUNT_KEY),
        ...(deps.llmProvider ? { llmProvider: deps.llmProvider } : {}),
        ...(metaPhoneHealth !== undefined ? { metaPhoneHealth } : {})
      });
    }
    const state = deps.whatsappClient.getState();
    const pendingDrafts = deps.memoryStore.getPendingDrafts();
    return c.json({
      ...state,
      transportMode: deps.transportMode ?? 'baileys',
      metaCloudConfigured: deps.transportMode === 'meta-cloud',
      pendingDraftsCount: pendingDrafts.length,
      draftOutcomes,
      inboundArchive: deps.memoryStore.getWebhookArchive().summary(Date.now()),
      inboundJobs: { failed: deps.memoryStore.getInboundJobLedger().failedCount() },
      transportHealth,
      webhookAlerts,
      // #257: number health (budget remaining, warm-up day, pause state)
      // rides the dashboard status the owner already watches.
      outbound: outboundGateFor().health(BAILEYS_ACCOUNT_KEY),
      // #493: verification cache health where the owner already looks.
      verification: verification.stats(),
      ...(deps.llmProvider ? { llmProvider: deps.llmProvider } : {}),
      ...(metaPhoneHealth !== undefined ? { metaPhoneHealth } : {})
    });
  });

  // A transport's wire support does not grant permission to send from the dashboard.
  app.get('/api/runtime/capabilities', (c) => {
    const capability = 'owner:interactive-send';
    const enabled = isVerifiedDashboardOwner(c) && interactiveDelivery() !== undefined;
    // #497: poll sending is owner-gated the same way, on the Baileys transport.
    const pollCapability = 'owner:poll-send';
    const pollEnabled = isVerifiedDashboardOwner(c) && pollDelivery() !== undefined;
    const locationContactCapability = 'owner:location-contact-send';
    const locationContactEnabled = isVerifiedDashboardOwner(c) && delivery?.locationContactAvailable === true;
    const liveLocationCapability = 'owner:live-location-send';
    const liveLocationEnabled = isVerifiedDashboardOwner(c) && deps.liveShares?.available === true;
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      profile: deps.runtimeProfile ?? 'FULL',
      capabilities: [
        ...(deps.capabilityMatrix ?? []).filter((row) => row.capability !== capability && row.capability !== pollCapability && row.capability !== locationContactCapability && row.capability !== liveLocationCapability),
        { capability, enabled, reason: enabled ? 'configured owner delivery' : 'requires verified owner and configured Meta delivery' },
        { capability: pollCapability, enabled: pollEnabled, reason: pollEnabled ? 'configured owner delivery' : 'requires verified owner and the Baileys transport (Meta Cloud has no poll message type)' },
        { capability: locationContactCapability, enabled: locationContactEnabled, reason: locationContactEnabled ? 'configured owner delivery' : 'requires verified owner and a configured location/contact transport' },
        { capability: liveLocationCapability, enabled: liveLocationEnabled, reason: liveLocationEnabled ? 'configured owner delivery' : 'requires verified owner and a Baileys live-location transport' }
      ]
    });
  });

  app.get('/api/db/health', async (c) => {
    const { testDatabaseConnection } = await import('./supabase');
    const health = await testDatabaseConnection();
    // #452: local SQLite breakdown alongside the Supabase probe, so growth is
    // visible where it actually happens. A local failure never masks the probe.
    let local: Record<string, unknown>;
    try {
      const sizes = deps.memoryStore.getTableSizeBreakdown();
      const last = retention.lastReport();
      local = {
        dbSizeBytes: sizes.dbSizeBytes,
        freelistBytes: sizes.freelistBytes,
        pageCount: sizes.pageCount,
        tables: sizes.tables,
        retention: {
          enabled: retention.policy().enabled,
          lastSweep: last ? summarizeSweep(last) : null,
        },
      };
    } catch (err) {
      local = { error: describeErrorDetail(err) };
    }
    return c.json({ ...health, local });
  });

  // #452: retention operator surface — resolved policy, last sweep, manual run.
  app.get('/api/db/retention', (c) => {
    return c.json({
      policy: serializeRetentionPolicy(retention.policy()),
      lastSweep: retention.lastReport(),
    });
  });

  app.post('/api/db/retention/run', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const dryRun = isRecord(body) && body.dryRun === true;
    const vacuum = isRecord(body) && body.vacuum === true;
    const report = retention.runNow({ dryRun, vacuum });
    // A failed sweep answers 500 with the full partial report: failure surfaces.
    return c.json(report, report.ok ? 200 : 500);
  });

  // #454: operator view of the idempotency receipt ledger — how many keys
  // are in flight vs replayable, and the windows that bound them. Counts
  // only: keys and stored bodies never leave through this surface.
  app.get('/api/db/idempotency', (c) => {
    return c.json({
      receipts: idempotency.counts(),
      ttlMs: IDEMPOTENCY_TTL_MS,
      reservationMs: IDEMPOTENCY_RESERVATION_MS,
    });
  });

  // #579: media descriptor/cache operator surface — counts and bytes only,
  // never retrieval material or file paths.
  app.get('/api/db/media', (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    return c.json(deps.mediaRetrieval.stats());
  });

  app.post('/api/db/media/sweep', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    return c.json(await deps.mediaRetrieval.sweepCache());
  });

  app.post('/api/connect', async (c) => {
    if (deps.transportMode === 'meta-cloud') {
      return c.json({ error: 'Baileys pairing is disabled in Meta Cloud transport mode' }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    const phone = body.pairingPhoneNumber ? String(body.pairingPhoneNumber) : undefined;
    const refresh = Boolean(body.refresh);
    if (!deps.whatsappClient) {
      return c.json({ error: 'Baileys pairing is not enabled in this runtime profile' }, 503);
    }
    void deps.whatsappClient.start(phone, { refresh });
    return c.json({ status: 'initiated', phone, refresh });
  });

  app.post('/api/disconnect', async (c) => {
    if (deps.transportMode === 'meta-cloud') {
      return c.json({ error: 'Baileys disconnect is disabled in Meta Cloud transport mode' }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    if (!deps.whatsappClient) {
      return c.json({ error: 'Baileys disconnect is not enabled in this runtime profile' }, 503);
    }
    const clearSession = body.clearSession !== false;
    await deps.whatsappClient.disconnect(clearSession);
    return c.json({ status: 'disconnected' });
  });

  // Chats
  app.get('/api/chats', (c) => {
    // #419: lifecycle filters so the cockpit can ask for what needs attention.
    // #585: discovery parity with whatsapp_list_chats — query, sortBy, keyset
    // cursor, group/unread/tag/stage filters. Without limit/cursor the legacy
    // all-chats response is preserved for the dashboard.
    const filter: ChatListFilter = {};
    const statusParam = c.req.query('status');
    if (statusParam !== undefined) {
      const status = parseConversationStatus(statusParam);
      if (!status) return c.json({ error: `status must be one of ${CONVERSATION_STATUSES.join(', ')}` }, 400);
      filter.status = status;
    }
    const assigneeParam = c.req.query('assignee');
    if (assigneeParam !== undefined) {
      if (!isValidAssignee(assigneeParam)) return c.json({ error: 'assignee must be owner or a roster member id' }, 400);
      filter.assignee = assigneeParam;
    }
    if (c.req.query('unassigned') === '1') filter.unassigned = true;
    if (c.req.query('needsAttention') === '1') filter.needsAttention = true;
    const queryParam = c.req.query('query');
    if (queryParam !== undefined) {
      if (queryParam.length > 200) return c.json({ error: 'query must be at most 200 characters' }, 400);
      filter.query = queryParam;
    }
    const sortParam = c.req.query('sortBy');
    if (sortParam !== undefined) {
      const sortBy = parseChatListSort(sortParam);
      if (!sortBy) return c.json({ error: `sortBy must be one of ${CHAT_LIST_SORTS.join(', ')}` }, 400);
      filter.sortBy = sortBy;
    }
    const stageParam = c.req.query('stage');
    if (stageParam !== undefined) {
      const stage = CONTACT_STAGES.find((candidate) => candidate === stageParam);
      if (!stage) return c.json({ error: `stage must be one of ${CONTACT_STAGES.join(', ')}` }, 400);
      filter.stage = stage;
    }
    const tagParam = c.req.query('tag');
    if (tagParam !== undefined) {
      if (tagParam.trim().length === 0 || tagParam.length > 100) return c.json({ error: 'tag must be 1-100 characters' }, 400);
      filter.tag = tagParam;
    }
    const groupParam = c.req.query('isGroup');
    if (groupParam !== undefined) {
      if (groupParam !== '1' && groupParam !== '0') return c.json({ error: 'isGroup must be 1 or 0' }, 400);
      filter.isGroup = groupParam === '1';
    }
    if (c.req.query('unreadOnly') === '1') filter.unreadOnly = true;
    if (c.req.query('includeLastMessage') === '0') filter.includeLastMessage = false;
    const cursorParam = c.req.query('cursor');
    if (cursorParam !== undefined) filter.cursor = cursorParam;
    const limitParam = c.req.query('limit');
    if (limitParam !== undefined) {
      const limit = Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return c.json({ error: 'limit must be an integer between 1 and 100' }, 400);
      }
      filter.limit = limit;
    }
    const scoreStore = deps.memoryStore.getPredictiveScoreStore();
    const withScores = <T extends { id: string }>(chat: T): T => {
      const score = scoreStore.get('default', chat.id);
      if (!score) return chat;
      return Object.assign({}, chat, {
        predictiveClassification: score.classification,
        buyProbability: score.buyProbability,
        churnRisk: score.churnRisk
      });
    };
    if (filter.limit === undefined && filter.cursor === undefined && (filter.sortBy === undefined || filter.sortBy === 'last_active')) {
      return c.json({ chats: deps.memoryStore.listChats(filter).map(withScores), hasMore: false, sortBy: filter.sortBy ?? 'last_active' });
    }
    try {
      const page = deps.memoryStore.listChatsPage(filter);
      return c.json({
        chats: page.chats.map(withScores),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        hasMore: page.hasMore,
        sortBy: page.sortBy,
      });
    } catch (error) {
      if (error instanceof ChatListCursorError) return c.json({ error: error.message, code: error.code }, 400);
      throw error;
    }
  });

  // #500: the inbound call log. Read-only; calls arrive from the transport,
  // never from the API. Filters mirror the store's list contract.
  app.get('/api/calls', (c) => {
    const statusParam = c.req.query('status');
    const status = statusParam === undefined ? undefined : CALL_STATUSES.find((candidate) => candidate === statusParam);
    if (statusParam !== undefined && !status) {
      return c.json({ error: `status must be one of ${CALL_STATUSES.join(', ')}` }, 400);
    }
    const chatIdParam = c.req.query('chatId');
    if (chatIdParam !== undefined && (chatIdParam.length === 0 || chatIdParam.length > 128)) {
      return c.json({ error: 'chatId must be 1-128 characters' }, 400);
    }
    const limitParam = c.req.query('limit');
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'limit must be an integer between 1 and 200' }, 400);
    }
    const offsetParam = c.req.query('offset');
    const offset = offsetParam === undefined ? 0 : Number(offsetParam);
    if (!Number.isInteger(offset) || offset < 0) {
      return c.json({ error: 'offset must be a non-negative integer' }, 400);
    }
    const { calls, total } = deps.memoryStore.getCallLogStore().list({
      ...(chatIdParam ? { chatId: chatIdParam } : {}),
      ...(status ? { status } : {}),
      limit,
      offset,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ calls, total, limit, offset });
  });

  app.get('/api/calls/:callId', (c) => {
    const callId = c.req.param('callId');
    const call = callId.length <= 128 ? deps.memoryStore.getCallLogStore().get(callId) : undefined;
    if (!call) return c.json({ error: 'Call not found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ call });
  });

  // #501 slice 1: group metadata + invite lifecycle (helpers at module scope).

  app.get('/api/groups', (c) => {
    const limitParam = c.req.query('limit');
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'limit must be an integer between 1 and 200' }, 400);
    }
    const offsetParam = c.req.query('offset');
    const offset = offsetParam === undefined ? 0 : Number(offsetParam);
    if (!Number.isInteger(offset) || offset < 0) {
      return c.json({ error: 'offset must be a non-negative integer' }, 400);
    }
    const { groups, total } = deps.memoryStore.getGroupStore().list({ limit, offset });
    c.header('Cache-Control', 'no-store');
    return c.json({ groups: groups.map(publicGroup), total, limit, offset });
  });

  app.get('/api/groups/:groupId/metadata', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const { record, refreshed, changedFields } = await groupAdmin.getMetadata(
        c.req.param('groupId'),
        { refresh: c.req.query('refresh') === '1' },
      );
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(record), refreshed, changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.get('/api/groups/:groupId/invite', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const invite = await groupAdmin.getInvite(c.req.param('groupId'), 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json(invite);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/invite/revoke', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const invite = await groupAdmin.revokeInvite(c.req.param('groupId'), 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json(invite);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/invite/send', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.chatId !== 'string') {
      return c.json({ error: 'chatId is required' }, 400);
    }
    const message = typeof body.message === 'string' ? body.message : undefined;
    const locale = body.locale === 'ar' || body.locale === 'en' ? body.locale : undefined;
    if (body.locale !== undefined && locale === undefined) {
      return c.json({ error: 'locale must be ar or en' }, 400);
    }
    try {
      let chatId = body.chatId;
      if (deps.whatsappClient?.canonicalizeJid) {
        chatId = await deps.whatsappClient.canonicalizeJid(chatId);
      }
      const result = await groupAdmin.sendInvite(c.req.param('groupId'), chatId, {
        source: 'ui',
        ...(message !== undefined ? { message } : {}),
        ...(locale !== undefined ? { locale } : {}),
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  // #501 slice 2: creation, participants, settings, leave, audit. Destructive
  // calls answer 202 with a single-use confirmation token; repeating the
  // identical call with the token executes.

  app.post('/api/groups', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.subject !== 'string' || !Array.isArray(body.participants)) {
      return c.json({ error: 'subject and participants are required' }, 400);
    }
    try {
      const participants: string[] = [];
      for (const entry of body.participants) {
        if (typeof entry !== 'string') return c.json({ error: 'participants must be JID strings' }, 400);
        participants.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
          ? await deps.whatsappClient.canonicalizeJid(entry)
          : entry);
      }
      const result = await groupAdmin.createGroup({ subject: body.subject, participants }, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.group), added: result.added, refused: result.refused });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/participants', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'action and participants are required' }, 400);
    const action = body.action;
    if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
      return c.json({ error: 'action must be add, remove, promote, or demote' }, 400);
    }
    if (!Array.isArray(body.participants)) {
      return c.json({ error: 'participants must be an array of JIDs' }, 400);
    }
    try {
      const participants: string[] = [];
      for (const entry of body.participants) {
        if (typeof entry !== 'string') return c.json({ error: 'participants must be JID strings' }, 400);
        participants.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
          ? await deps.whatsappClient.canonicalizeJid(entry)
          : entry);
      }
      const result = await groupAdmin.updateParticipants(c.req.param('groupId'), action, participants, {
        source: 'ui',
        ...(typeof body.confirmationToken === 'string' ? { confirmationToken: body.confirmationToken } : {}),
      });
      c.header('Cache-Control', 'no-store');
      if ('confirmationRequired' in result) return c.json(result, 202);
      return c.json({ results: result.results, group: publicGroup(result.record), refreshed: result.refreshed });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/subject', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.subject !== 'string') return c.json({ error: 'subject is required' }, 400);
    try {
      const result = await groupAdmin.updateSubject(c.req.param('groupId'), body.subject, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/description', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || (body.description !== null && typeof body.description !== 'string')) {
      return c.json({ error: 'description must be a string or null' }, 400);
    }
    try {
      const result = await groupAdmin.updateDescription(c.req.param('groupId'), body.description, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/picture', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 1_048_576);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body || typeof body.imageBase64 !== 'string') return c.json({ error: 'imageBase64 is required' }, 400);
    try {
      const result = await groupAdmin.updatePicture(c.req.param('groupId'), body.imageBase64, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/settings', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'settings patch is required' }, 400);
    const patch: {
      announce?: boolean; restrict?: boolean; memberAddMode?: boolean;
      joinApprovalMode?: boolean; ephemeralDuration?: number;
    } = {};
    for (const field of ['announce', 'restrict', 'memberAddMode', 'joinApprovalMode'] as const) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'boolean') return c.json({ error: `${field} must be a boolean` }, 400);
        patch[field] = body[field];
      }
    }
    if (body.ephemeralDuration !== undefined) {
      if (typeof body.ephemeralDuration !== 'number') return c.json({ error: 'ephemeralDuration must be a number' }, 400);
      patch.ephemeralDuration = body.ephemeralDuration;
    }
    try {
      const result = await groupAdmin.updateSettings(c.req.param('groupId'), patch, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json({ group: publicGroup(result.record), refreshed: result.refreshed, changedFields: result.changedFields });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/leave', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 4096);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    try {
      const result = await groupAdmin.leaveGroup(c.req.param('groupId'), {
        source: 'ui',
        ...(typeof body?.confirmationToken === 'string' ? { confirmationToken: body.confirmationToken } : {}),
      });
      c.header('Cache-Control', 'no-store');
      if ('confirmationRequired' in result) return c.json(result, 202);
      return c.json({ left: true, group: publicGroup(result.record) });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.get('/api/groups/:groupId/audit', (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const limitParam = c.req.query('limit');
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'limit must be an integer between 1 and 200' }, 400);
    }
    try {
      const audit = groupAdmin.listAudit(c.req.param('groupId'), limit);
      c.header('Cache-Control', 'no-store');
      return c.json({ audit });
    } catch (error) {
      return groupError(c, error);
    }
  });

  // #501 slice 3: the join-request approval queue. Reads and decisions are
  // admin-only in the service; refresh=1 polls WhatsApp authoritatively.

  app.get('/api/groups/:groupId/join-requests', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const result = await groupAdmin.listJoinRequests(c.req.param('groupId'), {
        refresh: c.req.query('refresh') === '1',
        includeResolved: c.req.query('includeResolved') === '1',
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.post('/api/groups/:groupId/join-requests/decide', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 16_384);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'action and participants are required' }, 400);
    const action = body.action;
    if (action !== 'approve' && action !== 'reject') {
      return c.json({ error: 'action must be approve or reject' }, 400);
    }
    if (!Array.isArray(body.participants)) {
      return c.json({ error: 'participants must be an array of JIDs' }, 400);
    }
    try {
      const participants: string[] = [];
      for (const entry of body.participants) {
        if (typeof entry !== 'string') return c.json({ error: 'participants must be JID strings' }, 400);
        participants.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
          ? await deps.whatsappClient.canonicalizeJid(entry)
          : entry);
      }
      const result = await groupAdmin.decideJoinRequests(c.req.param('groupId'), action, participants, {
        source: 'ui',
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  // #501 slice 4: the owner-configured join-request auto-policy. Reads and
  // writes are admin-only in the service; validation is fail-closed there
  // too (invalid_policy → 400). List entries may be bare phone numbers.
  app.get('/api/groups/:groupId/join-policy', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    try {
      const policy = await groupAdmin.getJoinPolicy(c.req.param('groupId'));
      c.header('Cache-Control', 'no-store');
      return c.json({ policy });
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.put('/api/groups/:groupId/join-policy', async (c) => {
    const groupAdmin = deps.groupAdmin;
    if (!groupAdmin) return groupAdminUnavailable(c);
    const { tooLarge, body } = await readFunnelJson(c, 65_536);
    if (tooLarge) return c.json({ error: 'Request body too large' }, 413);
    if (!body) return c.json({ error: 'policy fields are required', code: 'invalid_policy' }, 400);
    try {
      const canonicalList = async (value: unknown): Promise<string[] | undefined> => {
        if (value === undefined) return undefined;
        if (!Array.isArray(value)) return undefined;
        const list: string[] = [];
        for (const entry of value) {
          if (typeof entry !== 'string') return undefined;
          list.push(deps.whatsappClient?.canonicalizeJid && !entry.endsWith('@lid')
            ? await deps.whatsappClient.canonicalizeJid(entry)
            : entry);
        }
        return list;
      };
      const allowlist = await canonicalList(body.allowlist);
      const denylist = await canonicalList(body.denylist);
      if ((body.allowlist !== undefined && allowlist === undefined)
        || (body.denylist !== undefined && denylist === undefined)) {
        return c.json({ error: 'allowlist and denylist must be arrays of JID strings', code: 'invalid_policy' }, 400);
      }
      const result = await groupAdmin.updateJoinPolicy(c.req.param('groupId'), {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(body.autoApprove === 'none' || body.autoApprove === 'allowlist' || body.autoApprove === 'all'
          ? { autoApprove: body.autoApprove } : {}),
        ...(typeof body.autoRejectDenylist === 'boolean' ? { autoRejectDenylist: body.autoRejectDenylist } : {}),
        ...(allowlist !== undefined ? { allowlist } : {}),
        ...(denylist !== undefined ? { denylist } : {}),
        ...(Array.isArray(body.approveMethods)
          ? { approveMethods: body.approveMethods.filter((entry): entry is string => typeof entry === 'string') }
          : {}),
        ...(typeof body.maxAutoDecisionsPerHour === 'number'
          ? { maxAutoDecisionsPerHour: body.maxAutoDecisionsPerHour } : {}),
        ...(typeof body.autoApproveDelayMs === 'number' ? { autoApproveDelayMs: body.autoApproveDelayMs } : {}),
      }, 'ui');
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      return groupError(c, error);
    }
  });

  app.get('/api/predictive/scores', (c) => {
    const scores = deps.memoryStore.getPredictiveScoreStore().list('default', 200);
    const hotLeads = scores.filter((s) => s.classification === 'hot_lead').length;
    const churnRisks = scores.filter((s) => s.classification === 'churn_risk').length;
    c.header('Cache-Control', 'no-store');
    return c.json({ scores, summary: { hotLeads, churnRisks, total: scores.length } });
  });

  app.post('/api/predictive/recompute', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const queueDrafts = Boolean(isRecord(body) && body.queueDrafts);
    const scores = deps.memoryStore.recomputePredictiveScores({ brandId: 'default', queueDrafts });
    const hotLeads = scores.filter((s) => s.classification === 'hot_lead').length;
    const churnRisks = scores.filter((s) => s.classification === 'churn_risk').length;
    return c.json({ scores, summary: { hotLeads, churnRisks, total: scores.length } });
  });

  app.delete('/api/chats/:chatId', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const success = deps.memoryStore.deleteChat(chatId);
    deps.sse.broadcast('chat_deleted', { chatId });
    return c.json({ success, chatId });
  });

  app.delete('/api/chats/:chatId/messages', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    try {
      const success = deps.memoryStore.clearChatMessages(chatId);
      deps.sse.broadcast('messages_cleared', { chatId });
      return c.json({ success, chatId });
    } catch (error) {
      if (error instanceof ConversationWorkPendingError) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  app.get('/api/chats/:chatId/folds', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    c.header('Cache-Control', 'no-store');
    const rawTier = c.req.query('tier');
    const tier = rawTier === undefined || rawTier === '' ? undefined : Number(rawTier);
    if (tier !== undefined && tier !== 1 && tier !== 2 && tier !== 3) {
      return c.json({ error: 'Invalid tier: expected 1, 2 or 3' }, 400);
    }
    return c.json({ chatId, folds: deps.memoryStore.getFolds(chatId, tier) });
  });

  app.get('/api/chats/:chatId/context-status', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    c.header('Cache-Control', 'no-store');
    const engine = typeof deps.moderatorAgent?.getContextFoldEngine === 'function'
      ? deps.moderatorAgent.getContextFoldEngine()
      : null;
    const maybePreferredModel = deps.moderatorAgent && 'getPreferredModel' in deps.moderatorAgent ? deps.moderatorAgent.getPreferredModel : undefined;
    const model = typeof deps.moderatorAgent?.getPersona === 'function'
      ? deps.moderatorAgent.getPersona()?.model
      : (typeof maybePreferredModel === 'function'
        ? maybePreferredModel.call(deps.moderatorAgent)
        : undefined);
    const status = engine?.getContextBudgetStatus(chatId, model);
    return c.json({ chatId, status: status ?? null });
  });

  app.get('/api/chats/:chatId/memory-search', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const query = c.req.query('query') ?? c.req.query('q') ?? '';
    const limit = Math.max(1, Math.min(50, Number(c.req.query('limit') ?? 25)));
    c.header('Cache-Control', 'no-store');
    return c.json({ chatId, query, results: deps.memoryStore.searchMemory(chatId, query, limit) });
  });

  app.get('/api/chats/:chatId/enterprise-memory', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const query = (c.req.query('query') ?? c.req.query('q') ?? '').trim();
    const limit = Math.max(1, Math.min(50, Number(c.req.query('limit') ?? 15)));
    c.header('Cache-Control', 'no-store');
    if (query) {
      const results = await deps.memoryStore.searchEnterpriseMemory({ scope: 'contact', scopeId: chatId, query, limit });
      return c.json({ chatId, query, results });
    }
    const memories = deps.memoryStore.getEnterpriseMemories({ scope: 'contact', scopeId: chatId, limit });
    return c.json({ chatId, memories });
  });

  app.post('/api/chats/:chatId/enterprise-memory/consolidate', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || !('text' in body) || typeof body.text !== 'string' || !body.text.trim()) {
      return c.json({ error: 'text is required' }, 400);
    }
    const rawCat = 'category' in body && typeof body.category === 'string' ? body.category : 'fact';
    const category = rawCat === 'fact' || rawCat === 'preference' || rawCat === 'entity' || rawCat === 'event' || rawCat === 'procedure' ? rawCat : 'fact';
    const decision = await deps.memoryStore.consolidateMemory({
      scope: 'contact',
      scopeId: chatId,
      text: body.text,
      category
    });
    return c.json({ chatId, decision });
  });

  app.get('/api/chats/:chatId/memory-graph', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const query = (c.req.query('query') ?? c.req.query('q') ?? '').trim();
    const depth = Math.max(1, Math.min(3, Number(c.req.query('depth') ?? 2)));
    const rawAsOf = c.req.query('asOf');
    const asOf = rawAsOf === undefined ? undefined : Number(rawAsOf);
    if (rawAsOf !== undefined && (!rawAsOf.trim() || !Number.isFinite(asOf))) {
      return c.json({ error: 'Invalid asOf timestamp' }, 400);
    }
    const rawKnownAt = c.req.query('knownAt');
    const knownAt = rawKnownAt === undefined ? undefined : Number(rawKnownAt);
    if (rawKnownAt !== undefined && (!rawKnownAt.trim() || !Number.isFinite(knownAt))) {
      return c.json({ error: 'Invalid knownAt timestamp' }, 400);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({
      chatId,
      query,
      graph: deps.memoryStore.getMemoryGraphNeighbors('default', chatId, query, depth, 30, asOf, knownAt)
    });
  });

  app.get('/api/chats/:chatId/context-graph', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const asOfRaw = c.req.query('asOf');
    const asOfTimestamp = asOfRaw && Number.isFinite(Number(asOfRaw)) ? Number(asOfRaw) : undefined;
    const boundedContext = deps.memoryStore.getBounded1HopContext(chatId, {
      brandId: 'default',
      maxMessages: 10,
      maxFacts: 3,
      asOfTimestamp
    });
    const preResolved = deps.memoryStore.getPreResolvedContext('default', chatId);
    const predictiveScore = deps.memoryStore.getPredictiveScoreStore().get('default', chatId);
    c.header('Cache-Control', 'no-store');
    return c.json({ chatId, boundedContext, preResolved, predictiveScore });
  });

  app.get('/api/chats/:chatId/folds/:foldId/decompress', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const foldId = c.req.param('foldId');
    const fold = deps.memoryStore.getFold(foldId);
    if (!fold || fold.chatId !== chatId) return c.json({ error: 'Fold not found' }, 404);
    const raw = deps.memoryStore.getFoldMessages(foldId);
    const aroundId = c.req.query('around');
    if (aroundId && !fold.directMessageIds.includes(aroundId)) {
      return c.json({ error: 'Message outside fold' }, 400);
    }
    const messages = aroundId
      ? deps.memoryStore.getMessageWindow(chatId, aroundId, 2)
      : raw;
    c.header('Cache-Control', 'no-store');
    return c.json({ foldId, chatId, total: raw.length, messages });
  });

  app.post('/api/chats/:chatId/fold-now', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const engine = deps.moderatorAgent.getContextFoldEngine();
    if (!engine) return c.json({ error: 'Context folding is disabled' }, 503);
    const job = engine.requestCompression(chatId);
    if (!job) return c.json({ error: 'Compression queue is full. Try again later.' }, 503);
    return c.json({ chatId, status: 'scheduled', jobId: job.id }, 202);
  });

  app.get('/api/chats/:chatId/fold-jobs/:jobId', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const engine = deps.moderatorAgent.getContextFoldEngine();
    if (!engine) return c.json({ error: 'Context folding is disabled' }, 503);
    const job = engine.getCompressionJob(chatId, c.req.param('jobId'));
    if (!job) return c.json({ error: 'Compression job not found or expired' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({
      chatId, jobId: job.id, status: job.status,
      fold: job.fold ? { id: job.fold.id, tier: job.fold.tier, messageCount: job.fold.messageCount } : null,
      context: job.status === 'processing' ? null : engine.getContextBudgetStatus(chatId, deps.moderatorAgent.getPersona().model)
    });
  });

  // #580: history coverage — how far back local history reaches, per chat
  // and as a rollup, plus the on-demand older-history fetch.
  app.get('/api/chats/:chatId/history-coverage', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const coverage = deps.memoryStore.getHistoryCoverage(chatId);
    if (!coverage) return c.json({ error: 'Chat not found' }, 404);
    return c.json({
      coverage,
      historyBackfill: deps.historyBackfill?.capability() ?? {
        supported: false,
        reason: 'History backfill is not composed in this runtime',
      },
    });
  });

  app.post('/api/chats/:chatId/history-backfill', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    if (!deps.memoryStore.getHistoryCoverage(chatId)) return c.json({ error: 'Chat not found' }, 404);
    if (!deps.historyBackfill) {
      return c.json({
        status: 'unsupported', chatId, requested: 0, received: 0, stored: 0,
        reason: 'History backfill is not composed in this runtime',
      }, 501);
    }
    let count: number | undefined;
    try {
      const raw = await readRequestBodyTextWithCap(c.req.raw, 4096);
      const body: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (isRecordValue(body) && body.count !== undefined) {
        if (typeof body.count !== 'number' || !Number.isInteger(body.count) || body.count < 1) {
          return c.json({ error: 'count must be a positive integer' }, 400);
        }
        count = body.count;
      }
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Request body too large' }, 413);
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const result = await deps.historyBackfill.fetchOlderHistory(chatId, count);
    if (result.status === 'unsupported') return c.json(result, 501);
    if (result.status === 'failed') return c.json(result, 502);
    return c.json(result);
  });

  app.get('/api/history-coverage', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 100;
    return c.json({
      rollup: deps.memoryStore.getHistoryCoverageRollup(limit),
      historyBackfill: deps.historyBackfill?.capability() ?? {
        supported: false,
        reason: 'History backfill is not composed in this runtime',
      },
    });
  });

  app.get('/api/chats/:chatId/messages', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(Math.floor(rawLimit), 200)) : 50;
    const messages = deps.memoryStore.getMessages(chatId, limit);
    const outstandingIntents = deps.memoryStore.getSendLedger().getOutstanding(chatId);
    const lastAttemptMap = outstandingIntents.length > 0
      ? deps.memoryStore.getSendLedger().getLastAttempts(outstandingIntents.map((i) => i.id))
      : new Map<string, number>();

    const outstanding: ChatMessage[] = outstandingIntents.map((intent): ChatMessage => {
      const message: ChatMessage = {
        id: `intent:${intent.id}`,
        sendIntentId: intent.id,
        chatId: intent.chatId,
        sender: 'me',
        text: intent.actionKind === 'interactive' && intent.interactive
          ? renderInteractiveSummary(intent.interactive)
          : intent.actionKind === 'poll' && intent.poll
            ? renderPollSummary(intent.poll)
            : intent.text,
        timestamp: intent.createdAt,
        isFromMe: true,
        type: intent.actionKind === 'voice' ? 'audio'
          : intent.actionKind === 'poll' ? 'poll'
            : intent.actionKind === 'location' ? 'location'
              : intent.actionKind === 'contact' ? 'contact' : 'text',
        replyToId: intent.replyToMessageId,
        status: 'pending',
        deliveryState: intent.state === 'queued' || intent.state === 'attempting' || intent.state === 'uncertain' || intent.state === 'failed' ? intent.state : undefined,
        lastAttemptAt: lastAttemptMap.get(intent.id),
        nativeMessageId: intent.nativeMessageId
      };
      if (intent.actionKind === 'interactive' && intent.interactive) message.interactive = intent.interactive;
      if (intent.actionKind === 'poll' && intent.poll) {
        message.poll = {
          question: intent.poll.question,
          options: intent.poll.options,
          selectableCount: intent.poll.selectableCount,
          state: 'open',
          tallies: intent.poll.options.map((name, index) => ({ index, name, votes: 0 })),
          totalVoters: 0,
          createdAt: intent.createdAt,
        };
      }
      if (intent.actionKind === 'location' && intent.location) message.location = intent.location;
      if (intent.actionKind === 'contact' && intent.contact) message.contact = intent.contact;
      return message;
    });
    messages.push(...outstanding);
    messages.sort((a, b) => a.timestamp - b.timestamp);
    // #321: each sent reply carries the rule trace of the turn that produced it.
    const withTraces = attachClaimGateTraces(
      attachRuleTraces(messages, deps.memoryStore.getRuleTraces(chatId, limit * 2)),
      deps.memoryStore.getClaimGateTraces(chatId, limit * 2)
    );
    messages.splice(0, messages.length, ...withTraces);
    deps.memoryStore.markChatRead(chatId);
    deps.sse.broadcast('chat_updated', { chatId, unreadCount: 0 });
    return c.json({ messages });
  });

  // #321: the continuous-rule windows currently governing a chat, with the rule text each one
  // carries, so the owner can see why a rule keeps applying to follow-up turns.
  app.get('/api/chats/:chatId/rule-windows', (c) => {
    const chatId = c.req.param('chatId');
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    const rules = memoryManager ? rulesFromEnforcedRules(memoryManager.getWorkbook().enforcedRules) : [];
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    const windows = [...deps.memoryStore.getRuleWindows(chatId).entries()]
      .flatMap(([ruleId, window]) => {
        const rule = byId.get(ruleId);
        return rule ? [{ ruleId, action: rule.action, turnsRemaining: window.turnsRemaining, continuousTurns: window.continuousTurns, lastFiredAt: window.lastFiredAt }] : [];
      });
    return c.json({ windows });
  });

  // #578: cross-chat message search + message-anchored context. Owner-session
  // surfaces like the chat routes above; read-only, and search never marks a
  // chat read (unlike GET /api/chats/:chatId/messages, which is the owner
  // opening the thread). Text is verbatim here: the dashboard is the owner's
  // own surface, and provenance rides along for rendering.
  app.get('/api/messages/search', async (c) => {
    try {
      const direction = c.req.query('direction');
      if (direction !== undefined && direction !== 'incoming' && direction !== 'outgoing') {
        throw new MessageSearchError('invalid_filter', "direction must be 'incoming' or 'outgoing'");
      }
      const type = searchMessageType(c.req.query('type'));
      const isFromMe = searchBoolean(c.req.query('isFromMe'), 'isFromMe');
      const fromDirection = direction === undefined ? undefined : direction === 'outgoing';
      if (fromDirection !== undefined && isFromMe !== undefined && fromDirection !== isFromMe) {
        throw new MessageSearchError('invalid_filter', 'direction and isFromMe disagree');
      }
      let chatId = c.req.query('chatId');
      if (chatId && deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
      const filters: MessageSearchFilters = {
        query: c.req.query('q'),
        matchMode: searchMatchMode(c.req.query('matchMode')),
        chatId,
        senderJid: c.req.query('senderJid'),
        senderPhone: c.req.query('senderPhone'),
        after: searchTimestamp(c.req.query('after'), 'after'),
        before: searchTimestamp(c.req.query('before'), 'before'),
        isFromMe: fromDirection ?? isFromMe,
        type,
        hasMedia: searchBoolean(c.req.query('hasMedia'), 'hasMedia'),
        limit: searchCount(c.req.query('limit'), 'limit'),
        cursor: c.req.query('cursor'),
        includeContext: searchBoolean(c.req.query('includeContext'), 'includeContext'),
        contextBefore: searchCount(c.req.query('contextBefore'), 'contextBefore'),
        contextAfter: searchCount(c.req.query('contextAfter'), 'contextAfter'),
      };
      const page = deps.memoryStore.searchMessages(filters);
      c.header('Cache-Control', 'no-store');
      return c.json(page);
    } catch (error) {
      if (error instanceof MessageSearchError) {
        return c.json({ error: error.message, code: error.code, ...error.details }, searchErrorStatus(error));
      }
      throw error;
    }
  });

  app.get('/api/messages/:messageId/context', async (c) => {
    try {
      let chatId = c.req.query('chatId');
      if (chatId && deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
      const result = deps.memoryStore.getMessageContext(c.req.param('messageId'), {
        chatId,
        before: searchCount(c.req.query('before'), 'before'),
        after: searchCount(c.req.query('after'), 'after'),
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      if (error instanceof MessageSearchError) {
        return c.json({ error: error.message, code: error.code, ...error.details }, searchErrorStatus(error));
      }
      throw error;
    }
  });

  // #579: lazy media retrieval. The dashboard viewer and external agents share
  // one path: owner routes fetch by (chatId, messageId); the download route
  // redeems the scoped, expiring reference those fetches issue. Retrieval
  // material (media keys, CDN paths) never appears in any response.
  const mediaOwnerOk = (c: Context): boolean => !dashboardToken.trim() || isVerifiedDashboardOwner(c);
  const canonicalMediaChatId = async (raw: string): Promise<string> =>
    deps.whatsappClient?.canonicalizeJid ? deps.whatsappClient.canonicalizeJid(raw) : raw;

  app.get('/api/chats/:chatId/messages/:messageId/media', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    if (!mediaOwnerOk(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const chatId = await canonicalMediaChatId(c.req.param('chatId'));
    const descriptor = deps.memoryStore.getMediaDescriptor(chatId, c.req.param('messageId'));
    if (!descriptor) return c.json({ status: 'not_media', message: 'This message carries no downloadable media' }, 404);
    return c.json({
      ...mediaAffordance(descriptor),
      ...(descriptor.sha256 ? { sha256: descriptor.sha256 } : {}),
    });
  });

  app.post('/api/chats/:chatId/messages/:messageId/media', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    if (!mediaOwnerOk(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const chatId = await canonicalMediaChatId(c.req.param('chatId'));
    const messageId = c.req.param('messageId');
    try {
      const result = await deps.mediaRetrieval.downloadMessageMedia(chatId, messageId);
      const reference = deps.mediaRetrieval.issueReference(chatId, messageId);
      return c.json({
        status: 'ready',
        chatId, messageId,
        kind: result.descriptor.kind,
        ...(result.descriptor.mimetype ? { mimetype: result.descriptor.mimetype } : {}),
        ...(result.descriptor.fileName ? { fileName: result.descriptor.fileName } : {}),
        sizeBytes: result.bytes,
        sha256: result.sha256,
        fromCache: result.fromCache,
        download: { path: reference.path, expiresAt: reference.expiresAt },
      });
    } catch (error) {
      return mediaErrorResponse(c, error);
    }
  });

  app.get('/api/chats/:chatId/messages/:messageId/media/thumbnail', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    if (!mediaOwnerOk(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const chatId = await canonicalMediaChatId(c.req.param('chatId'));
    const thumbnail = deps.mediaRetrieval.readThumbnail(chatId, c.req.param('messageId'));
    if (!thumbnail) return c.json({ error: 'No thumbnail for this message' }, 404);
    return new Response(new Uint8Array(thumbnail), {
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, no-store' },
    });
  });

  app.get('/api/media/download', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    const ref = c.req.query('ref') ?? '';
    let claims;
    try {
      claims = verifyMediaReference(deps.mediaRetrieval.getReferenceSecret(), ref);
    } catch (error) {
      if (error instanceof MediaReferenceError) {
        return c.json({ error: error.reason === 'expired' ? 'Media reference expired' : 'Invalid media reference' },
          error.reason === 'expired' ? 410 : 403);
      }
      return c.json({ error: 'Invalid media reference' }, 403);
    }
    try {
      const result = await deps.mediaRetrieval.downloadMessageMedia(claims.chatId, claims.messageId, { allowRemoteUrl: true });
      // #506: bytes held only by the durable tier go out as a short-lived signed URL.
      if (result.remoteUrl) {
        return new Response(null, { status: 302, headers: { location: result.remoteUrl, 'cache-control': 'private, no-store' } });
      }
      const fileName = safeMediaFileName(result.descriptor.fileName, result.descriptor.kind, result.descriptor.mimetype);
      const contentType = result.descriptor.mimetype?.split(';')[0] ?? 'application/octet-stream';
      const headers = new Headers({
        'content-type': contentType,
        'content-disposition': `attachment; filename="${fileName}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'accept-ranges': 'bytes',
      });
      const range = c.req.header('range');
      const file = Bun.file(result.path);
      const rangeMatch = range ? /^bytes=(\d+)-(\d*)$/.exec(range.trim()) : null;
      if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), result.bytes - 1) : result.bytes - 1;
        if (start > end || start >= result.bytes) {
          headers.set('content-range', `bytes */${result.bytes}`);
          return new Response(null, { status: 416, headers });
        }
        headers.set('content-range', `bytes ${start}-${end}/${result.bytes}`);
        headers.set('content-length', String(end - start + 1));
        return new Response(file.slice(start, end + 1), { status: 206, headers });
      }
      headers.set('content-length', String(result.bytes));
      return new Response(file, { headers });
    } catch (error) {
      return mediaErrorResponse(c, error);
    }
  });

  app.post('/api/chats/:chatId/messages', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json().catch(() => ({}));
    const messageText = String(body.text ?? '');
    const replyToMessageId = body.replyToMessageId ? String(body.replyToMessageId) : undefined;

    if (!messageText.trim()) return c.json({ error: 'Text is required' }, 400);

    const sourceRevision = Number(body.sourceRevision ?? 1);
    const keyInfo = normalizeIdempotencyKey(
      body.clientMutationId !== undefined && body.clientMutationId !== null
        ? String(body.clientMutationId)
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/messages`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, text: messageText, replyToMessageId, sourceRevision },
      chatId,
      route: 'POST /api/chats/:chatId/messages',
    }, async () => {
      try {
        const result = await getDelivery().sendText({
          sourceKind: 'ui',
          sourceId: keyInfo.key ?? crypto.randomUUID(),
          sourceRevision,
          actionKind: 'text',
          chatId,
          text: messageText,
          replyToMessageId,
          policyRevision: 1
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        const payload = {
          success,
          intentId: result.intent.id,
          state: result.intent.state,
          message: result.message,
          needsReconciliation: result.intent.state === 'uncertain',
          ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {})
        };
        return { status: success ? 200 : 202, body: payload };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        const name = error instanceof Error ? error.name : '';
        if (name === 'SendIntentConflictError') {
          return { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/chats/:chatId/interactive', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const service = interactiveDelivery();
    if (!service) return c.json({ error: 'Meta interactive delivery unavailable' }, 503);
    const chatId = c.req.param('chatId');
    if (!/^\d{5,20}@s\.whatsapp\.net$/.test(chatId)) return c.json({ error: 'A direct phone chat is required' }, 400);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'payload')) {
      return c.json({ error: 'Only an interactive payload is accepted' }, 400);
    }
    const validated = validateInteractivePayload(body.payload);
    if (!validated.ok) return c.json({ error: 'Invalid interactive payload', fields: validated.errors }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/interactive`;
    const sourceId = 'interactive:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, payload: validated.value },
      chatId, route: 'POST /api/chats/:chatId/interactive'
    }, async () => {
      try {
        const { intent, message } = await service.sendOwnerInteractive({ chatId, sourceId, payload: validated.value });
        const success = ['accepted', 'delivered', 'read'].includes(intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, intent.state, intent.createdAt);
        return {
          status: success ? 200 : intent.state === 'failed' ? 409 : 202,
          body: { success, state: intent.state, intentId: intent.id, message,
            needsReconciliation: intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send interactive prompt' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #497: native polls. Direct chats and groups are both poll venues
  // (unlike Meta interactive prompts, which are direct-only).
  app.post('/api/chats/:chatId/poll', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const service = pollDelivery();
    if (!service) return c.json({ error: 'Native polls require the Baileys transport; Meta Cloud API has no poll message type', code: 'poll_transport_unavailable' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    if (!/^\d{5,20}@s\.whatsapp\.net$/.test(chatId) && !/^[0-9A-Za-z._:-]+@g\.us$/.test(chatId)) {
      return c.json({ error: 'A direct phone or group chat is required' }, 400);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'payload')) {
      return c.json({ error: 'Only a poll payload is accepted' }, 400);
    }
    const validated = validatePollPayload(body.payload);
    if (!validated.ok) return c.json({ error: 'Invalid poll payload', fields: validated.errors }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/poll`;
    const sourceId = 'poll:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, payload: validated.value },
      chatId, route: 'POST /api/chats/:chatId/poll'
    }, async () => {
      try {
        const { intent, message } = await service.sendOwnerPoll({ chatId, sourceId, payload: validated.value });
        const success = ['accepted', 'delivered', 'read'].includes(intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, intent.state, intent.createdAt);
        return {
          status: success ? 200 : intent.state === 'failed' ? 409 : 202,
          body: { success, state: intent.state, intentId: intent.id, message, pollMessageId: intent.nativeMessageId,
            needsReconciliation: intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof PollUnavailableError) {
          return { status: 503, body: { error: error.message, code: 'poll_transport_unavailable' }, store: false };
        }
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send poll' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #498: owner-sent location pin through the send ledger. Both transports
  // send natively; Meta's 24-hour window is enforced inside its transport.
  app.post('/api/chats/:chatId/location', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!delivery?.locationContactAvailable) return c.json({ error: 'Location delivery unavailable' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'location' && key !== 'replyToMessageId')) {
      return c.json({ error: 'Only a location payload is accepted' }, 400);
    }
    const validated = validateLocationPayload(body.location);
    if (!validated.ok) return c.json({ error: 'Invalid location payload', fields: validated.errors }, 400);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/location`;
    const sourceId = 'location:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, location: validated.value, replyToMessageId },
      chatId, route: 'POST /api/chats/:chatId/location'
    }, async () => {
      try {
        const result = await getDelivery().sendLocation({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'location',
          chatId, text: renderLocationSummary(validated.value), location: validated.value,
          replyToMessageId, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : result.intent.state === 'failed' ? 409 : 202,
          body: { success, state: result.intent.state, intentId: result.intent.id, message: result.message,
            needsReconciliation: result.intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send location' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.get('/api/chats/:chatId/polls', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const rawLimit = Number(c.req.query('limit') ?? 20);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 20;
    c.header('Cache-Control', 'private, no-store');
    return c.json({ polls: deps.memoryStore.getPollStore().listPolls(chatId, limit) });
  });

  app.get('/api/chats/:chatId/polls/:pollMessageId', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const results = deps.memoryStore.getPollStore().getResults(chatId, c.req.param('pollMessageId'));
    if (!results) return c.json({ error: 'Poll not found' }, 404);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ poll: results });
  });

  app.post('/api/chats/:chatId/polls/:pollMessageId/close', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const pollMessageId = c.req.param('pollMessageId');
    const pollStore = deps.memoryStore.getPollStore();
    const existing = pollStore.getResults(chatId, pollMessageId);
    if (!existing) return c.json({ error: 'Poll not found' }, 404);
    const closed = pollStore.closePoll(chatId, pollMessageId, Date.now(), 'owner');
    if (closed) {
      deps.sse.broadcast('poll_updated', { chatId, pollMessageId, results: closed });
      try {
        const emission = mapPollClosed({
          chatId, pollMessageId, reason: 'owner',
          totalVoters: closed.totalVoters,
          tallies: closed.options.map((option) => ({ index: option.index, votes: option.votes })),
          closedAt: closed.closedAt,
        });
        deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
      } catch (err) {
        logEvent('warn', 'catalog_event_emit_failed', { event: 'poll.closed', error: describeErrorDetail(err) });
      }
      deps.onPollClosed?.(closed);
      return c.json({ poll: closed, alreadyClosed: false });
    }
    return c.json({ poll: existing, alreadyClosed: true });
  });

  // #504: owner live-location shares. Baileys-only (Meta has no live
  // surface); the service enforces sequence discipline and the bounded
  // wire rate, and every send rides the ledger like a location pin.
  const liveShareChatId = async (c: Context): Promise<string> => {
    let chatId: string = c.req.param('chatId') ?? '';
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    return chatId;
  };
  app.post('/api/chats/:chatId/live-location/start', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const liveShares = deps.liveShares;
    if (!liveShares?.available) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    const body: unknown = await c.req.json().catch(() => null);
    const validated = validateLiveShareStart(body);
    if (!validated.ok) return c.json({ error: 'Invalid live-location start', fields: validated.errors }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/live-location/start`;
    const sourceId = 'live-start:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, start: validated.value },
      chatId, route: 'POST /api/chats/:chatId/live-location/start'
    }, async () => {
      try {
        const started = await liveShares.start(chatId, validated.value, { sourceKind: 'ui', sourceId });
        supersedeHeldDraftsAfterHumanSend(chatId, 'accepted', started.session.createdAt);
        return { status: 200, body: { session: liveShareSessionView(started.session) } };
      } catch (error) {
        return { status: 409, body: { error: error instanceof Error ? error.message : 'Unable to start live location' }, store: false };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/chats/:chatId/live-location/update', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!deps.liveShares?.available) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    const body: unknown = await c.req.json().catch(() => null);
    const validated = validateLiveShareUpdate(body);
    if (!validated.ok) return c.json({ error: 'Invalid live-location update', fields: validated.errors }, 400);
    const result = await deps.liveShares.update(chatId, validated.value);
    if (result.outcome === 'no_active_session') return c.json({ error: 'No active live-location session', outcome: result.outcome }, 409);
    return c.json({ outcome: result.outcome, session: liveShareSessionView(result.session) });
  });

  app.post('/api/chats/:chatId/live-location/stop', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!deps.liveShares) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    const result = await deps.liveShares.stop(chatId);
    return c.json({ outcome: result.outcome, session: liveShareSessionView(result.session) });
  });

  app.get('/api/chats/:chatId/live-location', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!deps.liveShares) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    return c.json({ session: liveShareSessionView(deps.liveShares.getActive(chatId)) });
  });

  // #498: owner-sent contact card. Only the fields in the payload reach the
  // card; phones normalize through the canonical phone machinery (#414).
  app.post('/api/chats/:chatId/contact', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!delivery?.locationContactAvailable) return c.json({ error: 'Contact card delivery unavailable' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'contact' && key !== 'replyToMessageId')) {
      return c.json({ error: 'Only a contact card payload is accepted' }, 400);
    }
    const validated = validateContactCardPayload(body.contact);
    if (!validated.ok) return c.json({ error: 'Invalid contact card payload', fields: validated.errors }, 400);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/contact`;
    const sourceId = 'contact:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, contact: validated.value, replyToMessageId },
      chatId, route: 'POST /api/chats/:chatId/contact'
    }, async () => {
      try {
        const result = await getDelivery().sendContact({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'contact',
          chatId, text: renderContactSummary(validated.value), contact: validated.value,
          replyToMessageId, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : result.intent.state === 'failed' ? 409 : 202,
          body: { success, state: result.intent.state, intentId: result.intent.id, message: result.message,
            needsReconciliation: result.intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send contact card' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // Owner-sent voice note in the assistant's configured voice, through the same send ledger,
  // rate limits and audit trail as the agent's own voice replies.
  app.post('/api/chats/:chatId/voice', async (c) => {
    if (!deps.whatsappClient && !deps.sendIntents) return c.json({ error: 'Voice notes are not available in this runtime' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    // #584: text (synthesized) XOR mediaRef (allowlisted audio → PTT).
    const mediaRef = isRecord(body) && typeof body.mediaRef === 'string' && body.mediaRef.trim() ? body.mediaRef : undefined;
    const textValue = isRecord(body) && typeof body.text === 'string' ? body.text : undefined;
    const hasText = textValue !== undefined && textValue.trim().length > 0;
    if (!isRecord(body) || (mediaRef === undefined) === !hasText ||
        (textValue !== undefined && textValue.length > 2000)) {
      return c.json({ error: 'Provide exactly one of text (up to 2000 characters) or mediaRef' }, 400);
    }
    if (!mediaRef && !deps.voiceSynthesizer?.available) {
      return c.json({ error: deps.voiceSynthesizer?.unavailableReason ?? 'Voice synthesis is not available in this runtime' }, 503);
    }
    const voiceText = hasText && textValue !== undefined ? textValue : '';
    let voiceMedia: MediaDescriptor | undefined;
    if (mediaRef) {
      try {
        voiceMedia = await admitMedia(mediaRef, resolveMediaRoots(getWorkspaceDataDir()), { forVoice: true });
      } catch (error) {
        if (error instanceof MediaRefusalError) return c.json({ error: error.message, code: error.code }, 400);
        throw error;
      }
    }
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(
      typeof body.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/voice`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, text: voiceText, mediaRef: voiceMedia?.ref, replyToMessageId },
      chatId,
      route: 'POST /api/chats/:chatId/voice',
    }, async () => {
      try {
        const result = await getDelivery().sendVoice({
          sourceKind: 'ui', sourceId: keyInfo.key ?? crypto.randomUUID(), sourceRevision: 1, actionKind: 'voice', chatId, text: voiceText,
          ...(voiceMedia ? { media: voiceMedia } : {}),
          replyToMessageId,
          policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        const payload = {
          success,
          intentId: result.intent.id,
          state: result.intent.state,
          message: result.message,
          ...(result.media ? { media: result.media } : {}),
          ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {})
        };
        return { status: success ? 200 : 202, body: payload };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #584: owner-sent file (document/image/audio) from the allowlisted media
  // store, through the same send ledger, rate limits and audit trail.
  app.post('/api/chats/:chatId/media', async (c) => {
    if (!deps.whatsappClient && !deps.sendIntents) return c.json({ error: 'Media sends are not available in this runtime' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mediaRef !== 'string' || !body.mediaRef.trim()) {
      return c.json({ error: 'mediaRef is required' }, 400);
    }
    const caption = typeof body.caption === 'string' ? body.caption : '';
    if (caption.length > 1024) return c.json({ error: 'Caption must be at most 1024 characters' }, 400);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    let media: MediaDescriptor;
    try {
      media = await admitMedia(body.mediaRef, resolveMediaRoots(getWorkspaceDataDir()));
    } catch (error) {
      if (error instanceof MediaRefusalError) return c.json({ error: error.message, code: error.code }, 400);
      throw error;
    }
    const keyInfo = normalizeIdempotencyKey(
      typeof body.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/media`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, mediaRef: media.ref, sha256: media.sha256, caption, replyToMessageId },
      chatId,
      route: 'POST /api/chats/:chatId/media',
    }, async () => {
      try {
        const result = await getDelivery().sendDocument({
          sourceKind: 'ui', sourceId: keyInfo.key ?? crypto.randomUUID(), sourceRevision: 1,
          actionKind: 'document', chatId, text: caption, media, replyToMessageId, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : 202,
          body: {
            success, intentId: result.intent.id, state: result.intent.state, message: result.message,
            ...(result.media ? { media: result.media } : {}),
            ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {}),
          },
        };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #622: owner-configured shareable sources. Settings (PUT /api/persona)
  // own the CRUD; these routes read them, materialize cards from CRM
  // contacts, send by id, and expose the send audit.
  app.get('/api/shareable-sources', (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const persona = deps.moderatorAgent.getPersona();
    return c.json({
      businessLocations: persona.businessLocations ?? [],
      shareableContactCards: persona.shareableContactCards ?? [],
      sources: shareSourceMetadata(persona),
    });
  });

  app.get('/api/shareable-sources/audit', (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    return c.json({ sends: deps.memoryStore.getSendLedger().listShareSends(50) });
  });

  app.post('/api/shareable-sources/cards/from-contact', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => !['contactId', 'fields', 'extras'].includes(key))) {
      return c.json({ error: 'Only contactId, fields and extras are accepted' }, 400);
    }
    if (typeof body.contactId !== 'string' || !body.contactId.trim()) {
      return c.json({ error: 'contactId is required' }, 400);
    }
    let contactId = body.contactId;
    if (deps.whatsappClient?.canonicalizeJid) contactId = await deps.whatsappClient.canonicalizeJid(contactId);
    const fields = Array.isArray(body.fields)
      ? body.fields.filter((field): field is ShareableCardField => SHAREABLE_CARD_FIELDS.some((known) => known === field))
      : [];
    if (fields.length === 0) return c.json({ error: 'Select at least one shareable field' }, 400);
    const chat = deps.memoryStore.getChat(contactId);
    if (!chat) return c.json({ error: 'Contact not found' }, 404);
    const extras = isRecord(body.extras) ? body.extras : {};
    const materialized = materializeShareableCard(
      { name: chat.name, phoneNumber: chat.phoneNumber },
      fields,
      {
        organization: typeof extras.organization === 'string' ? extras.organization : undefined,
        title: typeof extras.title === 'string' ? extras.title : undefined,
        email: typeof extras.email === 'string' ? extras.email : undefined,
        url: typeof extras.url === 'string' ? extras.url : undefined,
      },
    );
    if (!materialized.ok) return c.json({ error: 'Contact cannot become a shareable card', fields: materialized.errors }, 400);
    return c.json({ card: materialized.value, sourceContactId: contactId, sharedFields: fields });
  });

  app.post('/api/shareable-sources/send', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!delivery?.locationContactAvailable) return c.json({ error: 'Location/contact delivery unavailable' }, 503);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => !['chatId', 'kind', 'sourceId', 'replyToMessageId'].includes(key))) {
      return c.json({ error: 'Only chatId, kind, sourceId and replyToMessageId are accepted' }, 400);
    }
    const selection = parseShareSelection({ kind: body.kind, sourceId: body.sourceId });
    if (!selection || typeof body.chatId !== 'string' || !body.chatId.trim()) {
      return c.json({ error: 'A configured source id and chatId are required' }, 400);
    }
    const payload = resolveSharePayload(deps.moderatorAgent.getPersona(), selection);
    if (!payload) return c.json({ error: 'Share source not configured', code: 'share_source_not_configured' }, 404);
    let chatId = body.chatId;
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/shareable-sources/send`;
    const sourceId = `${chatId}:ui:share:${selection.sourceId}:` + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid,
      identity: { chatId, selection, replyToMessageId },
      chatId, route: 'POST /api/shareable-sources/send'
    }, async () => {
      try {
        const result = 'location' in payload
          ? await getDelivery().sendLocation({
            sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'location',
            chatId, text: renderLocationSummary(payload.location), location: payload.location,
            replyToMessageId, policyRevision: 1,
          })
          : await getDelivery().sendContact({
            sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'contact',
            chatId, text: renderContactSummary(payload.contact), contact: payload.contact,
            replyToMessageId, policyRevision: 1,
          });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : result.intent.state === 'failed' ? 409 : 202,
          body: { success, state: result.intent.state, intentId: result.intent.id, message: result.message,
            sourceId: selection.sourceId, needsReconciliation: result.intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send shareable source' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #584: bounded upload into the media outbox; the returned mediaRef is
  // what MCP/REST sends reference. Bytes are capped during transfer and the
  // content must sniff as a supported type before anything is stored.
  app.post('/api/media/outbox', async (c) => {
    const outbox = mediaOutboxDir(getWorkspaceDataDir());
    if (!outbox) return c.json({ error: 'Media outbox is not available in this runtime' }, 503);
    const name = c.req.query('name') ?? '';
    const cap = 100 * 1024 * 1024;
    if (Number(c.req.header('content-length') ?? 0) > cap) return c.json({ error: 'Upload too large' }, 413);
    let bytes: Buffer;
    try {
      bytes = await readRequestBodyBytesWithCap(c.req.raw, cap);
    } catch (error) {
      return c.json({ error: 'Upload too large' }, error instanceof MediaTooLargeError ? 413 : 400);
    }
    try {
      const descriptor = await writeOutboxFile(outbox, name, bytes);
      return c.json({ mediaRef: descriptor.ref, kind: descriptor.kind, mimetype: descriptor.mimetype, sizeBytes: descriptor.sizeBytes }, 201);
    } catch (error) {
      if (error instanceof MediaRefusalError) {
        return c.json({ error: error.message, code: error.code }, error.code === 'too_large' ? 413 : 400);
      }
      throw error;
    }
  });

  app.post('/api/chats/:chatId/stickers', async (c) => {
    if (!deps.whatsappClient || deps.transportMode === 'meta-cloud') {
      return c.json({ error: 'Sticker delivery requires Baileys transport' }, 503);
    }
    const maxBody = 144_000;
    if (Number(c.req.header('content-length') ?? 0) > maxBody) return c.json({ error: 'Sticker request too large' }, 413);
    let payload: unknown;
    try {
      payload = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, maxBody));
    } catch (err) {
      return c.json({ error: 'Invalid sticker request' }, err instanceof MediaTooLargeError ? 413 : 400);
    }
    if (typeof payload !== 'object' || payload === null ||
        !('stickerBase64' in payload) || typeof payload.stickerBase64 !== 'string' || !decodeStickerBase64(payload.stickerBase64) ||
        !('clientMutationId' in payload) || typeof payload.clientMutationId !== 'string' ||
        !payload.clientMutationId.trim() || payload.clientMutationId.length > 128) {
      return c.json({ error: 'A valid WebP sticker and client mutation ID are required' }, 400);
    }
    const stickerBase64 = payload.stickerBase64;
    const clientMutationId = payload.clientMutationId;
    const chatId = await deps.whatsappClient.canonicalizeJid(c.req.param('chatId'));
    const keyInfo = normalizeIdempotencyKey(clientMutationId);
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/stickers`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: {
        chatId,
        stickerSha256: createHash('sha256').update(stickerBase64).digest('hex'),
      },
      chatId,
      route: 'POST /api/chats/:chatId/stickers',
    }, async () => {
      try {
        const result = await getDelivery().sendSticker({
          sourceKind: 'ui', sourceId: clientMutationId, sourceRevision: 1,
          actionKind: 'sticker', chatId, text: '[Sticker]', stickerBase64, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        const response = { success, intentId: result.intent.id, state: result.intent.state, message: result.message };
        return { status: success ? 200 : 202, body: response };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Sticker delivery failed';
        if (err instanceof Error && err.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: message, code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: message } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // Inbound durability ops: raw archive + inbound job inspection, requeue, replay.
  app.get('/api/ops/inbound-archive', (c) => {
    const archive = deps.memoryStore.getWebhookArchive();
    const statusParam = c.req.query('status');
    const status = statusParam !== undefined && isWebhookArchiveStatus(statusParam) ? statusParam : undefined;
    const limit = Number(c.req.query('limit') ?? 50);
    return c.json({
      summary: archive.summary(Date.now()),
      rows: archive.list(Number.isFinite(limit) ? limit : 50, status).map(row => archiveRowView(row))
    });
  });

  app.get('/api/ops/inbound-archive/:id', (c) => {
    const row = deps.memoryStore.getWebhookArchive().get(c.req.param('id'));
    if (!row) return c.json({ error: 'Archive row not found' }, 404);
    return c.json({ row: archiveRowView(row, true) });
  });

  app.post('/api/ops/inbound-archive/:id/requeue', async (c) => {
    const archive = deps.memoryStore.getWebhookArchive();
    const id = c.req.param('id');
    const requeued = archive.requeue(id, Date.now());
    if (!requeued) return c.json({ error: 'Archive row not found or not requeueable' }, 404);
    if (deps.webhookReplay) {
      const outcome = await deps.webhookReplay.replayOne(id);
      return c.json({ success: true, outcome, row: archiveRowView(archive.get(id) ?? requeued) });
    }
    return c.json({ success: true, outcome: 'queued', row: archiveRowView(requeued) });
  });

  app.post('/api/ops/inbound-archive/:id/replay', async (c) => {
    if (!deps.webhookReplay) return c.json({ error: 'Replay service unavailable' }, 503);
    const id = c.req.param('id');
    const archive = deps.memoryStore.getWebhookArchive();
    const existing = archive.get(id);
    if (!existing) return c.json({ error: 'Archive row not found' }, 404);
    const outcome = await deps.webhookReplay.replayOne(id);
    return c.json({ success: outcome !== 'skipped', outcome, row: archiveRowView(archive.get(id) ?? existing) });
  });

  app.post('/api/ops/inbound-archive/sweep', async (c) => {
    if (!deps.webhookReplay) return c.json({ error: 'Replay service unavailable' }, 503);
    const result = await deps.webhookReplay.sweep();
    return c.json({
      success: true,
      ...result,
      summary: deps.memoryStore.getWebhookArchive().summary(Date.now())
    });
  });

  app.get('/api/ops/inbound-jobs', (c) => {
    const ledger = deps.memoryStore.getInboundJobLedger();
    const limit = Number(c.req.query('limit') ?? 50);
    const bounded = Number.isFinite(limit) ? limit : 50;
    return c.json({
      failed: ledger.failedCount(),
      jobs: ledger.listByState('failed', bounded).map(job => ({
        id: job.id, chatId: job.chatId, messageId: job.messageId, state: job.state,
        attemptCount: job.attemptCount, lastError: job.lastError, updatedAt: job.updatedAt
      }))
    });
  });

  app.post('/api/ops/inbound-jobs/:id/requeue', (c) => {
    const ledger = deps.memoryStore.getInboundJobLedger();
    const job = ledger.requeue(c.req.param('id'), Date.now());
    if (!job) return c.json({ error: 'Inbound job not found or not failed' }, 404);
    deps.webhookReplay?.refreshAlert();
    return c.json({ success: true, job: { id: job.id, state: job.state, attemptCount: job.attemptCount } });
  });

  // #209: durable operation handle. A client that lost its connection polls
  // by id; the view carries state and history, never message content.
  app.get('/api/send-intents/:intentId', (c) => {
    const view = sendOperationView(deps.memoryStore.getSendLedger(), c.req.param('intentId'));
    if (!view) return c.json({ error: 'Operation not found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ operation: view });
  });

  app.post('/api/send-intents/:intentId/cancel', async (c) => {
    const body: unknown = await c.req.json().catch(() => ({}));
    if (!isRecord(body) || body.confirm !== true) return c.json({ error: 'Explicit cancel confirmation is required' }, 400);
    const intentId = c.req.param('intentId');
    const result = getDelivery().cancelQueued(intentId);
    const view = sendOperationView(deps.memoryStore.getSendLedger(), intentId);
    if (!view) return c.json({ error: 'Operation not found' }, 404);
    if (!result.cancelled) {
      return c.json({ error: 'Only a queued operation can be cancelled', code: 'not_cancellable', operation: view }, 409);
    }
    return c.json({ success: true, operation: view });
  });

  app.post('/api/send-intents/:intentId/retry', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (body.confirm !== true) return c.json({ error: 'Explicit retry confirmation is required' }, 400);
    const intentId = c.req.param('intentId');
    try {
      const result = await getDelivery().retryUncertain(
        intentId, String(body.clientMutationId || crypto.randomUUID())
      );
      const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
      supersedeHeldDraftsAfterHumanSend(result.intent.chatId, result.intent.state, result.intent.createdAt);
      const payload = {
        success,
        intentId: result.intent.id,
        state: result.intent.state,
        message: result.message,
        needsReconciliation: result.intent.state === 'uncertain',
        ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {})
      };
      return success ? c.json(payload) : c.json(payload, 202);
    } catch (error: unknown) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.post('/api/chats/:chatId/mode', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const mode = body.mode;
    if (!['autopilot', 'copilot', 'human'].includes(mode)) {
      return c.json({ error: 'Invalid mode' }, 400);
    }
    // WA-AUDIT-09: autopilot answers customers in the assistant's voice, so it needs a saved persona.
    if (mode === 'autopilot' && !deps.moderatorAgent.isPersonaConfigured()) {
      return c.json({ error: 'persona_not_configured', message: 'Save the assistant persona in Settings before enabling autopilot.' }, 409);
    }
    deps.memoryStore.setChatMode(chatId, mode);
    deps.sse.broadcast('chat_updated', { chatId, agentMode: mode });
    return c.json({ success: true, chatId, mode });
  });

  // #292: when the assistant may speak in a group.
  app.post('/api/chats/:chatId/group-policy', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    const policy = isRecord(body) ? GROUP_POLICIES.find((value) => value === body.policy) : undefined;
    if (!policy) return c.json({ error: `policy must be one of ${GROUP_POLICIES.join(', ')}` }, 400);
    if (!deps.memoryStore.getChat(chatId)?.isGroup) return c.json({ error: 'Not a known group chat' }, 400);
    deps.memoryStore.setGroupPolicy(chatId, policy);
    deps.sse.broadcast('chat_updated', { chatId, groupPolicy: policy });
    return c.json({ success: true, chatId, policy });
  });

  // #419: conversation lifecycle status (open|pending|resolved), orthogonal to agent mode.
  app.post('/api/chats/:chatId/status', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    const status = parseConversationStatus(isRecord(body) ? body.status : undefined);
    if (!status) return c.json({ error: `status must be one of ${CONVERSATION_STATUSES.join(', ')}` }, 400);
    const result = deps.memoryStore.setConversationStatus(chatId, status);
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Chat not found' }, 404);
      return c.json({ error: `Cannot move a ${result.from} conversation to ${result.to}`, from: result.from, to: result.to }, 409);
    }
    if (result.changed) {
      deps.sse.broadcast('chat_updated', { chatId, conversationStatus: status });
    }
    return c.json({ success: true, chatId, status, chat: result.chat });
  });

  // #419: assignment to the owner or a roster member; null unassigns.
  app.post('/api/chats/:chatId/assignee', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !('assignee' in body) || (body.assignee !== null && typeof body.assignee !== 'string')) {
      return c.json({ error: 'assignee must be owner, a roster member id, or null' }, 400);
    }
    const result = deps.memoryStore.assignConversation(chatId, body.assignee);
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Chat not found' }, 404);
      return c.json({ error: 'assignee must be owner or a roster member id' }, 400);
    }
    if (result.changed) {
      deps.sse.broadcast('chat_updated', { chatId, assignee: body.assignee });
    }
    return c.json({ success: true, chatId, assignee: body.assignee, chat: result.chat });
  });

  // #419: lifecycle state plus its audit trail for one conversation.
  app.get('/api/chats/:chatId/lifecycle', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const chat = deps.memoryStore.getChat(chatId);
    if (!chat) return c.json({ error: 'Chat not found' }, 404);
    const limitParam = Number(c.req.query('limit') ?? 50);
    const events = deps.memoryStore.listLifecycleEvents(chatId, Number.isFinite(limitParam) ? limitParam : 50);
    return c.json({ chat, events });
  });

  app.post('/api/chats/:chatId/reaction', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json().catch(() => ({}));
    const messageId = typeof body?.messageId === 'string' ? body.messageId : '';
    const emoji = typeof body?.emoji === 'string' ? body.emoji : '';
    if (!isValidReaction(emoji, messageId)) {
      return c.json({ error: 'messageId and a single emoji are required' }, 400);
    }
    const keyInfo = normalizeIdempotencyKey(
      typeof body?.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/reaction`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, messageId, emoji },
      chatId,
      route: 'POST /api/chats/:chatId/reaction',
    }, async () => {
      try {
        const result = await getDelivery().sendReaction({
          sourceKind: 'ui',
          sourceId: keyInfo.key ?? crypto.randomUUID(),
          sourceRevision: 1,
          actionKind: 'reaction',
          chatId,
          text: emoji,
          replyToMessageId: messageId,
          policyRevision: 1
        });
        const { state, id } = result.intent;
        const success = ['accepted', 'delivered', 'read'].includes(state);
        const payload = { success, intentId: id, state };
        if (success) return { status: 200, body: payload };
        if (state !== 'failed') return { status: 202, body: payload };
        const reason = deps.memoryStore.getSendLedger().getEvents(id).at(-1)?.reason;
        // A rate-limit refusal is transient: release the key so the retry
        // re-executes once the window resets instead of replaying a 429.
        return reason === 'rate_limited'
          ? { status: 429, body: { ...payload, reason }, store: false }
          : { status: 502, body: { ...payload, reason } };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        const name = error instanceof Error ? error.name : '';
        const conflict = name === 'SendIntentConflictError' || name === 'RecipientBindingChangedError';
        return conflict
          ? { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false }
          : { status: 503, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // Drafts
  const toolApprovalsInFlight = new Set<string>();

  app.get('/api/drafts', (c) => {
    const drafts = deps.memoryStore.getPendingDrafts();
    return c.json({ drafts });
  });

  // #297: read-only calibration surface over recorded draft outcomes — accuracy
  // by confidence bucket per intent, coverage, and the estimated error at a
  // threshold. Shadow mode only: nothing here changes the gate.
  app.get('/api/drafts/calibration', (c) => {
    const thresholdRaw = c.req.query('threshold');
    const threshold = thresholdRaw === undefined ? 0.75 : Number(thresholdRaw);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      return c.json({ error: 'threshold must be a number between 0 and 1' }, 400);
    }
    const sinceRaw = c.req.query('since');
    const untilRaw = c.req.query('until');
    const since = sinceRaw === undefined ? undefined : Number(sinceRaw);
    const until = untilRaw === undefined ? undefined : Number(untilRaw);
    if ((since !== undefined && !Number.isFinite(since)) || (until !== undefined && !Number.isFinite(until))) {
      return c.json({ error: 'since and until must be epoch milliseconds' }, 400);
    }
    const intent = c.req.query('intent');
    if (intent !== undefined && intent.length > 64) {
      return c.json({ error: 'intent is too long' }, 400);
    }
    return c.json(deps.memoryStore.getDraftCalibration({ intent, since, until, threshold }));
  });

  // #297 slice 1c: shadow calibrator evaluation — would-be calibrated
  // thresholds from recorded outcomes, with projected coverage/error deltas
  // against the current threshold. Evidence only: the response carries
  // `applied: false` and nothing here can move the gate.
  app.get('/api/drafts/calibration/shadow', (c) => {
    const targetRaw = c.req.query('targetErrorRate');
    const targetErrorRate = targetRaw === undefined ? 0.05 : Number(targetRaw);
    if (!Number.isFinite(targetErrorRate) || targetErrorRate <= 0 || targetErrorRate > 0.5) {
      return c.json({ error: 'targetErrorRate must be a number above 0 and at most 0.5' }, 400);
    }
    const currentRaw = c.req.query('currentThreshold');
    const currentThreshold = currentRaw === undefined ? 0.75 : Number(currentRaw);
    if (!Number.isFinite(currentThreshold) || currentThreshold < 0 || currentThreshold > 1) {
      return c.json({ error: 'currentThreshold must be a number between 0 and 1' }, 400);
    }
    const sinceRaw = c.req.query('since');
    const untilRaw = c.req.query('until');
    const since = sinceRaw === undefined ? undefined : Number(sinceRaw);
    const until = untilRaw === undefined ? undefined : Number(untilRaw);
    if ((since !== undefined && !Number.isFinite(since)) || (until !== undefined && !Number.isFinite(until))) {
      return c.json({ error: 'since and until must be epoch milliseconds' }, 400);
    }
    const intent = c.req.query('intent');
    if (intent !== undefined && intent.length > 64) {
      return c.json({ error: 'intent is too long' }, 400);
    }
    return c.json(deps.memoryStore.getDraftShadowCalibration({ intent, since, until, targetErrorRate, currentThreshold }));
  });

  app.get('/api/mcp/external', (c) => {
    return c.json({
      servers: deps.mcpClientManager?.getHealthReport() ?? [],
      tools: deps.mcpClientManager?.listAvailableTools() ?? []
    });
  });

  app.post('/api/drafts/:draftId/approve', async (c) => {
    const draftId = c.req.param('draftId');
    const body = await c.req.json().catch(() => ({}));
    const draft = deps.memoryStore.getDraft(draftId);
    if (!draft) return c.json({ error: 'Draft not found' }, 404);
    // #415: a held draft past its expiry can never be approved into a send.
    if (draft.status === 'expired' || (draft.status === 'pending' && draft.expiresAt !== undefined && draft.expiresAt <= Date.now())) {
      if (draft.status === 'pending') deps.memoryStore.updateDraftStatus(draftId, 'expired');
      deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
      logEvent('info', 'draft_approve_expired', { draft: draftId });
      return c.json({ error: 'Draft expired', code: 'draft_expired', draftId }, 410);
    }
    if (draft.status === 'pending' && draft.hold?.kind === 'reply_cap' &&
        !(typeof body.editedText === 'string' && body.editedText.trim())) {
      return c.json({ error: 'Write a reply before approving this handoff', code: 'reply_required' }, 400);
    }
    // #581: a trifecta approval draft grants one gated MCP call; approving it
    // sends nothing. The MCP client retries the exact call to execute it.
    if (draft.status === 'pending' && isTrifectaDraft(draft)) {
      if (!grantTrifectaApproval(deps.memoryStore, draftId)) {
        return c.json({ error: 'Draft already processed' }, 409);
      }
      deps.sse.broadcast('draft_updated', { draftId, status: 'approved' });
      logEvent('info', 'mcp_trifecta_approval_granted', { draft: draftId, tool: draft.toolCall?.toolName });
      return c.json({
        success: true,
        approvalGranted: true,
        draftId,
        tool: draft.toolCall?.toolName,
        message: 'MCP approval granted. The MCP client retries the exact call to execute it once.'
      });
    }
    let replyText = String(body.editedText || body.replyText || draft.proposedReply || '');
    const asVoice = deps.voiceSynthesizer?.available === true &&
      (body.asVoice !== undefined ? Boolean(body.asVoice) : Boolean(draft.sendAsVoiceNote));

    if (draft.toolCall && draft.status === 'pending') {
      // #200 review: the send ledger already makes a repeated approval idempotent, but the tool call
      // sits before it, so two approvals arriving together ran a side-effecting tool twice. One runtime
      // serves one data directory, so the approvals in flight for a draft are enough to run it once.
      if (toolApprovalsInFlight.has(draftId)) return c.json({ error: 'Draft approval is already running' }, 409);
      toolApprovalsInFlight.add(draftId);
      try {
        // #439: harness tool drafts execute through the tool registry in the owner
        // lane; only external MCP drafts go to the MCP client manager.
        if (draft.toolCall.serverName === PLANNER_DRAFT_SERVER) {
          if (!deps.capabilities?.planner) return c.json({ error: 'Planner is not configured to execute the held action' }, 503);
          try {
            const executed = await executeApprovedPlannerAction(deps.capabilities.planner, draft);
            if (!replyText.trim()) replyText = executed.followUpText;
          } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : 'Held planner action failed' }, 502);
          }
        } else if (draft.toolCall.serverName === 'harness') {
          if (!deps.capabilities?.registry) {
            return c.json({ error: 'Harness tool registry is not configured to execute tool draft' }, 503);
          }
          const harnessResult = await executeApprovedHarnessTool(deps.capabilities.registry, draft.toolCall, draftId);
          if (!harnessResult.ok) {
            return c.json({ error: harnessResult.error || 'Harness tool execution failed' }, 502);
          }
        } else {
          if (!deps.mcpClientManager) {
            return c.json({ error: 'External MCP client manager is not configured to execute tool draft' }, 503);
          }
          const toolResult = await deps.mcpClientManager.callTool(draft.toolCall.namespacedName, draft.toolCall.args, { approvalSatisfied: true });
          if (!toolResult.ok) {
            return c.json({ error: toolResult.error || 'External MCP tool execution failed', toolResult }, 502);
          }
        }
        if (!replyText.trim()) {
          replyText = draft.toolCall.proposedFollowUp?.trim() || `Done — executed ${draft.toolCall.toolName}.`;
        }
      } finally {
        toolApprovalsInFlight.delete(draftId);
      }
    }

    try {
      const approved = await getDelivery().approveDraft(draftId, replyText, 1, asVoice);
      // #495: the answered message was edited or deleted after this draft
      // was written; approval fails closed and the draft is expired.
      if (approved.fenced) {
        deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
        logEvent('info', 'draft_approve_fenced', { draft: draftId, reason: approved.fenced });
        return c.json({
          error: approved.fenced === 'answered_message_deleted'
            ? 'The message this draft answers was deleted'
            : 'The message this draft answers was edited; review the corrected text',
          code: approved.fenced, draftId,
        }, 410);
      }
      if (!approved.result) return c.json({ error: 'Draft already processed' }, 409);
      if (approved.created) {
        // #308: an executive draft teaches the executive assistant, a customer draft the reply learning.
        // The message has gone out; a learning failure is logged and never fails the approval.
        try {
          recordDraftDecision({
            draft, outcome: 'approved', revisedReply: replyText,
            reflectionWorker: deps.reflectionWorker, preferences: deps.ceoSettings?.preferences,
          });
        } catch (err: unknown) {
          logEvent('warn', 'draft_learning_failed', { error: describeErrorDetail(err) });
        }
      }
      deps.sse.broadcast('draft_updated', {
        draftId,
        status: approved.result.intent.state === 'accepted' ? 'sent' : 'approved'
      });
      const success = ['accepted', 'delivered', 'read'].includes(approved.result.intent.state);
      const payload = {
        success,
        alreadyProcessed: !approved.created,
        intentId: approved.result.intent.id,
        state: approved.result.intent.state,
        message: approved.result.message,
        needsReconciliation: approved.result.intent.state === 'uncertain'
      };
      return success ? c.json(payload) : c.json(payload, 202);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const name = error instanceof Error ? error.name : '';
      return c.json({ error: msg }, name === 'SendIntentConflictError' ? 409 : 500);
    }
  });

  app.post('/api/drafts/:draftId/reject', (c) => {
    const draftId = c.req.param('draftId');
    const draft = deps.memoryStore.getDraft(draftId);
    // #415: rejecting an expired draft is an idempotent no-op; expiry stays terminal.
    if (draft?.status === 'expired') {
      deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
      return c.json({ success: true, draftId, status: 'expired', alreadyProcessed: true });
    }
    deps.memoryStore.updateDraftStatus(draftId, 'rejected');
    deps.sse.broadcast('draft_updated', { draftId, status: 'rejected' });

    if (draft) {
      recordDraftDecision({ draft, outcome: 'rejected', reflectionWorker: deps.reflectionWorker, preferences: deps.ceoSettings?.preferences });
    }

    return c.json({ success: true, draftId });
  });

  // Continuous Learning & Memory Reflection API
  app.get('/api/learning/state', (c) => {
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    if (!memoryManager) {
      return c.json({ error: 'Dual memory manager not initialized' }, 404);
    }
    const wb = memoryManager.getWorkbook();
    const nb = memoryManager.getNotebook();
    const reflections = deps.memoryStore.getReflectionRuns(undefined, 10);
    return c.json({
      workbook: wb,
      notebook: nb,
      needsCompaction: memoryManager.needsCompaction(),
      pendingCompaction: memoryManager.getPendingCompaction() ?? null,
      recentReflections: reflections
    });
  });

  app.post('/api/learning/reflect', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const chatId = body?.chatId;
    if (deps.reflectionWorker && chatId) {
      const result = await deps.reflectionWorker.reflectOnThread(chatId, 'manual_api');
      return c.json({ success: true, result });
    } else if (deps.reflectionWorker) {
      const sweep = await deps.reflectionWorker.sweepColdThreads();
      return c.json({ success: true, sweep });
    }
    return c.json({ error: 'Reflection worker not available' }, 400);
  });

  app.put('/api/learning/rules', async (c) => {
    const body = await c.req.json();
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    if (!memoryManager) {
      return c.json({ error: 'Dual memory manager not initialized' }, 404);
    }
    if (typeof body?.rule === 'string' && body.rule.trim()) {
      // #321: a [values:] marker with no readable approved value is rejected at write time, and
      // the parsed condition/values come back so the owner sees what the rule will do. A
      // continuous marker with no readable window length is rejected the same way.
      const valuesIssue = ruleTextValuesIssue(body.rule);
      if (valuesIssue) return c.json({ error: valuesIssue }, 400);
      const continuousIssue = ruleTextContinuousIssue(body.rule);
      if (continuousIssue) return c.json({ error: continuousIssue }, 400);
      memoryManager.addEnforcedRule(body.rule);
      return c.json({ success: true, workbook: memoryManager.getWorkbook(), parsed: parsedRulePreview(body.rule) });
    }
    return c.json({ error: 'Invalid rule string' }, 400);
  });

  app.post('/api/learning/compact', async (c) => {
    const engine = deps.reflectionEngine;
    if (!engine) {
      return c.json({ error: 'Reflection engine not initialized' }, 400);
    }
    const proposal = await engine.performCompaction();
    return c.json({ success: true, proposal: proposal ?? null });
  });

  app.post('/api/learning/compaction/:id/:decision{approve|reject}', (c) => {
    const engine = deps.reflectionEngine;
    if (!engine) {
      return c.json({ error: 'Reflection engine not initialized' }, 400);
    }
    const decision = c.req.param('decision') === 'approve' ? 'approve' : 'reject';
    const { status } = engine.resolveCompaction(c.req.param('id'), decision);
    const httpStatus = { applied: 200, rejected: 200, not_found: 404, stale: 409, blocked: 422 } as const;
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    return c.json({ status, workbook: memoryManager?.getWorkbook() }, httpStatus[status]);
  });

  app.get('/api/learning/rsi/status', (c) => {
    const brandId = c.req.query('brandId') || 'default';
    if (!deps.rsiLedger || !deps.jepaWorldModel) {
      return c.json({ error: 'RSI world model not initialized' }, 404);
    }
    const recentTransitions = deps.rsiLedger.getRecentTransitions(brandId, 100);
    const opfDiagnostics = deps.jepaWorldModel.computeOpfDiagnostics(recentTransitions);
    return c.json({
      brandId,
      latestGeneration: deps.rsiLedger.getLatestPromotedGeneration(brandId),
      recentGenerations: deps.rsiLedger.getRecentGenerations(brandId, 10),
      recentTransitions: recentTransitions.slice(0, 20),
      opfDiagnostics
    });
  });

  app.post('/api/learning/rsi/cycle', async (c) => {
    if (!deps.rsiOrchestrator) {
      return c.json({ error: 'RSI orchestrator not initialized' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const brandId = typeof body?.brandId === 'string' && body.brandId.trim() ? body.brandId.trim() : 'default';
    const candidates = Array.isArray(body?.candidates) ? body.candidates : [];
    const result = deps.rsiOrchestrator.runCycle({
      brandId,
      chatId: typeof body?.chatId === 'string' ? body.chatId : undefined,
      candidates,
      feedbackType: body?.feedbackType,
      intent: typeof body?.intent === 'string' ? body.intent : undefined
    });
    return c.json({ success: true, result });
  });

  app.get('/api/learning/harness', (c) => {
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    if (!memoryManager) {
      return c.json({ error: 'Dual memory manager not initialized' }, 404);
    }
    const query = c.req.query('q') || '';
    const chatId = c.req.query('chatId') || undefined;
    const store = memoryManager.getHarnessStore();
    const entries = query
      ? store.rankEntries(query, { chatId, limit: 25 })
      : store.listEntries({ chatId });
    return c.json({ entries });
  });

  app.post('/api/learning/rsi/rollback', async (c) => {
    if (!deps.rsiOrchestrator) {
      return c.json({ error: 'RSI orchestrator not initialized' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const brandId = typeof body?.brandId === 'string' && body.brandId.trim() ? body.brandId.trim() : 'default';
    const generationId = Number(body?.generationId);
    if (!Number.isSafeInteger(generationId) || generationId < 1) {
      return c.json({ error: 'Invalid generationId' }, 400);
    }
    const outcome = deps.rsiOrchestrator.rollbackGeneration(brandId, generationId);
    return outcome.rolledBack
      ? c.json({ success: true, ...outcome })
      : c.json({ success: false, ...outcome }, 404);
  });

  // Persona & Configuration
  app.get('/api/persona', (c) => {
    return c.json({
      persona: deps.moderatorAgent.getPersona(),
      policy: deps.moderatorAgent.getPolicy(),
      personaConfigured: deps.moderatorAgent.isPersonaConfigured()
    });
  });

  let voicePreviewPending = false;
  app.post('/api/persona/voice-preview', async (c) => {
    if (!deps.voiceSynthesizer?.available) return c.json({error:deps.voiceSynthesizer?.unavailableReason ?? 'Voice synthesis unavailable'},503);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 8192)); }
    catch (err) { return c.json({error:'Invalid preview request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('text' in body) || !('profile' in body) ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.length > 500 ||
      !isVoiceProfile(body.profile)) return c.json({error:'Invalid voice preview'},400);
    if (voicePreviewPending) return c.json({error:'A voice preview is already running'},429);
    voicePreviewPending = true;
    try {
      const audio = await deps.voiceSynthesizer.synthesizeVoice(body.text, body.profile, { signal: c.req.raw.signal });
      // #258 slice 13: stored-voice previews disclose synthetic audio
      // in the response headers (the Ogg container carries the same
      // disclosure as a comment).
      const disclosure = syntheticAudioDisclosure(body.profile);
      return c.body(new Uint8Array(audio),200,{'Content-Type':'audio/ogg','Cache-Control':'no-store',...(disclosure ? {'X-Synthetic-Audio':syntheticAudioDisclosureComment(disclosure)} : {})});
    } catch (error) {
      // #258 slice 9: designed-voice refusals stay typed and visible —
      // an unowned or consent-missing voice is the owner's to fix (403),
      // a provider without stored voices is a configuration fact (503).
      if (error instanceof DesignedVoiceError) {
        return c.json({error:error.message,code:error.code}, error.code === 'provider_unsupported' || error.code === 'provider_mismatch' ? 503 : 403);
      }
      if (error instanceof TtsUnavailableError) return c.json({error:error.message},503);
      return c.json({error:'Could not generate voice preview. Check voice provider access and audio tools.'},502);
    } finally { voicePreviewPending = false; }
  });

  app.post('/api/persona/voice-design', async (c) => {
    if (!deps.voiceSynthesizer?.available || !deps.voiceSynthesizer.createDesignedVoice) return c.json({error:deps.voiceSynthesizer?.unavailableReason ?? deps.voiceSynthesizer?.designedVoiceUnavailableReason ?? 'Voice synthesis unavailable'},503);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 8192)); }
    catch (err) { return c.json({error:'Invalid voice design request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('name' in body) || !('description' in body) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120 ||
      typeof body.description !== 'string' || !body.description.trim() || body.description.length > 1000) {
      return c.json({error:'Invalid voice design'},400);
    }
    const baseVoice = 'baseVoice' in body ? body.baseVoice : undefined;
    if (baseVoice !== undefined && (typeof baseVoice !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(baseVoice))) {
      return c.json({error:'Invalid base voice'},400);
    }
    // #258 slice 9: creation requires the owner's consent attestation —
    // the voice is a synthetic design from a written profile, not a
    // clone of a real person made without their consent.
    const consentAttested = 'consentAttested' in body && body.consentAttested === true;
    if (!consentAttested) {
      return c.json({error:'Creating a designed voice requires a consent attestation: confirm the voice is a synthetic design from a written profile and does not clone a real person without their consent.',code:'CONSENT_REQUIRED'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const designed = await deps.voiceSynthesizer.createDesignedVoice(body.name.trim(),body.description.trim(),baseVoice,{attested:true,createdBy:'owner'});
      return c.json({voiceId:designed.providerVoiceId,designed},201);
    } catch (error) {
      if (error instanceof VoiceCreationError && error.status === 429) {
        return c.json({error:'Google Cloud rejected voice creation: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'},429);
      }
      return c.json({error:'Voice creation could not be confirmed. Check Google Cloud access and stored voices before retrying.'},502);
    } finally { voicePreviewPending = false; }
  });

  // #258 slice 13: voice cloning from samples, behind the clone
  // consent gate. Owner-session route (same gate as voice design):
  // samples are uploaded by the owner only, validated as bounded WAV
  // PCM16 mono 24 kHz, passed to the provider's replication call
  // (which verifies the consent recording server-side), and then
  // discarded — only hashes persist in the returned record. #258
  // slice 14: with retainSamples (a separate retention consent; donor
  // clones need donor retention consent too) both samples enter the
  // encrypted sample store under a bounded expiry for re-cloning.
  app.post('/api/persona/voice-clone', async (c) => {
    if (!deps.voiceSynthesizer?.available || !deps.voiceSynthesizer.cloneVoiceFromSamples) {
      return c.json({error:deps.voiceSynthesizer?.cloningUnavailableReason ?? deps.voiceSynthesizer?.unavailableReason ?? 'Voice cloning unavailable',code:'clone_unsupported'},503);
    }
    let body: unknown;
    // Base64 of both capped samples plus JSON overhead.
    const maxCloneBody = Math.ceil((CLONE_SOURCE_MAX_BYTES + CLONE_CONSENT_MAX_BYTES) * 4 / 3) + 8192;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, maxCloneBody)); }
    catch (err) { return c.json({error:'Invalid voice clone request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('name' in body) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) {
      return c.json({error:'Invalid voice clone'},400);
    }
    const sourceAudio = 'sourceAudioBase64' in body ? decodeCloneSampleBase64(body.sourceAudioBase64) : undefined;
    const consentAudio = 'consentAudioBase64' in body ? decodeCloneSampleBase64(body.consentAudioBase64) : undefined;
    if (!sourceAudio || !consentAudio) {
      return c.json({error:'Cloning requires sourceAudioBase64 and consentAudioBase64 WAV samples',code:'sample_invalid'},400);
    }
    const sampleOwnership = 'sampleOwnership' in body ? body.sampleOwnership : undefined;
    const consentAttested = 'consentAttested' in body && body.consentAttested === true;
    const donorConsentAttested = 'donorConsentAttested' in body && body.donorConsentAttested === true;
    if (!consentAttested || (sampleOwnership !== 'own_voice' && sampleOwnership !== 'consented_donor') || (sampleOwnership === 'consented_donor' && !donorConsentAttested)) {
      return c.json({error:'Cloning a voice requires a consent attestation: confirm the samples are your own voice, or a donor voice used with that donor\u2019s consent, and that the consent recording is the same speaker reading the consent statement.',code:'CLONE_CONSENT_REQUIRED'},400);
    }
    const retainSamples = 'retainSamples' in body && body.retainSamples === true;
    const donorRetentionConsentAttested = 'donorRetentionConsentAttested' in body && body.donorRetentionConsentAttested === true;
    if (retainSamples && sampleOwnership === 'consented_donor' && !donorRetentionConsentAttested) {
      return c.json({error:'Retaining a donor\u2019s voice samples requires attesting that the donor consented to their recordings being kept for re-cloning.',code:'RETENTION_CONSENT_REQUIRED'},400);
    }
    const retentionDays = 'retentionDays' in body ? body.retentionDays : undefined;
    if (retentionDays !== undefined && typeof retentionDays !== 'number') {
      return c.json({error:'retentionDays must be a number of days (1-365)',code:'retention_consent_missing'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const outcome = await cloneVoiceLifecycle(
        { tts: deps.voiceSynthesizer, sampleStore: deps.voiceSampleStore, ownerId: deps.moderatorAgent.getSettingsScope() },
        body.name.trim(),
        { sourceAudio, consentAudio },
        {
          attested: true, createdBy: 'owner', sampleOwnership,
          ...(sampleOwnership === 'consented_donor' ? { donorConsentAttested: true as const } : {}),
          ...(retainSamples ? { retainSamples: true as const } : {}),
          ...(retentionDays !== undefined ? { retentionDays } : {}),
          ...(retainSamples && sampleOwnership === 'consented_donor' ? { donorRetentionConsentAttested: true as const } : {}),
        },
      );
      return c.json({
        voiceId: outcome.designed.providerVoiceId, designed: outcome.designed,
        retention: outcome.retention,
        ...(outcome.retentionExpiresAt ? { retentionExpiresAt: outcome.retentionExpiresAt } : {}),
        ...(outcome.retentionError ? { retentionError: outcome.retentionError } : {}),
      },201);
    } catch (error) {
      if (error instanceof DesignedVoiceError) {
        return c.json({error:error.message,code:error.code}, error.code === 'sample_too_large' ? 413 : error.code === 'sample_store_unavailable' ? 503 : 400);
      }
      if (error instanceof VoiceCreationError && error.status === 429) {
        return c.json({error:'Google Cloud rejected voice cloning: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'},429);
      }
      if (error instanceof VoiceCreationError) {
        return c.json({error:'Voice cloning was rejected by the provider. Check that both recordings are the same adult speaker and the consent recording reads the consent statement.',code:'VOICE_CLONE_REJECTED'},502);
      }
      return c.json({error:'Voice cloning could not be confirmed. Check Google Cloud access and stored voices before retrying.'},502);
    } finally { voicePreviewPending = false; }
  });

  // #258 slice 10: designed-voice lifecycle — list with state + usage,
  // consent revocation (immediately unspeakable), provider-side
  // deletion/erasure with honest tombstones, and local rename (the
  // Voices API has no update method). Every mutation returns the
  // refreshed persona so Settings never renders stale lifecycle state.
  app.get('/api/persona/voice-design', (c) => {
    return c.json({ voices: listDesignedVoices({ agent: deps.moderatorAgent }) });
  });

  app.post('/api/persona/voice-design/:voiceId/revoke', (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    try {
      const outcome = revokeDesignedVoiceLifecycle({ agent: deps.moderatorAgent, sampleStore: deps.voiceSampleStore }, voiceId, 'owner');
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not revoke the designed voice consent'},500);
    }
  });

  app.delete('/api/persona/voice-design/:voiceId', async (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    const erase = c.req.query('erase') === 'true';
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const outcome = await deleteDesignedVoiceLifecycle(
        { agent: deps.moderatorAgent, tts: deps.voiceSynthesizer, sampleStore: deps.voiceSampleStore },
        voiceId,
        { by: 'owner', erase },
      );
      // A provider-delete failure is a successful local tombstone with
      // an honest pending state, not an HTTP error.
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not delete the designed voice'},500);
    } finally { voicePreviewPending = false; }
  });

  app.patch('/api/persona/voice-design/:voiceId', async (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 4096)); }
    catch (err) { return c.json({error:'Invalid rename request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('name' in body) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) {
      return c.json({error:'Invalid voice name'},400);
    }
    try {
      const outcome = renameDesignedVoiceLifecycle({ agent: deps.moderatorAgent }, voiceId, body.name.trim());
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not rename the designed voice'},500);
    }
  });

  // #258 slice 14: re-clone from retained encrypted samples (provider
  // re-creation or consent-recording refresh). Consent is re-checked
  // from the durable record; legacy non-retained voices, revoked
  // voices, and expired samples refuse typed before any provider call.
  app.post('/api/persona/voice-design/:voiceId/reclone', async (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    if (!deps.voiceSynthesizer?.available || !deps.voiceSynthesizer.cloneVoiceFromSamples) {
      return c.json({error:deps.voiceSynthesizer?.cloningUnavailableReason ?? deps.voiceSynthesizer?.unavailableReason ?? 'Voice cloning unavailable',code:'clone_unsupported'},503);
    }
    let body: unknown = {};
    const maxRecloneBody = Math.ceil(CLONE_CONSENT_MAX_BYTES * 4 / 3) + 8192;
    try {
      const text = await readRequestBodyTextWithCap(c.req.raw, maxRecloneBody);
      body = text.trim() ? JSON.parse(text) : {};
    } catch (err) { return c.json({error:'Invalid re-clone request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object') return c.json({error:'Invalid re-clone request'},400);
    const name = 'name' in body ? body.name : undefined;
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 120)) {
      return c.json({error:'Invalid voice name'},400);
    }
    const consentAudio = 'consentAudioBase64' in body ? decodeCloneSampleBase64(body.consentAudioBase64) : undefined;
    if ('consentAudioBase64' in body && !consentAudio) {
      return c.json({error:'consentAudioBase64 must be a base64 WAV consent recording',code:'sample_invalid'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const outcome = await recloneDesignedVoiceLifecycle(
        { agent: deps.moderatorAgent, tts: deps.voiceSynthesizer, sampleStore: deps.voiceSampleStore },
        voiceId,
        { by: 'owner', ...(name ? { name: name.trim() } : {}), ...(consentAudio ? { consentAudio } : {}) },
      );
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) {
        return c.json({error:error.message,code:error.code}, error.code === 'unowned_voice' ? 404 : error.code === 'sample_store_unavailable' || error.code === 'clone_unsupported' ? 503 : 400);
      }
      if (error instanceof VoiceCreationError && error.status === 429) {
        return c.json({error:'Google Cloud rejected voice re-cloning: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'},429);
      }
      return c.json({error:'Voice re-cloning could not be confirmed. Check Google Cloud access and stored voices before retrying.'},502);
    } finally { voicePreviewPending = false; }
  });

  // #258 slice 14: destroy retained samples only — the voice keeps
  // speaking, re-cloning stops being possible.
  app.delete('/api/persona/voice-design/:voiceId/samples', (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    try {
      const outcome = eraseRetainedSamplesLifecycle({ agent: deps.moderatorAgent, sampleStore: deps.voiceSampleStore }, voiceId);
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not erase the retained voice samples'},500);
    }
  });

  app.post('/api/persona/voice-design/ai', async (c) => {
    if (!deps.voiceDesignPlanner) return c.json({error:'AI voice design unavailable'},503);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw,8192)); }
    catch (err) { return c.json({error:'Invalid voice brief'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('description' in body) ||
      typeof body.description !== 'string' || !body.description.trim() || body.description.length > 1000) {
      return c.json({error:'Invalid voice brief'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const plan = await deps.voiceDesignPlanner(body.description.trim());
      return c.json(plan);
    } catch {
      return c.json({error:'Could not generate the voice prompt. Check Vertex AI access and try again.'},502);
    } finally { voicePreviewPending = false; }
  });

  app.put('/api/persona', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const updates = decodeAssistantSettings(body);
    if (!updates) return c.json({error:'Invalid assistant settings'},400);
    if (updates.persona?.claimGate !== undefined && !isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Verified dashboard owner session required to modify claim gate settings' }, 401);
    }
    if ((updates.persona?.businessLocations !== undefined || updates.persona?.shareableContactCards !== undefined) && !isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Verified dashboard owner session required to change shareable sources' }, 401);
    }
    if ((updates.persona?.consultBeforeReply !== undefined || updates.persona?.knowledgeMode !== undefined ||
         updates.persona?.customerKnowledgeSources !== undefined) && !isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Verified dashboard owner session required to change customer knowledge sharing' }, 401);
    }
    const current = deps.moderatorAgent.getPersona();
    if ((updates.persona?.minTypingDelayMs ?? current.minTypingDelayMs) > (updates.persona?.maxTypingDelayMs ?? current.maxTypingDelayMs)) return c.json({error:'Minimum response delay exceeds maximum'},400);
    const replyDelayError = replyDelayRangeError(
      updates.persona?.replyDelayMinSeconds ?? current.replyDelayMinSeconds ?? 0,
      updates.persona?.replyDelayMaxSeconds ?? current.replyDelayMaxSeconds ?? 0
    );
    if (replyDelayError) return c.json({error: replyDelayError},400);
    try {
      deps.moderatorAgent.updateSettings(updates);
    } catch (err) {
      return c.json({error: err instanceof Error ? err.message : 'Invalid assistant settings'},400);
    }
    return c.json({
      success: true,
      persona: deps.moderatorAgent.getPersona(),
      policy: deps.moderatorAgent.getPolicy(),
      personaConfigured: deps.moderatorAgent.isPersonaConfigured(),
      // #459: persona text edits land as drafts; the live text changes on publish.
      promptDraft: deps.moderatorAgent.getPromptDraftState()
    });
  });

  // Contact Dossier (Entity Memory & Commitments)
  app.get('/api/contacts/:chatId/dossier', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const dossier = deps.memoryStore.getDossier(chatId) ?? {
      chatId,
      name: chatId.split('@')[0],
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };
    return c.json({ dossier });
  });

  app.put('/api/contacts/:chatId/dossier', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const existing = deps.memoryStore.getDossier(chatId) ?? {
      chatId,
      name: body.name || chatId.split('@')[0],
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };

    const updated = {
      ...existing,
      ...body,
      chatId,
      updatedAt: Date.now()
    };
    // #625: an operator-supplied fact/commitment list replaces the records;
    // dropping them lets the store reconcile (kept provenance survives,
    // removed texts retract as operator edits, new texts become operator records).
    if (Array.isArray(body.facts)) delete updated.factRecords;
    if (Array.isArray(body.commitments)) delete updated.commitmentRecords;
    deps.memoryStore.saveDossier(updated);
    deps.sse.broadcast('dossier_updated', { chatId, dossier: updated });
    return c.json({ success: true, dossier: updated });
  });

  app.post('/api/contacts/:chatId/dossier/facts', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const fact = String(body.fact || '').trim();
    if (!fact) return c.json({ error: 'Fact is required' }, 400);

    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/contacts/:chatId/dossier/facts`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, fact },
      chatId,
      route: 'POST /api/contacts/:chatId/dossier/facts',
    }, async () => {
      deps.memoryStore.addFactToDossier(chatId, fact);
      const updated = deps.memoryStore.getDossier(chatId);
      deps.sse.broadcast('dossier_updated', { chatId, dossier: updated });
      return { status: 200, body: { success: true, dossier: updated } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/contacts/:chatId/dossier/commitments', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const commitment = String(body.commitment || '').trim();
    if (!commitment) return c.json({ error: 'Commitment is required' }, 400);

    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/contacts/:chatId/dossier/commitments`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, commitment },
      chatId,
      route: 'POST /api/contacts/:chatId/dossier/commitments',
    }, async () => {
      deps.memoryStore.addCommitmentToDossier(chatId, commitment);
      const updated = deps.memoryStore.getDossier(chatId);
      deps.sse.broadcast('dossier_updated', { chatId, dossier: updated });
      return { status: 200, body: { success: true, dossier: updated } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/contacts/:chatId/dossier/reextract', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    if (!deps.dossierReextraction) {
      return c.json({ error: 'Dossier re-extraction is not wired in this runtime' }, 503);
    }
    // Operator-triggered re-extraction over current stored truth (#625):
    // stale records resolve to reactivated/superseded/retracted.
    deps.dossierReextraction.requestReextraction(chatId);
    await deps.dossierReextraction.flush(chatId);
    const dossier = deps.memoryStore.getDossier(chatId);
    deps.sse.broadcast('dossier_updated', { chatId, dossier });
    return c.json({ success: true, dossier });
  });

  // Keep preview requests outside live conversations and customer history.
  app.post('/api/simulate', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000 ||
        (body.senderName !== undefined && (typeof body.senderName !== 'string' || body.senderName.length > 120))) {
      return c.json({ error: 'Enter a test message of up to 4,000 characters' }, 400);
    }

    const simulatedMsg: ChatMessage = {
      id: crypto.randomUUID(),
      chatId: `sim_${crypto.randomUUID()}@simulator.invalid`,
      sender: 'simulator_user',
      senderName: body.senderName?.trim() || 'عميل تجريبي',
      text: body.text.trim(),
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text'
    };

    const result = await deps.moderatorAgent.processInboundMessage(simulatedMsg, { dryRun: true });
    c.header('Cache-Control', 'no-store');
    return c.json({
      success: true,
      simulatedMessage: simulatedMsg,
      decision: result.decision,
      draftCreated: result.draftCreated,
      shouldSendImmediately: result.shouldSendImmediately
    });
  });

  // Sticker Studio conversion endpoint
  app.post('/api/media/sticker', async (c) => {
    // WA-017: reject oversized requests before JSON/base64 decoding allocates memory.
    const declaredLength = Number(c.req.header('content-length') ?? 0);
    if (declaredLength > MEDIA_LIMITS.maxStickerRequestBytes) {
      return c.json({ error: 'Sticker request exceeds maximum allowable size' }, 413);
    }
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.imageBase64 !== 'string' || !body.imageBase64.trim()) {
      return c.json({ error: 'imageBase64 is required' }, 400);
    }
    if (body.imageBase64.length > 15 * 1024 * 1024) {
      return c.json({ error: 'Image exceeds maximum allowable size (10MB)' }, 413);
    }

    try {
      const cleanBase64 = body.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
      const inputBuffer = Buffer.from(cleanBase64, 'base64');
      if (inputBuffer.length === 0) {
        return c.json({ error: 'Decoded image buffer is empty' }, 400);
      }
      // WA-017: decoded-size cap and magic-byte MIME validation; declared types are never trusted.
      if (inputBuffer.length > MEDIA_LIMITS.maxStickerDecodedBytes) {
        return c.json({ error: 'Decoded image exceeds maximum allowable size (10MB)' }, 413);
      }
      if (!sniffImageMime(inputBuffer)) {
        return c.json({ error: 'Unsupported image content: expected PNG, JPEG, GIF or WebP' }, 415);
      }

      if (!Bun.which('cwebp')) {
        return c.json({ error: 'cwebp utility is not installed on this server' }, 503);
      }

      const tempId = crypto.randomUUID();
      const inPath = join(tmpdir(), `wa_sticker_in_${tempId}`);
      const outPath = join(tmpdir(), `wa_sticker_out_${tempId}.webp`);

      try {
        await Bun.write(inPath, inputBuffer);

        const qualities = [75, 50, 30];

        // WA-017: bounded global media concurrency + subprocess deadline with kill/cleanup.
        const webpBuffer: Buffer | null = await sharedMediaLimiter.run(async () => {
          for (const q of qualities) {
            try {
              const proc = Bun.spawn(['cwebp', '-q', String(q), '-resize', '512', '512', inPath, '-o', outPath], {
                stdout: 'ignore',
                stderr: 'ignore',
                env: buildSpawnEnv(process.env)
              });
              const killTimer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch { /* already exited */ }
              }, MEDIA_LIMITS.stickerSubprocessTimeoutMs);
              let exitCode: number;
              try {
                exitCode = await proc.exited;
              } finally {
                clearTimeout(killTimer);
              }
              if (exitCode === 0) {
                const file = Bun.file(outPath);
                if (file.size > 0 && file.size <= 101888) {
                  return Buffer.from(await file.arrayBuffer());
                } else if (file.size > 101888 && q === qualities[qualities.length - 1]) {
                  return Buffer.from(await file.arrayBuffer());
                }
              }
            } catch (spawnErr) {
              logEvent('warn', 'sticker_cwebp_failed', { error: describeErrorDetail(spawnErr) });
              return null;
            }
          }
          return null;
        });

        if (!webpBuffer) {
          return c.json({ error: 'Failed to convert image to WhatsApp WebP sticker' }, 500);
        }

        if (webpBuffer.length > 101888) {
          return c.json({ error: `Generated sticker size (${webpBuffer.length} bytes) exceeds WhatsApp 100 KB limit (101,888 bytes)` }, 422);
        }

        return c.json({
          success: true,
          bytes: webpBuffer.length,
          stickerBase64: webpBuffer.toString('base64'),
          mimeType: 'image/webp'
        });
      } finally {
        try {
          unlinkSync(inPath);
        } catch (err: unknown) {
          const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
          if (code !== 'ENOENT') {
            logEvent('warn', 'sticker_temp_cleanup_failed', { file: 'input', error: describeErrorDetail(err) });
          }
        }
        try {
          unlinkSync(outPath);
        } catch (err: unknown) {
          const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
          if (code !== 'ENOENT') {
            logEvent('warn', 'sticker_temp_cleanup_failed', { file: 'output', error: describeErrorDetail(err) });
          }
        }
      }
    } catch (err: unknown) {
      return c.json({ error: `Sticker processing failed: ${err instanceof Error ? err.message : String(err)}` }, 500);
    }
  });

  // Real-Time Server-Sent Events (SSE)
  app.get('/api/events', (c) => {
    // WA-019: refuse new streams once the broadcaster is at capacity.
    if (deps.sse.streamClientCount >= deps.sse.maxStreamClients) {
      return c.json({ error: 'Too many SSE clients connected' }, 503);
    }
    return streamSSE(c, async (stream) => {
      let pingInterval: ReturnType<typeof setInterval> | undefined;
      const stopPing = () => {
        if (pingInterval) {
          clearInterval(pingInterval);
          pingInterval = undefined;
        }
      };
      let resolveEndStream: (() => void) | undefined;
      const streamEnded = new Promise<void>((resolve) => {
        resolveEndStream = resolve;
      });
      let unsubscribe: (() => void) | null = null;
      const finish = () => {
        stopPing();
        unsubscribe?.();
        resolveEndStream?.();
      };
      // Broadcast writes are serialized and awaited per subscriber behind a
      // bounded queue; a slow client is disconnected so it reconnects and
      // resyncs from the authoritative snapshot instead of growing RAM.
      // #213: events carry `id`, so a reconnecting EventSource sends
      // Last-Event-ID and gets the gap replayed (or `resync_required` when
      // the gap is gone, and the client reloads its snapshot).
      unsubscribe = deps.sse.subscribeStream(
        async (msg) => {
          await stream.writeSSE({
            event: msg.event,
            data: JSON.stringify(msg.data),
            ...(msg.id ? { id: msg.id } : {}),
          });
        },
        {
          onDisconnect: () => {
            finish();
          },
          prelude: [{ event: 'connected', data: { timestamp: Date.now(), lastEventId: deps.sse.lastEventId } }],
          lastEventId: c.req.header('last-event-id') ?? c.req.query('lastEventId'),
        }
      );
      if (!unsubscribe) {
        // Lost a capacity race; ending here lets streamSSE close the stream.
        resolveEndStream?.();
        return;
      }

      // Keep alive interval; never leave more than one ping write pending.
      let pingInFlight = false;
      pingInterval = setInterval(() => {
        if (pingInFlight) return;
        pingInFlight = true;
        void stream
          .writeSSE({ event: 'ping', data: '{}' })
          .catch(() => {
            finish();
          })
          .finally(() => {
            pingInFlight = false;
          });
      }, deps.sseHeartbeatMs ?? SSE_KEEP_ALIVE_MS);

      stream.onAbort(() => {
        finish();
      });

      // Stay open until the client aborts or the broadcaster disconnects us;
      // the callback then returns and streamSSE closes the stream.
      await streamEnded;
    });
  });

  // Funnel Engine Routes (Scatter-Gather & Hedged Dispatches)
  // #446: /api/funnel/ is exempt from the owner-session middleware
  // because dispatch is a machine API keyed by the funnel API key, so
  // every funnel route authorizes explicitly here: owner session,
  // local-owner mode, or a valid funnel key. Read routes used to be
  // public and exposed target URLs and header names.
  const funnelAuthorized = (c: Context): boolean => {
    if (!funnelEngine) return false;
    if (isAppOwnerSession(app, c) || isAppLocalOwner(app)) return true;
    const authHeader = c.req.header('authorization') || c.req.header('x-api-key');
    const token = authHeader?.replace(/^Bearer\s+/i, '').trim();
    return funnelEngine.registry.validateKey(token);
  };
  // Reads additionally follow the rest of /api in open-local mode (no
  // dashboard token: the server is loopback-bound and every route is
  // local-only), so the cockpit's local contracts keep working.
  // Mutations and dispatch always require owner or key.
  const funnelReadAuthorized = (c: Context): boolean =>
    isAppOpenLocal(app) || funnelAuthorized(c);
  const FUNNEL_MAX_METHOD_BODY_BYTES = 64 * 1024;
  const FUNNEL_MAX_DISPATCH_BODY_BYTES = 256 * 1024;

  app.get('/api/funnel/methods', (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelReadAuthorized(c)) {
      return c.json({ error: 'Unauthorized: funnel owner session or API key required' }, 401);
    }
    // Authenticated route: still never expose per-target credentials.
    const rawMethods = funnelEngine.registry.listMethods();
    const methods = [];
    for (const m of rawMethods) {
      const safeTargets = [];
      for (const t of m.targets ?? []) {
        const { authHeader, headers, ...safe } = t;
        safeTargets.push({
          ...safe,
          hasAuthHeader: Boolean(authHeader),
          headerNames: Object.keys(headers ?? {})
        });
      }
      methods.push({ ...m, targets: safeTargets });
    }
    return c.json({ methods });
  });

  app.post('/api/funnel/methods', async (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized: Invalid funnel API key' }, 401);
    }
    if (funnelDeclaredBodyTooLarge(c, FUNNEL_MAX_METHOD_BODY_BYTES)) {
      return c.json({ error: 'Method configuration exceeds maximum allowable size' }, 413);
    }
    const { tooLarge: methodTooLarge, body } = await readFunnelJson(c, FUNNEL_MAX_METHOD_BODY_BYTES);
    if (methodTooLarge) {
      return c.json({ error: 'Method configuration exceeds maximum allowable size' }, 413);
    }
    if (!body || typeof body.method !== 'string' || !body.method) {
      return c.json({ error: 'Invalid method configuration' }, 400);
    }
    try {
      // parseFunnelMethodConfig + registerMethod validate the full
      // shape and every target URL at runtime (#446).
      funnelEngine.registry.registerMethod(parseFunnelMethodConfig(body));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid method configuration' }, 400);
    }
    return c.json({ status: 'registered', method: body.method });
  });

  app.delete('/api/funnel/methods/:method', (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized: Invalid funnel API key' }, 401);
    }
    const method = c.req.param('method');
    const removed = funnelEngine.registry.unregisterMethod(method);
    if (!removed) {
      return c.json({ error: `Unknown funnel method '${method}'` }, 404);
    }
    return c.json({ status: 'unregistered', method });
  });

  app.post('/api/funnel/dispatch', async (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized: Invalid funnel API key' }, 401);
    }
    if (funnelDeclaredBodyTooLarge(c, FUNNEL_MAX_DISPATCH_BODY_BYTES)) {
      return c.json({ error: 'Dispatch payload exceeds maximum allowable size' }, 413);
    }
    const { tooLarge: dispatchTooLarge, body: parsedBody } = await readFunnelJson(c, FUNNEL_MAX_DISPATCH_BODY_BYTES);
    if (dispatchTooLarge) {
      return c.json({ error: 'Dispatch payload exceeds maximum allowable size' }, 413);
    }
    const body = parsedBody ?? {};
    if (typeof body.method !== 'string' || !body.method) {
      return c.json({ error: 'Missing method parameter' }, 400);
    }
    const receipt = await funnelEngine.dispatch({
      method: body.method,
      payload: isRecordValue(body.payload) ? body.payload : undefined,
      queryParams: stringRecordValue(body.queryParams),
      headers: stringRecordValue(body.headers),
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined
    });
    return c.json(receipt);
  });

  app.get('/api/funnel/stats', (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelReadAuthorized(c)) {
      return c.json({ error: 'Unauthorized: funnel owner session or API key required' }, 401);
    }
    return c.json({
      circuitBreakers: funnelEngine.getCircuitBreakerStats(),
      activeMethodsCount: funnelEngine.registry.listMethods().length
    });
  });

  app.post('/api/funnel/circuit-breaker/reset', async (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const body = await c.req.json().catch(() => ({}));
    if (!body.targetId) {
      return c.json({ error: 'Missing targetId' }, 400);
    }
    const reset = funnelEngine.resetCircuitBreaker(body.targetId);
    return c.json({ success: reset, targetId: body.targetId });
  });

  // Contact Memory Routes
  app.get('/api/contacts/:jid/memories', (c) => {
    const jid = c.req.param('jid');
    const memories = deps.memoryStore.getContactMemories('default', jid);
    return c.json({ memories });
  });

  app.post('/api/contacts/:jid/memories', async (c) => {
    const jid = c.req.param('jid');
    const body = await c.req.json().catch(() => ({}));
    const manager = new UserMemoryManager(deps.memoryStore.getSqliteStore());

    const commandText = body.command || `Remember that ${body.content || ''}`;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/contacts/:jid/memories`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { jid, commandText: String(commandText) },
      chatId: jid,
      route: 'POST /api/contacts/:jid/memories',
    }, async () => {
      const result = await manager.handleCommand('default', jid, commandText);
      // A credential rejection is re-screened on retry, never replayed.
      return result.status === 'rejected_credential'
        ? { status: 422, body: result, store: false }
        : { status: 200, body: result };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/contacts/:jid/memories/:id', (c) => {
    const jid = c.req.param('jid');
    const memoryId = c.req.param('id');
    const success = deps.memoryStore.deleteContactMemory('default', jid, memoryId);
    return c.json({ success });
  });

  // Adaptive Conversation Style Routes
  app.get('/api/chats/:jid/style', (c) => {
    const jid = c.req.param('jid');
    const style = deps.memoryStore.getChatStyle(jid) || 'casual';
    return c.json({ style });
  });

  app.post('/api/chats/:jid/style', async (c) => {
    const jid = c.req.param('jid');
    const body: unknown = await c.req.json().catch(() => ({}));
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Invalid style payload' }, 400);
    }
    const value = 'style' in body ? body.style : undefined;
    const style = value === undefined ? 'casual' : value;
    if (style !== 'professional' && style !== 'casual' && style !== 'playful' && style !== 'assertive' && style !== 'empathetic') {
      return c.json({ error: 'Unsupported conversation style' }, 400);
    }
    deps.memoryStore.setChatStyle(jid, style);
    return c.json({ success: true, style });
  });

  // OpenReview GitHub App Webhook Endpoint
  app.post('/api/webhooks/github', async (c) => {
    // verifySignature verifies x-hub-signature-256 HMAC
    return handleGitHubWebhook(c);
  });

  // --- Workspace & Data Lifecycle Management ---

  app.get('/api/workspace/stats', (c) => {
    const stats = deps.memoryStore.getStorageStats();
    const wsState = deps.whatsappClient?.getState();
    return c.json({
      ...stats,
      connectionState: wsState?.state ?? null,
      connectedUser: wsState?.connectedUser ?? null,
      transportMode: deps.transportMode ?? 'baileys'
    });
  });

  app.post('/api/workspace/clean', (c) => {
    const cleanResult = cleanWorkspaceData(getWorkspaceDataDir());
    deps.memoryStore.checkpointAndVacuum();
    return c.json({
      success: cleanResult.success,
      freedBytes: cleanResult.freedBytes,
      cleanedItems: cleanResult.cleanedItems
    });
  });

  app.post('/api/workspace/reset', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const target = String(body?.target || 'all');

    if (target === 'all') {
      await deps.whatsappClient?.disconnect(true);
      const resetResult = deps.memoryStore.resetAll();
      deps.dualMemoryManager?.resetLearning();
      const cleanResult = cleanWorkspaceData(getWorkspaceDataDir());
      deps.sse.broadcast('workspace_reset', { target: 'all' });
      return c.json({
        success: true,
        target: 'all',
        clearedTables: resetResult.clearedTables,
        freedBytes: cleanResult.freedBytes
      });
    }

    if (target === 'session') {
      await deps.whatsappClient?.disconnect(true);
      deps.sse.broadcast('workspace_reset', { target: 'session' });
      return c.json({ success: true, target: 'session' });
    }

    if (target === 'chats') {
      try {
        const result = deps.memoryStore.clearAllChats();
        deps.sse.broadcast('workspace_reset', { target: 'chats' });
        deps.sse.broadcast('chat_updated', {});
        return c.json({ success: true, target: 'chats', details: result });
      } catch (error) {
        if (error instanceof ConversationWorkPendingError) return c.json({ error: error.message }, 409);
        throw error;
      }
    }

    if (target === 'drafts') {
      const deleted = deps.memoryStore.clearAllDrafts();
      deps.sse.broadcast('workspace_reset', { target: 'drafts' });
      deps.sse.broadcast('draft_updated', {});
      return c.json({ success: true, target: 'drafts', deleted });
    }

    if (target === 'memories') {
      const result = deps.memoryStore.clearAllMemories();
      deps.sse.broadcast('workspace_reset', { target: 'memories' });
      return c.json({ success: true, target: 'memories', details: result });
    }

    if (target === 'learning') {
      deps.dualMemoryManager?.resetLearning();
      const result = deps.memoryStore.clearAllLearning();
      deps.sse.broadcast('workspace_reset', { target: 'learning' });
      return c.json({ success: true, target: 'learning', details: result });
    }

    if (target === 'cache') {
      const cleanResult = cleanWorkspaceData(getWorkspaceDataDir());
      deps.memoryStore.checkpointAndVacuum();
      return c.json({ success: true, target: 'cache', freedBytes: cleanResult.freedBytes });
    }

    return c.json({ error: `Unknown reset target '${target}'. Allowed: all, session, chats, drafts, memories, learning, cache` }, 400);
  });

  const broadcastStore = typeof deps.memoryStore?.getBroadcastStore === 'function'
    ? deps.memoryStore.getBroadcastStore()
    : undefined;
  if (broadcastStore) {
    const broadcastOrchestrator = deps.broadcastOrchestrator ?? new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore: deps.memoryStore,
      composer: new BroadcastComposer(),
      verification,
      whatsappClient: deps.whatsappClient,
      templateStore: deps.memoryStore.getMetaTemplateStore(),
      voiceSynthesizer: deps.voiceSynthesizer,
      voiceName: (chatId) => selectVoiceProfile(deps.moderatorAgent.getPersona(), chatId),
      defaultTransport: deps.transportMode,
      publish: (event, data) => deps.sse.broadcast(event, data),
    });
    registerBroadcastRoutes(app, { store: broadcastStore, orchestrator: broadcastOrchestrator });
  }

  // #320 backfill: owner-triggered historical claim-trace pairing (dry-run default).
  if (deps.memoryStore) {
    registerClaimBackfillRoutes(app, { memoryStore: deps.memoryStore });
  }
  if (deps.statusService) {
    registerStatusRoutes(app, { service: deps.statusService });
  }

  const crmStore = typeof deps.memoryStore?.getCrmStore === 'function'
    ? deps.memoryStore.getCrmStore()
    : undefined;
  if (crmStore) {
    registerCrmRoutes(app, {
      crmStore,
      memoryStore: deps.memoryStore,
      sse: deps.sse,
      getDelivery,
      idempotency,
      ownerScope,
      // #458 slice 3: owner stage moves feed flywheel stage accounting.
      onStageTransition: deps.flywheel
        ? (input) => deps.flywheel?.store.recordTurnEvent({
          brandId: deps.flywheel?.brandId ?? 'default', kind: 'stage_transition', ...input,
        })

        : undefined,
      contactDirectory: deps.contactDirectory,
      brandId: deps.brandId,
      canonicalizeJid: deps.whatsappClient?.canonicalizeJid
        ? (jid) => deps.whatsappClient?.canonicalizeJid(jid) ?? jid
        : undefined,
      verification,
      labelSync: deps.labelSync,
      attribution: deps.crmAttribution,
    });
  }

  // #493: operator surface for onWhatsApp verification (stats, verdicts, recheck).
  registerVerificationRoutes(app, { verification });
  // #504: Chatwoot bridge operator surfaces + reply-back webhook.
  if (deps.chatwootBridge && typeof deps.memoryStore?.getChatwootStore === 'function') {
    registerChatwootRoutes(app, {
      bridge: deps.chatwootBridge,
      store: deps.memoryStore.getChatwootStore(),
      isOwner: isVerifiedDashboardOwner,
    });
  }

  const usageLedger = deps.usageLedger ?? new AiUsageLedger();
  const trafficRadar = deps.trafficRadar ?? new AiTrafficRadar();
  app.use('/start*', async (c, next) => {
    trafficRadar.inspectRequest(c.req.raw);
    await next();
    return undefined;
  });
  app.use('/lp/*', async (c, next) => {
    trafficRadar.inspectRequest(c.req.raw);
    await next();
    return undefined;
  });
  registerOpsSecurityRoutes(app, {
    memoryStore: deps.memoryStore,
    usageLedger,
    trafficRadar,
    isOwnerSession: (c) => !dashboardToken.trim() || isAppOwnerSession(app, c),
    fastDecisionRunner: deps.moderatorAgent.getFastDecisionRunner(),
  });
  registerControlPlaneRoutes(app, {
    runBrake: deps.runBrake ?? new AutonomousRunBrake('default'),
    budgetPolicies: deps.budgetPolicies ?? new BudgetPolicyStore(),
    decisionQueues: deps.decisionQueues ?? new DecisionQueueStore(),
    safeguardAudits: deps.safeguardAudits ?? new ToolSafeguardAuditLedger(),
    secretProposals: deps.secretProposals ?? new SecretProposalStore(),
    isOwnerSession: (c) => !dashboardToken.trim() || isAppOwnerSession(app, c),
  });
  if (deps.founderTools ?? process.env.FOUNDER_TOOLS_ENABLED === '1') registerFounderRoutes(app);
  if (deps.flywheel) registerFlywheelRoutes(app, {
    ...deps.flywheel,
    // #458 slice 3: route-quality cost joins the usage ledger's per-model totals.
    costByModel: () => usageLedger.summary().byModel,
  });
  registerFablePatchRoutes(app, {
    moderatorAgent: deps.moderatorAgent,
    dualMemoryManager: deps.dualMemoryManager,
    salesPipeline: deps.salesPipeline ?? deps.capabilities?.salesPipeline,
    dataDir: getWorkspaceDataDir(),
    fablePatchPlanner: deps.fablePatchPlanner,
  });

  const mcpDeps: Omit<McpHttpRouteDeps, 'isAuthorized'> = {
    memoryStore: deps.memoryStore,
    whatsappClient: deps.whatsappClient,
    moderatorAgent: deps.moderatorAgent,
    audioTranscriber: deps.audioTranscriber,
    voiceSynthesizer: deps.voiceSynthesizer,
    voiceSampleStore: deps.voiceSampleStore,
    voiceDesignPlanner: deps.voiceDesignPlanner,
    funnelEngine,
    sendIntents: delivery,
    groupAdmin: deps.groupAdmin,
    mcpClientManager: deps.mcpClientManager,
    usageLedger,
    trafficRadar,
    dualMemoryManager: deps.dualMemoryManager,
    reflectionWorker: deps.reflectionWorker,
    reflectionEngine: deps.reflectionEngine,
    flywheelStore: deps.flywheel?.store,
    flywheelBrandId: deps.flywheel?.brandId,
    flywheelApply: deps.flywheel?.apply,
    rsiLedger: deps.rsiLedger,
    rsiOrchestrator: deps.rsiOrchestrator,
    jepaWorldModel: deps.jepaWorldModel,
    broadcastOrchestrator: deps.broadcastOrchestrator,
    statusService: deps.statusService,
    ownerAgenda: deps.ownerAgenda,
    ceoSettings: deps.ceoSettings,
    capabilities: deps.capabilities,
    diagnostics: deps.diagnostics,
    mediaRetrieval: deps.mediaRetrieval,
    sse: deps.sse,
    historyBackfill: deps.historyBackfill,
    transportMode: deps.transportMode,
    contactDirectory: deps.contactDirectory,
    brandId: deps.brandId,
    labelSync: deps.labelSync,
    runtimeProfile: deps.runtimeProfile,
    capabilityMatrix: deps.capabilityMatrix,
    dataDir: getWorkspaceDataDir(),
  };
  registerMcpHttpRoute(app, { ...mcpDeps, isAuthorized: (c) => !dashboardToken.trim() || isAppOwnerSession(app, c) });
  // The attach credential grants only core owner reads. Existing read-only annotations
  // also cover model calls, arbitrary SQL and administrative data; they are not grants.
  // #200: an owner who opted into writes gets the two delivery tools as well; everything else stays read-only.
  const attachHandler = (write: boolean) => createMcpHttpHandler({
    ...mcpDeps,
    readOnly: !write,
    runtimeAttached: true,
    allowedTools: runtimeAttachAllowedTools(write),
  });
  const attachReadHandler = attachHandler(false);
  const attachWriteHandler = attachHandler(true);
  deps.registerRuntimeReadMcp?.((request, write) => (write ? attachWriteHandler : attachReadHandler)(request));

  // Proactive Intelligence & Commitment Tracker API
  app.get('/api/proactive/overview', (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    return c.json(deps.proactiveCoordinator.getOverview());
  });

  app.post('/api/proactive/sweep', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const result = await deps.proactiveCoordinator.runSweep();
    return c.json({ success: true, ...result, overview: deps.proactiveCoordinator.getOverview() });
  });

  app.post('/api/proactive/opportunities/:id/action', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const action = body?.action;
    if (action !== 'draft' && action !== 'dismiss' && action !== 'convert' && action !== 'opt_out') {
      return c.json({ error: 'Invalid opportunity action' }, 400);
    }
    const res = deps.proactiveCoordinator.actOnOpportunity(c.req.param('id'), action);
    return res.ok ? c.json({ success: true, opportunity: res.opportunity }) : c.json({ error: 'Not found' }, 404);
  });

  app.put('/api/proactive/playbooks/:kind', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const kind = c.req.param('kind');
    if (!isOpportunityKind(kind)) {
      return c.json({ error: 'Invalid playbook kind' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    if (!isPlaybookMode(body?.mode)) {
      return c.json({ error: 'Invalid playbook mode' }, 400);
    }
    const weeklyCap = typeof body?.weeklyCap === 'number' ? body.weeklyCap : undefined;
    const config = deps.proactiveCoordinator.setPlaybookMode(kind, body.mode, weeklyCap);
    return c.json({ success: true, config });
  });

  app.post('/api/proactive/commitments/:id/fulfill', (c) => {
    if (!deps.proactiveIntelligenceStore) {
      return c.json({ error: 'Proactive intelligence store not enabled' }, 503);
    }
    const fulfilled = deps.proactiveIntelligenceStore.fulfillCommitment(c.req.param('id'));
    return fulfilled ? c.json({ success: true }) : c.json({ error: 'Commitment not found or already closed' }, 404);
  });

  app.post('/api/proactive/knowledge-gaps/:id/:decision{approve|dismiss}', (c) => {
    if (!deps.proactiveIntelligenceStore) {
      return c.json({ error: 'Proactive intelligence store not enabled' }, 503);
    }
    const decision = c.req.param('decision') === 'approve' ? 'approved' : 'dismissed';
    const ok = deps.proactiveIntelligenceStore.resolveKnowledgeGap(c.req.param('id'), decision);
    return ok ? c.json({ success: true, status: decision }) : c.json({ error: 'Knowledge gap not found' }, 404);
  });

  app.post('/api/proactive/brief/send', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const language = body?.language === 'en' ? 'en' : 'ar';
    const result = await deps.proactiveCoordinator.sendMorningBrief(language);
    return c.json({ success: true, ...result });
  });

  return app;
}
