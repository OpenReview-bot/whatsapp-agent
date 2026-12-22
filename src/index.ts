import { serveStatic } from 'hono/bun';
import { compress } from 'hono/compress';
import { createCapabilities, registerCapabilityRoutes } from './agent/capabilities-api';
import type { SalesFollowUpContactResolver } from './sales/follow-up-routing';
import { runInboundAutomations, runPollAutomations } from './crm/inbound-automations';
import { isRecord } from './domain/sqlite-values';
import { classifySendState, shouldStandDown, summarizeAutomationDispatches } from './agent/automation-standdown';
import type { AutomationReplyDispatch } from './domain/types';
import { AgentTurnCoordinator } from './agent/turn-coordinator';
import { createInboundPlanner } from './agent/inbound-planner';
import { ProductionParticipantAuthorization } from './agent/team-coordinator/production-participant-authorization';
import { ProductionTeamCoordinatorHost } from './agent/team-coordinator/production-host';
import { assertAttachAllowed } from './runtime-mode';
import { createProductionTeamDeliveryVerifier } from './agent/team-coordinator/live-delivery';
import { createTeamRuntimeFactsPort } from './agent/team-coordinator/runtime-facts';
import type { TeamDeliveryVerifier } from './agent/team-coordinator/delivery';
import { createProductionDraftMount, resolveDraftZone } from './agent/team-coordinator/production-draft';
import { DraftAssigneeAssignments } from './agent/team-coordinator/draft-assignee-assignments';
import type { ProductionHostState } from './server/team-coordinator-host-routes';
import { ShadowMetaIngress, validateShadowMetaSetup, type ShadowMetaSetup } from './agent/team-coordinator/shadow-ingress';
import { CeoExecutiveSettingsStore } from './agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler, retireDelegatedLeadDossiers } from './agent/team-coordinator/executive/ceo-command-handler';
import { ConflictMediator } from './agent/team-coordinator/executive/conflict-mediator';
import { FollowUpAutopilot } from './agent/team-coordinator/executive/followup-autopilot';
import { TeamConsensusEngine } from './agent/team-coordinator/executive/team-consensus-engine';
import { RadarAlertEngine } from './sales/radar-alerts';
import { createExecutiveSenders } from './agent/team-coordinator/executive/executive-sender';
import { createExecutiveTeamRoute, ExecutiveTeamBridge, ExecutiveTeamSendError } from './agent/team-coordinator/executive/team-bridge';
import type { TeamCoordinatorApprovalRoutes } from './server/team-coordinator-approval-routes';
import { ProactiveEngagementScheduler, type ProactiveEligibility, type ProactiveTemplateIntentCommand } from './agent/proactive-scheduler';
import { ProactiveIntelligenceStore, deterministicOpportunityId } from './agent/proactive-intelligence-store';
import { createDefaultProactiveEligibility } from './agent/proactive-detectors';
import { ProactiveCoordinator } from './agent/proactive-coordinator';
import { BroadcastComposer } from './agent/broadcast-composer';
import { BroadcastOrchestrator } from './agent/broadcast-orchestrator';
import { registerBroadcastTools } from './agent/broadcast-tools';
import { registerStatusTools } from './agent/status-tools';
import { registerOperationalHarnessTools, registerShareableSourceTools } from './agent/harness-tools';
import { registerContextHarnessTools } from './agent/context-harness-tools';
import type { FollowUpTrigger } from './agent/follow-ups';
import { AudioTranscriber } from './ai/audio-transcriber';
import type { LlmProvider } from './ai/providers/llm-provider';
import { createLlmProvider, resolveGeminiProviderConfig } from './ai/provider-config';
import { createWebSearchProvider } from './ai/providers/web-search';
import { ModeratorAgent, STRICT_PERSONA_LOCK_HIERARCHY } from './ai/moderator-agent';
import { DossierReextractionService } from './domain/dossier-reextract';
import { applyReplyCorrection } from './domain/reply-correction';
import { selectVoiceProfile } from './ai/voice-synthesizer';
import { createTranscriptionProvider, createTtsProviderFromEnv } from './ai/providers/speech';
import { withDesignedVoiceUsageAudit } from './ai/designed-voice-lifecycle';
import { createVoiceSampleStoreFromEnv } from './ai/voice-sample-store';
import { createHostDraftProvider } from './ai/providers/vertex-draft-host';
import { BurstAccumulator, type FusedBurst } from './domain/burst-accumulator';
import { InboundJobLedger, type MetaInboundProvenance, type MetaReplyContext } from './domain/inbound-job-ledger';
import { deliverBubbles } from './domain/bubble-delivery';
import type { OwnerAgenda } from './agenda/owner-agenda';
import {
  AGENDA_TEMPLATE_WORKFLOW_ID, verifyAgendaTemplateAuthorization as verifyAgendaOfferTemplateAuthorization,
  type AgendaDeliveryOutcome, type AgendaOutboundMessage,
} from './agenda/message-delivery';
import { RecipientBindingChangedError } from './identity/contact-directory';
import type { DecisionResult } from './agent/turn-coordinator';
import { planReplyBubbles } from './domain/reply-pacing';
import { pacingDelays, planPacing, sampleReplyDelayMs, PRESENCE_DEFERRAL_CAP_MS } from './domain/pacing-plan';
import { PresenceTracker } from './domain/presence-tracker';
import type { PacingRecord, SendIntentInput } from './domain/send-ledger';
import { MemoryStore } from './domain/memory-store';
import { resolveDataDir, resolveDataPath } from './domain/data-dir';
import { SendIntentService, type VerifiedTemplateAuthorization } from './domain/send-intent-service';
import { quietHoursFromEnv } from './domain/quiet-hours';
import { meterProvider } from './ai/metered-provider';
import type { BudgetAgentId } from './ai/budget-policy-store';
import { LiveShareService } from './domain/live-share-service';
import { ChatwootBridge } from './integrations/chatwoot/chatwoot-bridge';
import { chatwootEnvConfig } from './integrations/chatwoot/chatwoot-types';
import { admitMedia, mediaOutboxDir, prepareMediaForSend, resolveMediaRoots, writeOutboxFile } from './media/media-store';
import { sharedAudioPrep } from './media/audio-prep';
import { BAILEYS_ACCOUNT_KEY, OutboundGate, outboundPolicyFromPersona } from './domain/outbound-budget';
import { campaignReplyRatesFor } from './domain/broadcast-store';
import { createOutboundPauseAlerter } from './domain/outbound-pause-alert';
import { createWhatsAppVerificationService, type WhatsAppVerificationService } from './domain/whatsapp-verification';
import { WebhookReplayService } from './domain/webhook-archive';
import { classifyFailure } from './domain/failure-classification';
import type { SendIntent } from './domain/send-ledger';
import { validateInteractivePayload } from './domain/interactive-message';
import { validatePollPayload } from './domain/poll-message';
import { mapPollVoteHashes } from './domain/poll-vote-crypto';
import { renderContactSummary, renderLocationSummary, type LiveLocationUpdate } from './domain/location-contact-message';
import { resolveSharePayload, shareSourceMetadata } from './domain/shareable-sources';
import { DiagnosticsCore } from './observability/diagnostics-core';
import { HumanRateLimiter } from './domain/rate-limiter';
import type { ChatMessage } from './domain/types';
import { createApiServer, type ApiDependencies } from './server/api';
import { FlywheelApplyService } from './flywheel/apply';
import { FlywheelStore } from './flywheel/flywheel-store';
import { createLabLessonGate } from './flywheel/lesson-gate';
import { FlywheelWorker, buildJudgeTurns, resolveOpenHandoffs } from './flywheel/worker';
import { resolveActiveRouterPreferences } from './flywheel/router-preferences';
import { PromptVersionStore } from './prompts/prompt-versions';
import { createGeminiJudgeModel } from './flywheel/gemini-judge-model';
import { resolveFlywheelSettings } from './flywheel/types';
import { planVoiceDesign } from './ai/voice-design-planner';
import { planFablePatch } from './ai/fable-patch-planner';
import { SSEBroadcaster } from './server/sse';
import {
  mapBaileysPairingState, mapBaileysReceipt, mapHistoryCoverageUpdated, mapInteractiveSelection, mapMessageDeleted, mapMessageEdited, mapReplyCorrectionFlagged,
  mapMetaStatusEvent, mapMetaTemplateEvent, mapOutboundBudgetEvent, mapPollClosed, mapPollVoted, mapMessageReaction, mapMessageSent,
  type CatalogEmission, type CatalogSource,
} from './domain/event-catalog';
import { HistoryBackfillService } from './domain/history-backfill';
import { CallHandler } from './agent/call-handler';
import { GroupAdminService } from './agent/group-admin-service';
import { CALL_FALLBACK_DEFAULT_COOLDOWN_MINUTES, CALL_FALLBACK_DEFAULT_TEXT } from './domain/assistant-settings';
import { assertSafeDashboardBind } from './server/dashboard-auth';
import { assertTrustedProxyRequiresToken } from './server/host-pinning';
import { WhatsAppSocketClient, type WhatsAppPollVoteEvent, type WhatsAppSocketOptions } from './transport/whatsapp-socket';
import { BaileysLabelRegistry } from './transport/label-events';
import { LabelSyncService } from './crm/label-sync-service';
import { describeEgressProxy, resolveEgressProxyConfig } from './transport/egress-proxy';
import { MuteWatchdog } from './transport/mute-watchdog';
import { isWhatsAppServiceChat } from './transport/service-chats';
import { MetaCloudApi, MetaCloudMediaError, type MetaCloudApiConfig, type MetaCloudWebhookEvent, type MetaCloudDeliverySource } from './transport/meta-cloud-api';
import { metaInboundMediaMessage } from './transport/meta-inbound-media';
import { fetchGuardedImage, fetchGuardedStatusVideo, sharedMediaLimiter } from './agent/media-bounds';
import { createLinkPreviewResolver } from './agent/link-preview';
import { MediaRetrievalService, resolveMediaReferenceSecret } from './agent/media-retrieval';
import { MediaRetrievalError } from './domain/media-descriptor';
import { Readable } from 'node:stream';
import { StatusService } from './agent/status-service';
import { supportsFeature, transportCapabilities } from './transport/capabilities';
import { registerMetaCloudWebhookRoutes } from './server/meta-cloud-routes';
import { ContactIdentityDirectory } from './identity/contact-directory';
import { createDefaultFunnelEngine } from './funnel/default-engine';
import { DualMemoryManager } from './domain/learning-memory';
import { ReflectionEngine } from './ai/reflection-engine';
import { RsiLedger } from './domain/rsi-ledger';
import { JepaWorldModel } from './ai/jepa-world-model';
import { RsiCycleOrchestrator } from './ai/rsi-loop';
import { resolveRuntimeProfile, capabilityMatrix } from './runtime-profile';
import { ReflectionWorker } from './agent/reflection-worker';
import { PostgresLearningStore } from './persistence/postgres/learning-store';
import { DataDirectoryUse } from './persistence/data-directory-use';
import { resolveLearningMirror } from './persistence/learning-mirror-config';
import { resolveRuntimeDatastore } from './persistence/postgres/runtime-selection';
import { RetentionScheduler } from './persistence/retention-sweep';
import { isAbsolute, join } from 'node:path';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { GroupChimeInGate, effectiveGroupPolicy } from './agent/group-chime-in-gate';
import { describeBurst, describeError, describeErrorDetail, hashChatId, logEvent } from './observability/safe-log';
import { renderInteractiveFallbackText, toNativeChoiceReceipt, type InteractiveSelection } from './domain/interactive-message';
import { isBookingSelectionId } from './domain/booking-lane';
import { AttributionStore, agentVisibleOrigin, bindFunnelRef, campaignRevenue, captureFunnelClick, captureMetaReferral, captureOrganic, createConversionSenderRouter, createGraphLeadFetcher, createOptOutSuppressionChecker, effectiveWindows, flushConversions, googleSenderFromEnv, metaSenderFromEnv, platformWindowsFromEnv, processLeadAdsWebhook, syncConversions } from './attribution';
import type { CtwaAttribution } from './crm/compliance-guard';
import { defaultLifecycle } from './server/lifecycle';
import { bootWithRuntimeAttach, readRuntimeAttachConfig, type RuntimeReadMcpHandler } from './server/runtime-attach';
import { McpClientManager } from './mcp/client-manager';
import { DATA_DIRECTORIES, dataFilePath, DATA_FILES } from './persistence/sqlite/data-files';
import { resolveAccountBinding } from './accounts/account-binding';
import { releasePairingLease } from './accounts/pairing-gate';

/** #504: the bridge-facing update shape of a live message's payload. */
function liveUpdateOf(msg: ChatMessage): LiveLocationUpdate | undefined {
  const live = msg.liveLocation;
  if (!live) return undefined;
  return {
    latitude: live.latitude, longitude: live.longitude, sequenceNumber: live.sequenceNumber,
    ...(live.caption ? { caption: live.caption } : {}),
    ...(live.accuracyInMeters !== undefined ? { accuracyInMeters: live.accuracyInMeters } : {}),
    ...(live.speedInMps !== undefined ? { speedInMps: live.speedInMps } : {}),
    ...(live.timeOffsetSeconds !== undefined ? { timeOffsetSeconds: live.timeOffsetSeconds } : {}),
    ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
    ...(live.endedAt !== undefined ? { final: true } : {}),
  };
}

// #461: optional public origin for absolutizing waitlist claim links in
// WhatsApp offer messages; linear validation, https only, no path/query.
function publicBookingBaseUrl(): string | null {
  const raw = process.env.WA_PUBLIC_BOOKING_BASE_URL?.trim();
  if (!raw || raw.length > 200 || !raw.startsWith('https://')) return null;
  const originHost = raw.slice('https://'.length).replace(/\/$/, '');
  if (!originHost || originHost.includes('/') || originHost.includes('?') ||
      originHost.includes('#') || originHost.includes('@')) return null;
  for (let i = 0; i < originHost.length; i++) {
    const ch = originHost.charAt(i);
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
      ch === '.' || ch === '-' || ch === ':';
    if (!ok) return null;
  }
  return `https://${originHost}`;
}

export async function createFableWhatsAppAgent(options: {
  port?: number;
  dataDir?: string;
  autoConnect?: boolean;
  registerRuntimeReadMcp?: (handler: RuntimeReadMcpHandler) => void;
  baileys?: Pick<Extract<WhatsAppSocketOptions,{socketFactory:unknown}>,'socketFactory'|'authStateFactory'|'versionProvider'>;
  capabilityToken?: string;
  dashboardToken?: string;
  metaAttributionBrandId?: string;
  funnelAttributionBrandId?: string;
  ownerAgendaEnabled?: boolean;
  /** #442: bind host pinned alongside loopback/configured hosts. Defaults to HOST env. */
  bindHost?: string;
  capabilityAutopilotBrandId?: string;
  /**
   * #416: how many autopilot replies one conversation may get before a human takes over.
   * 0 (the default) turns the cap off. Global config, not a per-brand column.
   */
  maxAutopilotRepliesPerConversation?: number;
  /** #294: apply the customer-state trajectory floor in the sales turn path. Off by default. */
  salesCustomerStateFloor?: boolean;
  capabilityModel?: LlmProvider;
  transport?: 'baileys' | 'meta-cloud';
  /** #217: the shared account registry directory; unset keeps today's single-account runtime. */
  accountRegistryDir?: string;
  /** #217: the registered account this process runs as; needs accountRegistryDir. */
  accountId?: string;
  /** WA-023: explicit runtime profile. Defaults to FULL (current behavior). */
  runtimeProfile?: string;
  metaCloud?: { config: MetaCloudApiConfig; fetch?: typeof fetch; now?: () => number };
  plannerEnv?: Readonly<Record<string, string | undefined>>;
  /** Programmatic fixture only. No environment-controlled or production activation. */
  teamCoordinatorShadow?: ShadowMetaSetup;
  /** Explicit trusted host composition. No default project, owner, grant or effect authority is manufactured. */
  teamCoordinatorHost?: Pick<ApiDependencies,'teamCoordinatorDigest'|'teamCoordinatorContext'|'teamCoordinatorMetadata'|'teamCoordinatorRoster'|'teamCoordinatorProjects'|'teamCoordinatorApproval'|'teamCoordinatorApprovalPreview'|'teamCoordinatorMutation'|'teamCoordinatorEnrollment'|'teamCoordinatorGrants'|'teamCoordinatorDraft'|'teamCoordinatorLibraries'>;
  /** Trusted owner/business data source. No proactive sends when absent. */
  proactiveEligibility?: (trigger: FollowUpTrigger, now: number) => Promise<ProactiveEligibility>;
} = {}) {
  // Fail before constructing a SQLite store if a partial PostgreSQL cutover was requested.
  resolveRuntimeDatastore();
  const port = options.port ?? Number(process.env.PORT || 3000);
  const dataDir = resolveDataDir(options.dataDir);
  const transportMode = options.transport ?? process.env.WHATSAPP_TRANSPORT ?? 'baileys';
  if (transportMode !== 'baileys' && transportMode !== 'meta-cloud') {
    throw new Error('Unsupported WhatsApp transport mode');
  }
  const runtimeProfile = resolveRuntimeProfile(options.runtimeProfile);
  const brandId = options.capabilityAutopilotBrandId ?? process.env.AGENT_AUTOPILOT_BRAND_ID;
  const metaConfig = options.metaCloud?.config ?? {
    graphVersion: process.env.META_CLOUD_GRAPH_VERSION ?? '',
    phoneNumberId: process.env.META_CLOUD_PHONE_NUMBER_ID ?? '',
    businessAccountId: process.env.META_CLOUD_BUSINESS_ACCOUNT_ID ?? '',
    accessToken: process.env.META_CLOUD_ACCESS_TOKEN ?? '',
    appSecret: process.env.META_CLOUD_APP_SECRET ?? '',
    webhookVerifyToken: process.env.META_CLOUD_VERIFY_TOKEN ?? ''
  };
  if (transportMode === 'meta-cloud' && (!brandId ||
      !metaConfig.graphVersion || !metaConfig.phoneNumberId || !metaConfig.businessAccountId ||
      !metaConfig.accessToken || !metaConfig.appSecret || !metaConfig.webhookVerifyToken)) {
    throw new Error('Meta Cloud transport requires a configured brand and complete account credentials');
  }
  // #494: the egress proxy scopes Baileys socket egress only. Meta Cloud
  // is server-to-server HTTPS to graph.facebook.com with its own
  // credential handling; a proxy set in meta-cloud mode is unused, and
  // saying so beats silently ignoring an operator's egress expectation.
  if (transportMode === 'meta-cloud' && process.env.WA_EGRESS_PROXY_URL?.trim()) {
    logEvent('warn', 'whatsapp_egress_proxy_unused_meta_cloud');
  }

  // #217: with a registry configured, this process runs as exactly one active registered account
  // that owns this data and session directory; startup stops with a typed reason otherwise.
  const accountBinding = resolveAccountBinding({
    registryDir: options.accountRegistryDir ?? process.env.WA_ACCOUNT_REGISTRY_DIR,
    accountId: options.accountId ?? process.env.WA_ACCOUNT_ID,
    dataDir,
    sessionDir: join(dataDir, DATA_DIRECTORIES.session.dir),
    transport: transportMode,
  });
  if (accountBinding.account) logEvent('info', 'account_bound', { accountId: accountBinding.account.id, transport: accountBinding.account.transport });

  if (options.teamCoordinatorShadow) validateShadowMetaSetup(options.teamCoordinatorShadow, {
    mode: transportMode, profile: runtimeProfile.name, brandId, providerPhoneNumberId: metaConfig.phoneNumberId,
    isolatedDataDir: options.dataDir !== undefined && isAbsolute(dataDir), transportInjected: options.metaCloud?.fetch !== undefined,
    autoConnectOff: options.autoConnect === false,
  });

  logEvent('info', 'runtime_initializing');

  const sse = new SSEBroadcaster();
  // #249: held from the first store open for the runtime's life, so a restore or a contact erasure
  // waits for it to stop.
  const dataDirectoryUse = DataDirectoryUse.share(dataDir);
  const memoryStore = new MemoryStore({ dataDir, brandId });
  // #492: catalog fanout — the outbox enqueue is the single emission point;
  // SSE parity broadcasts the identical envelope under the catalog name.
  memoryStore.getCrmStore().onCatalogEvent = (envelope) => sse.broadcast(envelope.event, envelope);
  const emitCatalog = (emission: CatalogEmission, source: CatalogSource): void => {
    try {
      memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: emission.event, error: describeError(err) });
    }
  };
  const diagnostics = new DiagnosticsCore();
  // WA-AUDIT-01/#258: one factory decides the LLM provider (LLM_PROVIDER) and
  // its credential (GEMINI_PROVIDER) for server, CLI and MCP. An unknown
  // LLM_PROVIDER fails closed here, before any store opens for traffic.
  resolveGeminiProviderConfig(process.env);
  const llmProvider = createLlmProvider(process.env);
  logEvent('info', 'llm_provider_selected', { provider: llmProvider.id });
  // #215: durable usage ledger and budget store, shared by every agent. Each agent below calls
  // models through a metered provider, so its calls are admitted against the workspace, account
  // and its own agent budget, and its usage is recorded under its own id.
  const promptUsageLedger = memoryStore.getUsageLedger();
  const budgetPolicies = memoryStore.getBudgetPolicyStore();
  const budgetWorkspaceId = options.capabilityAutopilotBrandId ?? process.env.AGENT_AUTOPILOT_BRAND_ID ?? 'default';
  const meteredProvider = (agentId: BudgetAgentId) => meterProvider(llmProvider, {
    agentId, workspaceId: budgetWorkspaceId, ledger: promptUsageLedger, budgets: budgetPolicies,
  });
  // #258 slice 3: voice replies run through the TTS capability slot — the
  // Google synthesizer on its credential route, or an honest unavailable
  // slot the API surfaces as 503 with the reason. Slice 7: TTS_PROVIDER
  // may select the OpenAI-compatible speech endpoint instead; the slot
  // builder is the one construction path every root shares.
  // #258 slice 10: every synthesis path (replies, broadcasts, previews,
  // capability tools) records designed-voice usage through one wrapper;
  // the agent reference resolves lazily because the agent is built below.
  const moderatorAgentHolder: { agent?: ModeratorAgent } = {};
  const rawVoiceSynthesizer = runtimeProfile.voiceEnabled ? createTtsProviderFromEnv(process.env) : undefined;
  const voiceSynthesizer = rawVoiceSynthesizer
    ? withDesignedVoiceUsageAudit(rawVoiceSynthesizer, { recordDesignedVoiceUse: (id) => moderatorAgentHolder.agent?.recordDesignedVoiceUse(id) })
    : undefined;
  // #258 slice 14: encrypted voice-sample store for opt-in retention
  // and re-cloning. Without WA_VOICE_SAMPLE_KEY it stays unavailable
  // and retention refuses typed; cloning itself is unaffected.
  const voiceSampleStore = createVoiceSampleStoreFromEnv(process.env, dataDir);
  const transcriptionSlot = createTranscriptionProvider(llmProvider);
  logEvent('info', 'speech_slots_selected', { transcription: transcriptionSlot.id, transcriptionAvailable: transcriptionSlot.available, tts: voiceSynthesizer?.id ?? 'disabled', ttsAvailable: voiceSynthesizer?.available ?? false });
  // #258 slice 4: the objective-draft slot follows the provider selection —
  // pinned single-shot drafting when the provider can honor it, an honest
  // unavailable slot otherwise. Slice 6: an explicitly configured Vertex
  // REST mount (VERTEX_DRAFT_*) takes the slot instead; the host supplier
  // mints its access tokens and invalid explicit configuration fails closed.
  const draftSlot = createHostDraftProvider({ provider: llmProvider });
  logEvent('info', 'draft_slot_selected', { draft: draftSlot.id, draftAvailable: draftSlot.available, draftModel: draftSlot.modelId ?? 'none', draftMount: draftSlot.mount?.implementation ?? 'unavailable', draftTokenSource: draftSlot.mount?.tokenSource ?? 'none' });
  const recipientDirectory = transportMode === 'meta-cloud'
    ? new ContactIdentityDirectory({
      dbPath: dataFilePath('contactIdentity', dataDir)
    })
    : undefined;
  let proactiveScheduler: ProactiveEngagementScheduler | undefined;
  const directoryContactId = (directoryBrandId: string, jid: string): string | undefined => {
    try {
      const alias = recipientDirectory?.resolve({ brandId: directoryBrandId, jid });
      return alias?.kind === 'direct' ? alias.contactId : undefined;
    } catch {
      return undefined;
    }
  };
  // Sales follow-ups are only recorded where the proactive scheduler can deliver them.
  const resolveFollowUpContact: SalesFollowUpContactResolver = (salesBrandId, chatId) => {
    if (!proactiveScheduler || !recipientDirectory || salesBrandId !== brandId) return { unavailable: 'proactive_delivery_off' };
    const contactId = directoryContactId(salesBrandId, chatId);
    return contactId ? { contactId } : { unavailable: 'unknown_contact' };
  };
  const attributionPath = dataFilePath('attribution', dataDir);
  const captureAttribution = transportMode === 'meta-cloud' && Boolean(brandId) &&
    (options.metaAttributionBrandId ?? process.env.WA_META_ATTRIBUTION_BRAND_ID) === brandId;
  // #463 slice b: funnel capture is transport-independent — a Google click that
  // lands on /lp/* reaches the chat over Baileys as often as over Meta Cloud.
  // The brand opts in once; the Meta brand id doubles as the funnel opt-in
  // unless WA_FUNNEL_ATTRIBUTION_BRAND_ID names the brand explicitly.
  const funnelCaptureBrandId = brandId &&
    (options.funnelAttributionBrandId ?? process.env.WA_FUNNEL_ATTRIBUTION_BRAND_ID ??
      options.metaAttributionBrandId ?? process.env.WA_META_ATTRIBUTION_BRAND_ID) === brandId
    ? brandId : undefined;
  const attributionStore = captureAttribution || funnelCaptureBrandId ||
    (attributionPath !== ':memory:' && existsSync(attributionPath))
    ? new AttributionStore({ dbPath: attributionPath }) : undefined;
  const pruneAttribution = () => {
    try { attributionStore?.pruneExpired(); }
    catch { logEvent('warn', 'attribution_retention_failed'); }
  };
  pruneAttribution();
  const attributionTimer = attributionStore ? setInterval(pruneAttribution, 6 * 60 * 60_000) : undefined;
  attributionTimer?.unref();
  const capabilities = createCapabilities(dataDir, options.capabilityModel ?? meteredProvider('capabilities'), {
    resolveFollowUpContact,
    directoryContactId,
    // #294: off unless the owner turns it on; the reading is recomputed from stored messages.
    customerStateFloor: options.salesCustomerStateFloor ?? process.env.AGENT_SALES_CUSTOMER_STATE_FLOOR === '1',
    customerTurns: (chatId, beforeTimestamp) => memoryStore.getMessages(chatId, 20, beforeTimestamp - 1)
      .filter((m) => !m.isFromMe && m.text.trim().length > 0)
      .map((m) => ({ id: m.id, text: m.text, at: m.timestamp })),
    // #497: the polls.results tool reads the durable poll store.
    pollResults: (chatId, pollMessageId) => memoryStore.getPollStore().getResults(chatId, pollMessageId),
    pollList: (chatId, limit) => memoryStore.getPollStore().listPolls(chatId, limit),
    tts: voiceSynthesizer
  });
  // #463: keep the conversion ledger current for the brand this runtime captures attribution
  // for, then deliver what is due. Each platform's sender exists only when the owner's
  // ad-account values are configured; the router defers a platform without one (or one the
  // owner disabled in settings) instead of killing its conversions, and a repeat sync cannot
  // enqueue one twice. The owner's settings are read per tick, so a rules change in the
  // dashboard takes effect on the next sync without a restart.
  const metaConversionSender = metaSenderFromEnv(process.env);
  const googleConversionSender = googleSenderFromEnv(process.env);
  const conversionSender = createConversionSenderRouter({
    meta: metaConversionSender,
    google: googleConversionSender,
    isEnabled: (platform) => !attributionStore || !brandId
      || attributionStore.getAttributionSettings(brandId).sendersEnabled[platform],
  });
  // #463: a conversion never leaves for a contact who opted out, and never on a click older
  // than its platform window. The verdict reads the two opt-out records that already exist -
  // broadcast opt-outs by chat, follow-up opt-outs by brand and contact (asked under both the
  // chat id and its directory contact id) - and a record that cannot answer defers the send
  // instead of clearing it.
  const conversionSuppression = createOptOutSuppressionChecker({
    isBroadcastOptedOut: (chatId) => memoryStore.getBroadcastStore().isOptedOut(chatId),
    isFollowUpOptedOut: (optOutBrandId, contactId) => capabilities.followups.isOptedOut(optOutBrandId, contactId),
    resolveContactId: directoryContactId,
  });
  const conversionWindows = platformWindowsFromEnv(process.env);
  const conversionSyncTimer = attributionStore && brandId
    ? setInterval(() => {
        void (async () => {
          const settings = attributionStore.getAttributionSettings(brandId);
          const windows = effectiveWindows(settings, conversionWindows);
          try {
            syncConversions(attributionStore, capabilities.salesPipeline.listPipeline(brandId, 500), settings.stageEvents, {
              suppression: conversionSuppression,
              windows,
            });
          } catch (error) {
            logEvent('warn', 'attribution_conversion_sync_failed', { error: describeError(error) });
            return;
          }
          try {
            const flushed = await flushConversions(attributionStore, conversionSender, Date.now(), 25, {
              suppression: conversionSuppression,
              windows,
            });
            if (flushed.sent || flushed.failed || flushed.dead || flushed.suppressed || flushed.expired || flushed.deferred) {
              logEvent('info', 'attribution_conversions_flushed', { ...flushed });
            }
          } catch (error) {
            logEvent('warn', 'attribution_conversion_flush_failed', { error: describeError(error) });
          }
        })();
      }, 15 * 60_000)
    : undefined;
  conversionSyncTimer?.unref();

  const audioTranscriber = new AudioTranscriber(llmProvider);
  const rateLimiter = new HumanRateLimiter();

  // WA-009: the Postgres learning mirror activates only through the explicit resolver.
  // SQLite stays authoritative; a mirror construction failure is degraded, never silent.
  const mirrorResolution = resolveLearningMirror();
  const learningMirror: { enabled: boolean; reason: string; degraded?: string } = {
    enabled: mirrorResolution.mode === 'mirror',
    reason: mirrorResolution.reason
  };
  let postgresLearningStore: PostgresLearningStore | undefined;
  if (mirrorResolution.mode === 'mirror' && mirrorResolution.databaseUrl) {
    try {
      postgresLearningStore = new PostgresLearningStore({ databaseUrl: mirrorResolution.databaseUrl });
    } catch (err: unknown) {
      learningMirror.degraded = err instanceof Error ? err.message : String(err);
      logEvent('warn', 'learning_mirror_degraded', { error: describeErrorDetail(err) });
    }
  }

  const learningBrandId = options.capabilityAutopilotBrandId ?? process.env.AGENT_AUTOPILOT_BRAND_ID ?? 'default';
  const dualMemoryManager = new DualMemoryManager({
    storageDir: dataDir === ':memory:' ? resolveDataPath(DATA_DIRECTORIES.learning.dir) : join(dataDir, DATA_DIRECTORIES.learning.dir),
    persistenceStore: postgresLearningStore,
    sqliteStore: postgresLearningStore ? undefined : memoryStore.getSqliteStore(),
    persistSqlite: !postgresLearningStore,
    brandId: learningBrandId
  });
  await dualMemoryManager.hydrateFromPersistence();

  // #261: JEPA and the RSI loop are lab modules, built only when the profile
  // enables them; the moderator, proactive coordinator and reflection engine
  // already run without them.
  const rsiLedger = runtimeProfile.labJepaWorldModel || runtimeProfile.labRsiLoop
    ? new RsiLedger({ dbPath: dataFilePath('rsiLedger', dataDir) })
    : undefined;
  const proactiveIntelligenceStore = new ProactiveIntelligenceStore({
    dbPath: dataFilePath('proactiveIntelligence', dataDir)
  });
  const jepaWorldModel = runtimeProfile.labJepaWorldModel && rsiLedger
    ? new JepaWorldModel({ initialWeights: rsiLedger.loadWorldWeights(learningBrandId) })
    : undefined;
  const rsiOrchestrator = runtimeProfile.labRsiLoop && jepaWorldModel && rsiLedger
    ? new RsiCycleOrchestrator({ worldModel: jepaWorldModel, memoryManager: dualMemoryManager, ledger: rsiLedger })
    : undefined;

  // WA-023: reflection owns a periodic sweep timer; construct it only when the profile
  // enables the capability so CORE_MINIMAL boots with no reflection timers or workers.
  let reflectionEngine: ReflectionEngine | undefined;
  let reflectionWorker: ReflectionWorker | undefined;
  // #458: live flywheel judge — offline verdicts + proposals on completed
  // turns, riding the reflection sweep. Settings read the owner persona at
  // run time, so the provider is a lazy closure over moderatorAgent below.
  let flywheelStore: FlywheelStore | undefined;
  let flywheelWorker: FlywheelWorker | undefined;
  let flywheelApply: FlywheelApplyService | undefined;
  let flywheelPromptVersions: PromptVersionStore | undefined;
  const moderatorAgentRef: { current?: ModeratorAgent } = {};
  if (runtimeProfile.reflectionEnabled) {
    reflectionEngine = new ReflectionEngine(meteredProvider('reflection'), dualMemoryManager, {
      rsiOrchestrator,
      brandId: learningBrandId
    });
    flywheelStore = new FlywheelStore();
    capabilities.knowledge.setObservationSink((observation) => flywheelStore?.recordRetrievalObservation(observation));
    // #458 slice 2: owner-gated apply. Prompt lessons publish tenant
    // versions through the #570 store; the lab gate replays critical
    // fixtures under the candidate persona before any pointer moves.
    flywheelPromptVersions = new PromptVersionStore();
    flywheelApply = new FlywheelApplyService({
      store: flywheelStore,
      brandId: learningBrandId,
      promptVersions: flywheelPromptVersions,
      workbook: dualMemoryManager,
      knowledge: capabilities.knowledge,
      persona: () => {
        const persona = moderatorAgentRef.current?.getPersona();
        return { systemPrompt: persona?.systemPrompt ?? '', rules: persona?.rules ?? [] };
      },
      gate: createLabLessonGate(),
      emitCatalog: (emission) => emitCatalog(emission, 'crm'),
    });
    flywheelWorker = new FlywheelWorker({
      store: flywheelStore,
      brandId: learningBrandId,
      settings: () => resolveFlywheelSettings(moderatorAgentRef.current?.getPersona()),
      model: createGeminiJudgeModel(meteredProvider('flywheel_judge')),
      emitCatalog: (emission) => emitCatalog(emission, 'crm'),
      evaluateLessons: () => flywheelApply?.evaluateLessons(),
      // #458 slice 3: handoff outcomes resolve from later chat activity.
      resolveHandoffs: () => {
        if (flywheelStore) {
          resolveOpenHandoffs({
            store: flywheelStore, memoryStore, brandId: learningBrandId,
            emitCatalog: (emission) => emitCatalog(emission, 'crm'),
          });
        }
      },
    });
    reflectionWorker = new ReflectionWorker({
      memoryStore,
      memoryManager: dualMemoryManager,
      reflectionEngine,
      persistenceStore: postgresLearningStore,
      brandId: learningBrandId,
      idleThresholdMs: 15 * 60 * 1000, // 15 mins cold thread threshold
      flywheelRun: async () => {
        await flywheelWorker?.runOnce(buildJudgeTurns({
          memoryStore,
          customers: capabilities.customers,
          brandId: learningBrandId,
          flywheelStore,
        }));
      },
    });
    reflectionWorker.startPeriodicSweep(60_000);
  }

  const mcpClientManager = new McpClientManager({ brandId: learningBrandId });
  await mcpClientManager.initialize();


  const moderatorAgent = new ModeratorAgent(llmProvider, memoryStore, {
    requirePersonaSetup: true,
    dualMemoryManager,
    worldModel: jepaWorldModel,
    mcpClientManager,
    toolRegistry: capabilities.registry,
    knowledge: capabilities.knowledge,
    intelligenceStore: proactiveIntelligenceStore,
    brandId: learningBrandId,
    // #459: persona text lives in immutable versions; turns pin published versions.
    promptVersions: capabilities.promptVersions,
    usageLedger: promptUsageLedger,
    budgetPolicies,
    promptGateContext: () => ({
      providerConfigured: llmProvider.isConfigured?.() ?? true,
      channelConnected: Boolean(metaClient) || whatsappClient?.getState().state === 'connected',
    }),
    // #458 slice 3: route accounting, grounding traces, handoff/stage
    // producers, and owner-approved router tier preferences.
    flywheel: flywheelStore ? {
      onRouteDecision: (record) => flywheelStore?.recordRouteDecision(record),
      onGroundingTrace: (trace) => flywheelStore?.recordGroundingTrace(trace),
      onHandoff: (input) => {
        flywheelStore?.recordTurnEvent({ brandId: learningBrandId, kind: 'handoff_started', ...input });
        emitCatalog({ event: 'flywheel.handoff_recorded', data: { reason: input.reason } }, 'crm');
      },
      onStageTransition: (input) => flywheelStore?.recordTurnEvent({ brandId: learningBrandId, kind: 'stage_transition', ...input }),
      routerPreferences: () => resolveActiveRouterPreferences(
        (flywheelStore?.listLessons({ brandId: learningBrandId, state: 'active' }) ?? [])
          .flatMap((lesson) => (lesson.routerPreference ? [lesson.routerPreference] : [])),
      ),
      activeLessonIds: () => (flywheelStore?.listLessons({ brandId: learningBrandId, state: 'active' }) ?? []).map((lesson) => lesson.id),
      promptVersionId: () => capabilities.promptVersions?.pointedVersion(learningBrandId, 'tenant')?.id ?? flywheelPromptVersions?.pointedVersion(learningBrandId, 'tenant')?.id,
    } : undefined,
    // #463: origin reaches the moderator only when the brand opted in via
    // attribution settings; the resolver re-checks the opt-in per turn.
    attributionOriginForChat: attributionStore && brandId ? (chatId) => {
      if (!attributionStore.getAttributionSettings(brandId).agentOriginEnabled) return undefined;
      const origin = attributionStore.getOrigin(brandId, chatId);
      return origin ? agentVisibleOrigin(origin) : undefined;
    } : undefined
  });
  moderatorAgentHolder.agent = moderatorAgent;

  moderatorAgentRef.current = moderatorAgent;

  capabilities.salesAgent?.setGroundingSettingsProvider(() => moderatorAgent.getPersona());

  // #625: dossier facts re-extract after a source message is edited/deleted
  // (#495). The service stales/retracts synchronously and re-runs extraction
  // over corrected text through the moderator's extraction machinery.
  const dossierReextraction = new DossierReextractionService({
    memoryStore,
    extract: (input) => moderatorAgent.extractDossierFacts(input),
    emitCatalog: (emission) => emitCatalog(emission, 'crm'),
    broadcast: (event, data) => sse.broadcast(event, data),
  });

  // One unified model: whatever the owner picks in Settings answers customers, the team and the CEO.
  llmProvider.setUnifiedModel(() => moderatorAgent.getPersona().model);

  const inboundPlanner = createInboundPlanner({
    planner: capabilities.planner,
    registry: capabilities.registry,
    dataDir,
    brandId,
    env: options.plannerEnv ?? process.env,
    // #447: held customer-lane writes surface as owner preview drafts.
    memoryStore
  });

  let whatsappClient: WhatsAppSocketClient | undefined;
  let labelSync: LabelSyncService | undefined;
  const deferredServices: {
    sendIntents?: SendIntentService;
    broadcastOrchestrator?: BroadcastOrchestrator;
    callHandler?: CallHandler;
    groupAdmin?: GroupAdminService;
    // #257: assigned once the send service is composed; transport/inbound
    // closures above that point read it lazily.
    outboundGate?: OutboundGate;
    verification?: WhatsAppVerificationService;
    statusService?: StatusService;
    labelSync?: LabelSyncService;
    /** #504 final: set after bridge construction; send staging reads it. */
    chatwootBridge?: ChatwootBridge;
  } = {};

  const ceoSettings = new CeoExecutiveSettingsStore(dataDir);
  // #254: executive messages carry logical IDs, so the S01 ledger sends each one once.
  // #260 slice 3: on Meta Cloud a chat whose follow-up the owner linked to a project task is
  // governed by the team fence. Until the bridge is wired below, a linked chat refuses every
  // executive send instead of taking the old path; unlinked chats and Baileys are unchanged.
  const teamGovernedChat = (chatId: string) => transportMode === 'meta-cloud' && ceoSettings.listActiveLinkedThreads(chatId).length > 0;
  let executiveTeamRoute: ReturnType<typeof createExecutiveTeamRoute> | undefined = transportMode === 'meta-cloud'
    ? async (chatId) => {
      if (teamGovernedChat(chatId)) throw new ExecutiveTeamSendError('team_unavailable');
      return false;
    }
    : undefined;
  const executiveSenders = createExecutiveSenders({
    getService: () => deferredServices.sendIntents,
    getLedger: () => memoryStore.getSendLedger(),
    policyRevision: () => moderatorAgent.getPolicy().version,
    teamRoute: () => executiveTeamRoute,
  });
  const sendExecutiveText = executiveSenders.sendText;
  const conflictMediator = new ConflictMediator({
    store: ceoSettings,
    memoryStore,
    provider: meteredProvider('team'),
    sendDirectMessage: sendExecutiveText,
    publishSse: (event, data) => sse.broadcast(event, data),
  });
  // #465 remainder: radar hits route to the CEO through the autopilot tick.
  // Activity reads timestamps only; delivery rides the executive sender's
  // logical-id ledger; catalog emission fans out to webhooks and SSE.
  const radarAlerts = new RadarAlertEngine({
    pipeline: capabilities.salesPipeline,
    recentChatActivity: (chatId) => {
      const messages = memoryStore.getMessages(chatId, 20);
      return {
        customerAt: messages.filter((m) => !m.isFromMe).map((m) => m.timestamp),
        ownerAt: messages.filter((m) => m.isFromMe).map((m) => m.timestamp)
      };
    },
    deliverCeoAlert: sendExecutiveText,
    emitCatalog: (emission) => emitCatalog(emission, 'crm')
  });
  // #296: consensus escalations reach the CEO through the executive sender; without a CEO
  // phone the notice stays pending in the proposal row instead of dropping silently.
  const consensusEngine = new TeamConsensusEngine({
    dbPath: dataFilePath('teamConsensus', dataDir),
    notifyCeo: async (notice) => {
      const { ceoPhone } = ceoSettings.getSettings();
      if (!ceoPhone) throw new Error('CEO phone is not configured');
      await sendExecutiveText(`${ceoPhone}@s.whatsapp.net`, notice.text, notice.logicalId);
    },
    emitCatalog: (emission) => emitCatalog(emission, 'crm'),
  });
  const followUpAutopilot = new FollowUpAutopilot({
    store: ceoSettings,
    memoryStore,
    teamGovernedChat,
    consensusDeadlines: { sweep: (nowMs) => consensusEngine.sweepDeadlines(nowMs) },
    sendDirectMessage: sendExecutiveText,
    publishSse: (event, data) => sse.broadcast(event, data),
    // #304 remainder: task escalations fan out through the catalog outbox.
    emitCatalog: (emission) => emitCatalog(emission, 'crm'),
    resumeMediations: () => conflictMediator.resumeDueWaits(),
    radarAlerts: {
      evaluate: (nowMs, ctx) => radarAlerts.evaluate(nowMs, ctx),
      digestData: (windowStart, nowMs) => radarAlerts.digestData(windowStart, nowMs)
    },
  });
  if (options.autoConnect !== false) {
    followUpAutopilot.start();
  }
  const ceoCommand = new CeoCommandHandler({
    store: ceoSettings,
    memoryStore,
    provider: meteredProvider('team'),
    sendDirectMessage: sendExecutiveText,
    sendDirectVoiceMessage: executiveSenders.sendVoice,
    publishSse: (event, data) => sse.broadcast(event, data),
    conflictMediator,
    assistantName: () => moderatorAgent.getPersona().name,
    teamGovernedChat,
  });
  try {
    const retiredLeadDossiers = retireDelegatedLeadDossiers({ store: ceoSettings, memoryStore });
    if (retiredLeadDossiers > 0) logEvent('info', 'executive_lead_dossiers_retired', { count: retiredLeadDossiers });
  } catch (err: unknown) {
    // A best-effort cleanup never stops the agent from starting.
    logEvent('warn', 'executive_lead_dossier_cleanup_failed', { error: describeError(err) });
  }

  const coordinator = new AgentTurnCoordinator({
    moderator: moderatorAgent,
    memory: memoryStore,
    operator: capabilities.operator,
    planner: inboundPlanner,
    salesAgent: capabilities.salesAgent,
    ceoCommand,
    brandId,
    enabled: process.env.AGENT_CAPABILITIES_AUTOPILOT === '1' || Boolean(options.capabilityAutopilotBrandId),
    autopilotReplyCap: resolveAutopilotReplyCap(options)
  });

  let participantAuthorization: ProductionParticipantAuthorization | undefined;
  // #260 slice 3: the Meta Cloud number as a WhatsApp jid, read from the phone health endpoint at
  // start. Team consent messages (TC-ID / TC-CONSENT / TC-REVOKE) are accepted only while it is known.
  let metaReceivingAccount: string | undefined;
  const TEAM_PROVIDER_COMMAND = /^TC-(?:ID|CONSENT|REVOKE)(?:\s|$)/;
  // Track newly observed chats so CRM 'new_contact' automations fire on their first burst.
  const newContactChats = new Set<string>();

  // Burst Accumulator: fuses multi-line rapid messages before calling Gemini
  const webhookReplayRef: { current?: WebhookReplayService } = {};
  // #496: live customer typing state (Baileys presence), consulted by the
  // burst accumulator and the send path; never persisted.
  const presenceTracker = new PresenceTracker();
  const customerTyping = (chatId: string): boolean =>
    moderatorAgent.getPersona().presenceAwareTurnTaking !== false &&
    presenceTracker.isTyping(chatId, Date.now());
  const burstAccumulator = new BurstAccumulator({
    windowMs: 2000,
    maxBurstMessages: 6,
    typingProbe: customerTyping,
    onBurst: async (burst: FusedBurst) => {
      const fusedMsg: ChatMessage = {
        id: burst.lastMessageId,
        chatId: burst.chatId,
        sender: burst.sender,
        senderName: burst.senderName,
        text: burst.fusedText,
        timestamp: burst.timestamp,
        isFromMe: false,
        type: 'text',
        replyToId: burst.replyToId,
        quotedMessage: burst.quotedMessage,
        ...(burst.interactiveSelection ? { interactiveSelection: burst.interactiveSelection } : {})
      };

      logEvent('info', 'burst_fused', describeBurst(fusedMsg));

      // #331: admission-time read receipts. The burst is admitted for agent
      // processing, so the customer's message is marked read now — not only
      // when a reply happens to go out. Human-mode chats stay unmarked (the
      // owner has not seen them), and the job ledger makes the mark
      // idempotent across recovery re-drives. Failures never block the turn.
      let admissionReadMarkedAt: number | undefined;
      {
        const persona = moderatorAgent.getPersona();
        const mode = memoryStore.getChat(fusedMsg.chatId)?.agentMode;
        if (persona.readReceipts !== false && (mode === 'autopilot' || mode === 'copilot')) {
          const jobs = memoryStore.getInboundJobLedger();
          const jobId = InboundJobLedger.jobIdFor(fusedMsg.chatId, fusedMsg.id);
          admissionReadMarkedAt = jobs.readMarkedAt(jobId);
          if (admissionReadMarkedAt === undefined) {
            try {
              const marked = metaClient
                ? await metaClient.markRead(fusedMsg.id)
                : whatsappClient ? await whatsappClient.markRead(fusedMsg.chatId, fusedMsg.id) : false;
              if (marked) {
                admissionReadMarkedAt = Date.now();
                jobs.markReadMarked(jobId, admissionReadMarkedAt);
              }
            } catch (err) {
              logEvent('warn', 'admission_read_receipt_failed', { error: describeError(err) });
            }
          }
        }
      }

      reflectionWorker?.recordActivity(fusedMsg.chatId, fusedMsg.timestamp);

      const isNewContact = newContactChats.delete(fusedMsg.chatId);
      const crmStore = memoryStore.getCrmStore();
      // #415: precise per-reply dispatch outcomes decide the stand-down. Tag/stage-only
      // automations dispatch nothing; a terminally failed reply never reached the
      // customer, so the moderator may still answer; an unknown outcome holds the reply.
      const automationDispatches: AutomationReplyDispatch[] = [];
      let automationSignal = summarizeAutomationDispatches([]);
      if (crmStore.listAutomations().some((rule) => rule.enabled)) {
        try {
          let autoReplyIndex = 0;
          const autoResult = await runInboundAutomations({
            crmStore,
            memoryStore,
            // #458 slice 3: automation stage moves feed flywheel stage accounting.
            onStageTransition: flywheelStore
              ? (input) => flywheelStore?.recordTurnEvent({ brandId: learningBrandId, kind: 'stage_transition', ...input })
              : undefined,
            chatId: fusedMsg.chatId,
            text: fusedMsg.text ?? '',
            isNewContact,
            selection: fusedMsg.interactiveSelection,
            sendInteractive: async (targetChatId, payload) => {
              const sendIntents = deferredServices.sendIntents;
              if (!sendIntents) return;
              const replyIdx = ++autoReplyIndex;
              await rateLimiter.enqueue(targetChatId, async () => {
                await sendIntents.sendInteractive({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-interactive:${replyIdx}`,
                  sourceRevision: 1,
                  actionKind: 'interactive',
                  chatId: targetChatId,
                  text: payload.body,
                  interactive: payload,
                  policyRevision: moderatorAgent.getPolicy().version
                });
                sse.broadcast('chat_updated', { chatId: targetChatId });
              });
            },
            sendPoll: async (targetChatId, payload) => {
              const sendIntents = deferredServices.sendIntents;
              if (!sendIntents) return;
              const replyIdx = ++autoReplyIndex;
              await rateLimiter.enqueue(targetChatId, async () => {
                await sendIntents.sendPoll({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-poll:${replyIdx}`,
                  sourceRevision: 1,
                  actionKind: 'poll',
                  chatId: targetChatId,
                  text: payload.question,
                  poll: payload,
                  policyRevision: moderatorAgent.getPolicy().version
                });
                sse.broadcast('chat_updated', { chatId: targetChatId });
              });
            },
            sendLocation: async (targetChatId, payload) => {
              const sendIntents = deferredServices.sendIntents;
              if (!sendIntents) return;
              const replyIdx = ++autoReplyIndex;
              await rateLimiter.enqueue(targetChatId, async () => {
                await sendIntents.sendLocation({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-location:${replyIdx}`,
                  sourceRevision: 1,
                  actionKind: 'location',
                  chatId: targetChatId,
                  text: renderLocationSummary(payload),
                  location: payload,
                  policyRevision: moderatorAgent.getPolicy().version
                });
                sse.broadcast('chat_updated', { chatId: targetChatId });
              });
            },
            sendContact: async (targetChatId, payload) => {
              const sendIntents = deferredServices.sendIntents;
              if (!sendIntents) return;
              const replyIdx = ++autoReplyIndex;
              await rateLimiter.enqueue(targetChatId, async () => {
                await sendIntents.sendContact({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-contact:${replyIdx}`,
                  sourceRevision: 1,
                  actionKind: 'contact',
                  chatId: targetChatId,
                  text: renderContactSummary(payload),
                  contact: payload,
                  policyRevision: moderatorAgent.getPolicy().version
                });
                sse.broadcast('chat_updated', { chatId: targetChatId });
              });
            },
            sendText: async (targetChatId, text) => {
              const sendIntents = deferredServices.sendIntents;
              if (!sendIntents) return { disposition: 'failed' as const, state: 'unavailable' };
              const replyIdx = ++autoReplyIndex;
              let dispatch: AutomationReplyDispatch = { disposition: 'unknown', state: 'dispatch_incomplete' };
              try {
                await rateLimiter.enqueue(targetChatId, async () => {
                  const sent = await sendIntents.sendText({
                    sourceKind: 'autopilot',
                    sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation:${replyIdx}`,
                    sourceRevision: 1,
                    actionKind: 'text',
                    chatId: targetChatId,
                    text,
                    policyRevision: moderatorAgent.getPolicy().version
                  });
                  dispatch = { disposition: classifySendState(sent.intent.state), intentId: sent.intent.id, state: sent.intent.state };
                  sse.broadcast('chat_updated', { chatId: targetChatId });
                });
              } finally {
                automationDispatches.push(dispatch);
              }
              return dispatch;
            }
          });
          automationSignal = autoResult.automation;
          if (autoResult.appliedTags.length > 0 || autoResult.updatedStage) {
            sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
          }
        } catch (err) {
          // A mid-run failure keeps the dispatches already recorded: partial success
          // still stands the moderator down instead of double-texting.
          automationSignal = summarizeAutomationDispatches(automationDispatches);
          logEvent('warn', 'crm_inbound_automation_failed', { error: describeError(err), disposition: automationSignal.disposition });
        }
      }
      if (automationSignal.dispatches.length > 0) {
        logEvent('info', 'automation_dispatch', {
          chat: hashChatId(fusedMsg.chatId), disposition: automationSignal.disposition,
          dispatched: automationSignal.dispatchedCount, failed: automationSignal.failedCount,
          unknown: automationSignal.unknownCount, rules: automationSignal.ruleIds.join(',')
        });
      }

      try {

        const inboundLedger = memoryStore.getInboundJobLedger();
        const answeredIngress = inboundLedger.answeredIngress(fusedMsg.chatId, burst.messages.map((message) => message.id));
        const deliverDecision = async (result: DecisionResult) => {
          // Broadcast thought & reasoning to live UI
          sse.broadcast('agent_thought', {
            chatId: fusedMsg.chatId,
            messageId: fusedMsg.id,
            decision: result.decision
          });

          if (result.decision.securityAlert?.detected) {
            logEvent('warn', 'security_prompt_injection_detected', {
              chat: hashChatId(fusedMsg.chatId),
              categories: result.decision.securityAlert.categories.join(',')
            });
            sse.broadcast('security_alert', {
              chatId: fusedMsg.chatId,
              messageId: fusedMsg.id,
              ...result.decision.securityAlert
            });
            sse.broadcast('chat_updated', { chatId: fusedMsg.chatId, agentMode: 'human' });
          }

          if (result.draftCreated) {
            logEvent('info', 'draft_created', { chat: hashChatId(fusedMsg.chatId) });
            sse.broadcast('new_draft', result.draftCreated);
          }

          // #415: the stand-down rides the agent_thought decision above; broadcast it
          // explicitly too so the cockpit can show why no autopilot reply followed.
          if (result.decision.automationStandDown) {
            sse.broadcast('automation_standdown', {
              chatId: fusedMsg.chatId,
              messageId: fusedMsg.id,
              ...result.decision.automationStandDown
            });
            sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
          }

          // #333: an acknowledgement can be a reaction with no text; it is delivered on its own.
          // #622: a share selection delivers its configured payload even with no text.
          if (result.shouldSendImmediately && (result.decision.replyText || result.decision.suggestedReaction || result.decision.shareSelection)) {
            await rateLimiter.enqueue(fusedMsg.chatId, async () => {
              const capHold = coordinator.checkAutopilotReplyCap(fusedMsg);
              if (capHold) {
                if (capHold.draftCreated) sse.broadcast('new_draft', capHold.draftCreated);
                sse.broadcast('agent_thought', { chatId: fusedMsg.chatId, messageId: fusedMsg.id, decision: capHold.decision });
                sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                return;
              }
              const sendIntents = deferredServices.sendIntents;
              if (!sendIntents) throw new Error('SendIntentService not initialized');
              // #459: every send this turn produces carries the prompt stamp that wrote it.
              const turnPromptStamp: { promptHash?: string; promptVersionIds?: string[] } = result.decision.promptStamp
                ? { promptHash: result.decision.promptStamp.hash, promptVersionIds: result.decision.promptStamp.layers.map((layer) => layer.versionId) }
                : {};

              // 1. #329: the reaction is a ledgered send; it is recorded only after the transport accepted it.
              const emoji = result.decision.suggestedReaction;
              // #333: true only when the ledger proves the reaction never left; an uncertain send may have arrived.
              let reactionNotSent = false;
              if (emoji) {
                try {
                  const reaction = await sendIntents.sendReaction({
                    sourceKind: 'autopilot',
                    sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:reaction`,
                    sourceRevision: 1,
                    actionKind: 'reaction',
                    chatId: fusedMsg.chatId,
                    text: emoji,
                    replyToMessageId: fusedMsg.id,
                    policyRevision: moderatorAgent.getPolicy().version,
                    ...turnPromptStamp
                  });
                  reactionNotSent = reaction.intent.state === 'failed';
                  if (reaction.intent.state !== 'accepted') {
                    logEvent('warn', 'reaction_delivery_pending', { state: reaction.intent.state });
                  }
                } catch (err) {
                  reactionNotSent = true;
                  logEvent('warn', 'reaction_delivery_failed', { error: describeError(err) });
                }
              }

              // #333: an acknowledgement whose reaction could not be delivered is answered in a few words.
              const replyText = result.decision.replyText
                ?? (reactionNotSent ? result.decision.acknowledgement?.fallbackText ?? '' : '');

              // #622: the configured payload is read from settings now and
              // sent through the ledger with every guard the text path gets;
              // the accompanying text follows as a normal bubble below.
              if (result.decision.shareSelection) {
                const selection = result.decision.shareSelection;
                const payload = resolveSharePayload(moderatorAgent.getPersona(), selection);
                if (!payload) {
                  logEvent('warn', 'share_source_unavailable_at_delivery', { kind: selection.kind, sourceId: selection.sourceId });
                } else if ('location' in payload) {
                  const shareResult = await sendIntents.sendLocation({
                    sourceKind: 'autopilot',
                    sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:share:${selection.sourceId}`,
                    sourceRevision: 1,
                    actionKind: 'location',
                    chatId: fusedMsg.chatId,
                    text: renderLocationSummary(payload.location),
                    location: payload.location,
                    replyToMessageId: fusedMsg.id,
                    policyRevision: moderatorAgent.getPolicy().version
                  });
                  if (!['accepted', 'delivered', 'read'].includes(shareResult.intent.state)) {
                    logEvent('warn', 'share_delivery_pending', { kind: selection.kind, state: shareResult.intent.state });
                  }
                } else {
                  const shareResult = await sendIntents.sendContact({
                    sourceKind: 'autopilot',
                    sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:share:${selection.sourceId}`,
                    sourceRevision: 1,
                    actionKind: 'contact',
                    chatId: fusedMsg.chatId,
                    text: renderContactSummary(payload.contact),
                    contact: payload.contact,
                    replyToMessageId: fusedMsg.id,
                    policyRevision: moderatorAgent.getPolicy().version
                  });
                  if (!['accepted', 'delivered', 'read'].includes(shareResult.intent.state)) {
                    logEvent('warn', 'share_delivery_pending', { kind: selection.kind, state: shareResult.intent.state });
                  }
                }
              }
              if (!replyText) {
                sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                return;
              }

              // #508: sample this turn's reply delay once, at admission of the
              // decision. The clock starts at the burst close and model time
              // counts toward the sample; 0/0 keeps today's timing. Presence
              // deferral (#496) rides the same durable timeline on Baileys.
              const replyPersona = moderatorAgent.getPersona();
              const sampledDelayMs = sampleReplyDelayMs(
                replyPersona.replyDelayMinSeconds ?? 0, replyPersona.replyDelayMaxSeconds ?? 0, Math.random
              );
              const burstCloseAt = fusedMsg.timestamp;
              const presenceCapMs = transportMode === 'baileys' && replyPersona.presenceAwareTurnTaking !== false
                ? PRESENCE_DEFERRAL_CAP_MS : 0;
              const replyPacing = (deadlineAt: number, thinkMs: number, bubbles: Array<{ typingMs: number; gapMs: number }>): PacingRecord | undefined =>
                sampledDelayMs > 0 || presenceCapMs > 0 ? {
                  v: 1,
                  sampledDelayMs,
                  burstCloseAt,
                  deadlineAt,
                  thinkMs,
                  bubbles,
                  ...(admissionReadMarkedAt !== undefined ? { readMarkedAt: admissionReadMarkedAt } : {}),
                  presenceCapMs,
                  deferralUsedMs: 0
                } : undefined;

              // #418: an offered prompt goes out as choices (native on Meta,
              // numbered text on Baileys), with the final reply text as its body.
              if (result.decision.interactive) {
                const validated = validateInteractivePayload({ ...result.decision.interactive, body: replyText });
                if (validated.ok) {
                  const interactiveResult = await sendIntents.sendInteractive({
                    sourceKind: 'autopilot',
                    sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:interactive`,
                    sourceRevision: 1,
                    actionKind: 'interactive',
                    chatId: fusedMsg.chatId,
                    text: validated.value.body,
                    interactive: validated.value,
                    replyToMessageId: fusedMsg.id,
                    answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                    ...(sampledDelayMs > 0 ? { notBeforeAt: burstCloseAt + sampledDelayMs } : {}),
                    pacing: replyPacing(burstCloseAt + sampledDelayMs, Math.max(0, burstCloseAt + sampledDelayMs - Date.now()), [{ typingMs: 0, gapMs: 0 }]),
                    policyRevision: moderatorAgent.getPolicy().version,
                    ...turnPromptStamp
                  });
                  if (!['accepted', 'delivered', 'read'].includes(interactiveResult.intent.state)) {
                    logEvent('warn', 'interactive_delivery_pending', { state: interactiveResult.intent.state });
                  }
                  sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                  return;
                }
                logEvent('warn', 'interactive_prompt_dropped', { reason: 'final reply text broke Meta caps; sending text' });
              }

              // #497: an offered poll goes out as a native poll (Baileys).
              // Without a poll transport the decision degrades to its text
              // rendering instead of failing the turn.
              if (result.decision.poll) {
                const validated = validatePollPayload({ ...result.decision.poll, question: replyText });
                if (validated.ok && sendIntents.pollAvailable) {
                  const pollResult = await sendIntents.sendPoll({
                    sourceKind: 'autopilot',
                    sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:poll`,
                    sourceRevision: 1,
                    actionKind: 'poll',
                    chatId: fusedMsg.chatId,
                    text: validated.value.question,
                    poll: validated.value,
                    replyToMessageId: fusedMsg.id,
                    policyRevision: moderatorAgent.getPolicy().version
                  });
                  if (!['accepted', 'delivered', 'read'].includes(pollResult.intent.state)) {
                    logEvent('warn', 'poll_delivery_pending', { state: pollResult.intent.state });
                  }
                  sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                  return;
                }
                logEvent('warn', 'poll_prompt_dropped', { reason: validated.ok ? 'poll transport unavailable; sending text' : 'final reply text broke poll caps; sending text' });
              }

              // 2. Decide between Voice Note (PTT) vs Split Text Bubbles
              if (result.decision.sendAsVoiceNote && voiceTransportReady) {
                const voiceResult = await sendIntents.sendVoice({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:voice`,
                  sourceRevision: 1,
                  actionKind: 'voice',
                  chatId: fusedMsg.chatId,
                  text: replyText,
                  replyToMessageId: fusedMsg.id,
                  answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                  // The recording indicator runs ~2.5s inside the send, so it
                  // starts that much before the sampled deadline.
                  ...(sampledDelayMs > 0 ? { notBeforeAt: Math.max(Date.now(), burstCloseAt + sampledDelayMs - 2500) } : {}),
                  pacing: replyPacing(burstCloseAt + sampledDelayMs, Math.max(0, burstCloseAt + sampledDelayMs - Date.now()), [{ typingMs: 2500, gapMs: 0 }]),
                  policyRevision: moderatorAgent.getPolicy().version,
                  ...turnPromptStamp
                });
                if (voiceResult.intent.state !== 'accepted') {
                  logEvent('warn', 'voice_delivery_pending', { state: voiceResult.intent.state });
                }
                sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                return;
              }

              // Natural multi-bubble human splitting for text replies
              const bubbles = planReplyBubbles(replyText, replyPersona, fusedMsg.id);
              // #331: one timeline for the turn. The model's own time counts toward the think pause, the
              // typing wait per bubble comes from the plan, and the whole thing stays under the owner's
              // ceiling. The customer's message is marked read before the first indicator.
              // #508: when the owner set a reply-delay range, the sampled delay
              // is the plan's total budget instead of the latency ceiling.
              const elapsedMs = Math.max(0, Date.now() - fusedMsg.timestamp);
              const pacing = planPacing({
                inboundChars: (fusedMsg.text ?? '').length,
                bubbles: bubbles.map((bubble) => ({ chars: bubble.text.length })),
                elapsedSinceBurstMs: elapsedMs,
                replyDelayMs: sampledDelayMs,
                settings: {
                  charsPerSecond: replyPersona.charsPerSecond,
                  maxReplyLatencyMs: replyPersona.maxReplyLatencyMs,
                  readReceipts: replyPersona.readReceipts,
                  simulateTypingDelay: replyPersona.simulateTypingDelay
                }
              });
              const typingDelays = pacingDelays(bubbles, pacing);
              logEvent('info', 'auto_reply_started', { bubbles: bubbles.length, pacingMs: pacing.totalMs, sampledDelayMs });

              // #508: the timeline is durable. The first bubble becomes due
              // when its composing window should start (deadline minus its
              // typing time); the retry scanner drives it from there, so a
              // restart during the wait neither loses nor duplicates it.
              const deadlineAt = burstCloseAt + (sampledDelayMs > 0 ? sampledDelayMs : elapsedMs + pacing.totalMs);
              const composingStartAt = sampledDelayMs > 0
                ? Math.max(Date.now(), deadlineAt - (typingDelays[0] ?? 0)) : undefined;
              const timeline = replyPacing(deadlineAt, pacing.thinkMs, pacing.bubbles);

              // WA-015: commit every bubble durably as one batch BEFORE the first dispatch.
              // A crash mid-replay resumes from the ledger instead of re-splitting, and the
              // predecessor gate keeps bubbles strictly ordered across retries.
              const batch = await sendIntents.createTextBatch(bubbles.map((bubble, i) => {
                const part: SendIntentInput = {
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:part-${i + 1}-of-${bubbles.length}`,
                  sourceRevision: 1,
                  actionKind: 'text',
                  chatId: fusedMsg.chatId,
                  text: bubble.text,
                  replyToMessageId: i === 0 ? fusedMsg.id : undefined,
                  simulatedDelayMs: typingDelays[i] ?? bubble.simulatedDelayMs,
                  answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                  policyRevision: moderatorAgent.getPolicy().version,
                  promptHash: turnPromptStamp.promptHash,
                  promptVersionIds: turnPromptStamp.promptVersionIds
                };
                if (i === 0 && composingStartAt !== undefined) part.notBeforeAt = composingStartAt;
                if (i === 0 && timeline) part.pacing = timeline;
                return part;
              }));

              // #508: while the sampled wait is still running, the live turn
              // hands the batch to the durable scanner instead of blocking
              // the chat's turn lane; a newer inbound withdraws it there.
              const delayPending = composingStartAt !== undefined && composingStartAt > Date.now();
              const delivery = delayPending
                ? { sent: [] as string[], superseded: [] as string[], stoppedAt: 'reply_delay_scheduled' }
                : await sendIntents.withLiveBatch(batch, () => deliverBubbles(batch, {
                dispatch: async (intentId) => {
                  const index = batch.findIndex((part) => part.intent.id === intentId);
                  if (batch[index]?.intent.state === 'queued') {
                    const pause = index === 0 ? pacing.thinkMs
                      : batch[index - 1]?.intent.state === 'queued' ? pacing.bubbles[index - 1]?.gapMs ?? 0 : 0;
                    if (pause > 0) await Bun.sleep(pause);
                  }
                  return sendIntents.dispatch(intentId);
                },
                supersede: (intentId, reason) => memoryStore.getSendLedger().supersede(intentId, reason) !== undefined,
                onAccepted: () => sse.broadcast('chat_updated', { chatId: fusedMsg.chatId }),
              }));
              if (delayPending) {
                logEvent('info', 'reply_delay_scheduled', { sampledDelayMs, bubbles: batch.length });
              }
              if (delivery.stoppedAt && !delayPending) logEvent('warn', 'reply_bubbles_stopped', { state: delivery.stoppedAt });

              // #464: product media follows the text it belongs to — cover photo
              // first, then the owner-approved voice presentation. Each is its
              // own ledgered send chained after the batch's last bubble
              // (#508), so it waits out the reply delay with the text and is
              // withdrawn with it; a media failure never unsends the reply.
              if (result.decision.mediaAttachments?.length) {
                const lastBubble = batch[batch.length - 1]?.intent;
                for (const attachment of result.decision.mediaAttachments) {
                  try {
                    if (attachment.kind === 'image') {
                      if (!whatsappClient || metaClient) continue;
                      const imageResult = await sendIntents.sendImage({
                        sourceKind: 'autopilot',
                        sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:product-image-${attachment.sku ?? 'item'}`,
                        sourceRevision: 1,
                        actionKind: 'image',
                        chatId: fusedMsg.chatId,
                        text: attachment.caption ?? '',
                        mediaUrl: attachment.url,
                        replyToMessageId: fusedMsg.id,
                        answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                        afterIntentId: lastBubble?.id,
                        ...(sampledDelayMs > 0 ? { notBeforeAt: deadlineAt } : {}),
                        pacing: timeline,
                        policyRevision: moderatorAgent.getPolicy().version
                      });
                      if (!['accepted', 'delivered', 'read', 'queued'].includes(imageResult.intent.state)) {
                        logEvent('warn', 'product_image_delivery_pending', { state: imageResult.intent.state });
                      }
                    } else if (voiceTransportReady) {
                      const voiceResult = await sendIntents.sendVoice({
                        sourceKind: 'autopilot',
                        sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:product-presentation-${attachment.sku ?? 'item'}`,
                        sourceRevision: 1,
                        actionKind: 'voice',
                        chatId: fusedMsg.chatId,
                        text: attachment.text,
                        replyToMessageId: fusedMsg.id,
                        answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                        afterIntentId: lastBubble?.id,
                        ...(sampledDelayMs > 0 ? { notBeforeAt: deadlineAt } : {}),
                        pacing: timeline,
                        policyRevision: moderatorAgent.getPolicy().version
                      });
                      if (!['accepted', 'delivered', 'read', 'queued'].includes(voiceResult.intent.state)) {
                        logEvent('warn', 'product_presentation_delivery_pending', { state: voiceResult.intent.state });
                      }
                    }
                  } catch (err) {
                    logEvent('warn', 'product_media_delivery_failed', { error: describeError(err) });
                  }
                }
                sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
              }
            });
          }

        };
        const result = await coordinator.processInboundMessage(fusedMsg, {
          automation: automationSignal,
          automationReplied: shouldStandDown(automationSignal),
          burstSize: burst.messages.length,
          // #495: the coordinator refreshes every burst member's focal text.
          burstMessageIds: burst.messages.map((message) => message.id)
        }, deliverDecision);

        // #461: a Baileys legacy tap resolves inside the moderator turn;
        // emit the same catalog outcome the Meta path emits at ingress.
        if (transportMode === 'baileys' && fusedMsg.interactiveSelection?.status === 'no_prompt' &&
            result.decision.interactiveSelection) {
          emitCatalog(
            mapInteractiveSelection(fusedMsg.chatId, fusedMsg.id, result.decision.interactiveSelection),
            'baileys',
          );
        }

        // WA-005: the turn's durable jobs are done once the decision executed.
        // A fail-closed rejection means the turn NEVER processed: release the
        // job for a later retry instead of completing it, or the customer's
        // message would be answered never (review triage on #97, comment 3).
        const retryIntents = new Set(['turn_queue_expired', 'admission_full', 'planner_lane_busy']);
        for (const m of burst.messages) {
          const jobId = InboundJobLedger.jobIdFor(m.chatId, m.id);
          if (retryIntents.has(result.decision.intent ?? '')) {
            memoryStore.getInboundJobLedger().failAttempt(jobId, result.decision.intent ?? 'queue_rejected');
          } else {
            memoryStore.getInboundJobLedger().complete(jobId);
          }
        }
        webhookReplayRef.current?.refreshAlert();
      } catch (err: unknown) {
        logEvent('error', 'agent_processing_error', { error: describeError(err) });
        for (const m of burst.messages) {
          memoryStore.getInboundJobLedger().failAttempt(
            InboundJobLedger.jobIdFor(m.chatId, m.id), describeError(err)
          );
        }
        webhookReplayRef.current?.refreshAlert();
      }
    }
  });

  const shadowIngress = options.teamCoordinatorShadow && recipientDirectory
    ? new ShadowMetaIngress(dataDir, options.teamCoordinatorShadow, recipientDirectory) : undefined;

  // Both transports share the durable inbound path and replay detection.
  const groupGate = new GroupChimeInGate();
  // #451: durable transport liveness facts feeding the mute watchdog and
  // truthful readiness. Historical sync is not a live confirmation.
  const transportHealth = memoryStore.getTransportHealthStore();

  /**
   * #495: everything a sender edit/delete sets in motion after the store
   * applied it — SSE + catalog emission, draft expiry, queued-send
   * supersede, and (edits only, and only when a reply was produced from
   * the stale text) a replan turn against the corrected text. A delete
   * never replans. Historical corrections repair stored truth quietly:
   * no catalog event, no replan.
   */
  const correctionSideEffects = (input: {
    kind: 'edit' | 'delete'; chatId: string; messageId: string;
    message: ChatMessage; historical: boolean; sender?: string;
  }): void => {
    const { kind, chatId, messageId, message, historical } = input;
    // #625: facts extracted from the corrected message stale/retract and
    // re-extract from corrected store truth (historical repairs included).
    const dossierOutcome = dossierReextraction.handleCorrection({
      chatId, messageId, kind,
      correctedText: kind === 'edit' ? message.text : undefined,
      historical,
      at: kind === 'edit' ? message.editedAt : message.deletedAt,
    });
    if (kind === 'edit') {
      sse.broadcast('message_edited', {
        chatId, messageId, text: message.text, editedAt: message.editedAt, editCount: message.editCount,
      });
      if (!historical) {
        emitCatalog(mapMessageEdited({
          chatId, messageId, text: message.text, editedAt: message.editedAt ?? Date.now(),
          editCount: message.editCount, sender: input.sender,
        }), 'baileys');
      }
    } else {
      sse.broadcast('message_deleted', { chatId, messageId, deletedAt: message.deletedAt });
      if (!historical) {
        emitCatalog(mapMessageDeleted({
          chatId, messageId, deletedAt: message.deletedAt ?? Date.now(), sender: input.sender,
        }), 'baileys');
      }
    }
    sse.broadcast('chat_updated', { chatId });
    if (historical) return;

    const expiredDrafts = memoryStore.expireDraftsForAnsweredMessage(chatId, messageId);
    for (const draftId of expiredDrafts) sse.broadcast('draft_updated', { draftId, status: 'expired' });
    const quotingIds = memoryStore.getMessages(chatId, 50)
      .filter((candidate) => candidate.replyToId === messageId)
      .map((candidate) => candidate.id);
    const superseded = deferredServices.sendIntents?.supersedeForAnsweredMessage(
      chatId, [messageId, ...quotingIds],
      kind === 'edit' ? 'answered_message_edited' : 'answered_message_deleted',
    ) ?? [];
    if (expiredDrafts.length > 0 || superseded.length > 0) {
      logEvent('info', 'message_correction_replan', {
        chat: hashChatId(chatId), kind, drafts: expiredDrafts.length, sends: superseded.length,
      });
    }
    // #624: a reply that already went out cannot be unsent. Flag it; when a
    // commitment rested on the corrected message, leave the owner a
    // correction draft. Never an automatic send.
    try {
      const correction = applyReplyCorrection({
        intentsForAnsweredMessage: (id, answered) => memoryStore.getSendLedger().intentsForAnsweredMessage(id, answered)
          .map((intent) => ({
            intentId: intent.id, sourceKind: intent.sourceKind, state: intent.state,
            nativeMessageId: intent.nativeMessageId, createdAt: intent.createdAt,
          })),
        pendingDrafts: (id) => memoryStore.getPendingDrafts(id),
        getDraft: (id) => memoryStore.getDraft(id),
        expireDraft: (id) => {
          memoryStore.updateDraftStatus(id, 'expired');
          sse.broadcast('draft_updated', { draftId: id, status: 'expired' });
        },
        saveDraft: (draft) => {
          memoryStore.saveDraft(draft);
          sse.broadcast('new_draft', draft);
        },
        language: () => moderatorAgent.getPersona().language,
        now: () => Date.now(),
      }, {
        chatId, messageId, kind, fromMe: message.isFromMe,
        correctedText: kind === 'edit' ? message.text : undefined,
        editCount: message.editCount,
        dossierRecords: [...dossierOutcome.staled, ...dossierOutcome.retracted],
      });
      if (correction.decision.action !== 'none') {
        const commitmentCount = correction.decision.action === 'draft_correction'
          ? correction.decision.commitmentIds.length : 0;
        sse.broadcast('reply_correction', {
          chatId, messageId, kind, action: correction.decision.action,
          ...(correction.draftId ? { draftId: correction.draftId } : {}),
        });
        emitCatalog(mapReplyCorrectionFlagged({
          chatId, messageId, kind, action: correction.decision.action,
          replyIntentIds: correction.decision.replyIntentIds, commitmentCount,
          ...(correction.draftId ? { draftId: correction.draftId } : {}),
        }), 'baileys');
        logEvent('info', 'reply_correction_flagged', {
          chat: hashChatId(chatId), kind, action: correction.decision.action,
          replies: correction.decision.replyIntentIds.length, commitments: commitmentCount,
        });
      }
    } catch (error) {
      logEvent('warn', 'reply_correction_failed', { chat: hashChatId(chatId), error: describeError(error) });
    }
    if (kind !== 'edit') return;
    // Replan only the turns whose produced work the edit invalidated:
    // drafts that expired and sends that were superseded name them.
    const staleAnsweredIds = new Set<string>();
    for (const draftId of expiredDrafts) {
      const incoming = memoryStore.getDraft(draftId)?.incomingMessageId;
      if (incoming) staleAnsweredIds.add(incoming);
    }
    for (const intent of superseded) staleAnsweredIds.add(intent.replyToMessageId ?? messageId);
    const ledger = memoryStore.getInboundJobLedger();
    for (const staleId of staleAnsweredIds) {
      const corrected = memoryStore.getMessage(chatId, staleId);
      if (!corrected || corrected.deletedAt !== undefined || corrected.isFromMe) continue;
      const reopened = ledger.reopenForReplan(InboundJobLedger.jobIdFor(chatId, staleId), corrected);
      if (!reopened?.reopened) continue;
      const claimed = ledger.claim(reopened.job.id, inboundOwner);
      if (claimed) burstAccumulator.push(claimed.payload);
    }
  };

  const handleInboundMessage = async (
    msg: ChatMessage, delivery?: {
      historical: boolean; replayed?: boolean; provenance?: MetaInboundProvenance; replyContext?: MetaReplyContext;
      /** #580: set for history-sync / older-fetch deliveries; routes to the side-effect-free ingest. */
      historySource?: 'history' | 'fetch'; nameHint?: string;
    }
  ): Promise<void> => {
    if (transportMode === 'baileys' && delivery?.historical !== true && delivery?.replayed !== true) {
      transportHealth.recordInbound(Date.now());
    }
    if (!msg.text?.trim() && msg.type === 'text') return;
    if (msg.text === '[رسالة]') return;

    // A contact first seen under a WhatsApp LID, now known by number: fold the old LID chat
    // into this one so the dashboard shows a single conversation with its full history.
    const lidChatId = whatsappClient?.lidFor?.(msg.chatId);
    if (lidChatId && memoryStore.getChat(lidChatId)) {
      try {
        if (memoryStore.mergeChat(lidChatId, msg.chatId)) {
          logEvent('info', 'lid_chat_merged', { chat: hashChatId(msg.chatId) });
          sse.broadcast('chat_updated', { chatId: msg.chatId, mergedFrom: lidChatId });
        }
      } catch (err) {
        logEvent('warn', 'lid_chat_merge_failed', { error: describeErrorDetail(err) });
      }
    }

    if (delivery?.historical === false && delivery.provenance) {
      const prior = memoryStore.getInboundJobLedger().getJob(InboundJobLedger.jobIdFor(msg.chatId, msg.id));
      if (prior?.provenance?.shadow || shadowIngress?.accept(
        msg, delivery.provenance, delivery.replyContext ?? 'unknown', inboundOwner, Date.now()
      )) return;
    }

    // #504 live location: updates fold into the sender's anchor pin.
    // Only a share start is a conversational message (persist, job,
    // catalog below); an update moves the pin, stages the bounded
    // mirror update, and never spawns a moderator turn per GPS tick.
    if (msg.type === 'live-location' && msg.liveLocation) {
      const folded = memoryStore.applyLiveLocationUpdate(msg);
      if (folded.outcome !== 'start') {
        const live = liveUpdateOf(msg);
        if (live && !msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true) {
          chatwootBridge.stageLiveLocationUpdate({
            chatId: msg.chatId, waMessageId: msg.id, senderId: msg.sender,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
            live, updatedAt: msg.timestamp,
          });
        }
        if (folded.message && delivery?.historical !== true) {
          sse.broadcast('message_updated', folded.message);
          sse.broadcast('chat_updated', { chatId: msg.chatId });
        }
        return;
      }
    }

    // WhatsApp's own service account (welcome and security notices) is stored so the owner
    // sees it, but it is not a customer: no reply job, broadcast tracking or follow-up.
    const fromWhatsAppService = isWhatsAppServiceChat(msg.chatId);

    if (!msg.isFromMe && !delivery?.historical && !fromWhatsAppService) {
      deferredServices.broadcastOrchestrator?.onInboundMessage(msg.chatId, msg.text ?? '');
      // #493: a live inbound message proves the number is registered.
      deferredServices.verification?.recordInbound(msg.chatId);
    }

    if (!msg.isFromMe && !fromWhatsAppService && recipientDirectory && brandId) {
      const identity = recipientDirectory.observeAlias({ brandId, jid: msg.chatId });
      proactiveScheduler?.onCustomerMessage({
        brandId, contactId: identity.contactId, text: msg.text, historical: delivery?.historical === true,
        // The message's own time, so a redelivered "call me tomorrow" lands on the same day.
        now: Number.isFinite(msg.timestamp) && msg.timestamp > 0 ? msg.timestamp : undefined
      });
    }

    // WA-005: decide eligibility BEFORE the atomic persist so the message and
    // its response job commit together; historical and self traffic is stored
    // without a job, exactly as before.
    let eligible = !msg.isFromMe && !delivery?.historical && !fromWhatsAppService;
    // #497: an inbound poll is a deterministic surface, not a conversational
    // turn — it is stored and rendered, and its votes (not the creation)
    // drive automations. No moderator job is created for it.
    if (msg.type === 'poll') eligible = false;
    if (eligible && transportMode === 'baileys') {
      const ownPhone = whatsappClient?.getState().connectedUser?.phone;
      if (ownPhone && msg.chatId.startsWith(ownPhone)) eligible = false;
    }
    const trackLifecycle = eligible && delivery?.replayed !== true && !msg.chatId.endsWith('@g.us');
    // #292: in a group, decide whether the assistant may speak before any job or model call.
    const storedChat = memoryStore.getChat(msg.chatId);
    if (msg.chatId.endsWith('@g.us')) {
      const policy = effectiveGroupPolicy(storedChat);
      // Only `assist` reads recent activity. The first look in this process, as after a restart,
      // starts from the stored messages; under any other policy the gate keeps nothing.
      if (policy !== 'assist') groupGate.forget(msg.chatId);
      else if (!groupGate.knows(msg.chatId)) {
        for (const stored of memoryStore.getMessages(msg.chatId, 20)) groupGate.observe(stored);
      }
      if (eligible) {
        const decision = groupGate.decide(msg, {
          policy,
          assistantName: moderatorAgent.isPersonaConfigured() ? moderatorAgent.getPersona().name : '',
          now: msg.timestamp,
        });
        logEvent('info', 'group_chime_in', { chat: hashChatId(msg.chatId), decision: decision.action, reason: decision.reason });
        if (decision.action === 'wait') eligible = false;
      }
      // WhatsApp echoes the assistant's own replies back as history; those start the cooldown too.
      if (policy === 'assist' && (!delivery?.historical || msg.isFromMe)) groupGate.observe(msg);
    }

    // S01/WA-005: only a FIRST live delivery creates work. A replay of an
    // already-stored message (history re-sync, duplicate webhook) never
    // spawns a job; recovery of an interrupted job is the sweep's role.
    const alreadyKnown = !!memoryStore.getMessage(msg.chatId, msg.id);
    const wasNewContact = eligible && !alreadyKnown && !storedChat && !memoryStore.getDossier(msg.chatId);
    const persisted = memoryStore.saveInboundMessageWithJob(msg, {
      createJob: eligible && !alreadyKnown, trackLifecycle, provenance: delivery?.provenance,
      // #580: history-sync and older-fetch deliveries persist side-effect-free.
      ...(delivery?.historySource ? { historical: delivery.historySource, nameHint: delivery.nameHint } : {})
    });
    if (!persisted.message) return;
    // #580: backfilled messages refresh the cockpit list and the coverage
    // catalog, but never fire live-message effects (new_message toasts,
    // message.received, held-draft expiry, jobs).
    if (delivery?.historySource) {
      if (persisted.isNew) sse.broadcast('chat_updated', { chatId: msg.chatId });
      if (persisted.coverageChanged && persisted.coverage) {
        emitCatalog(mapHistoryCoverageUpdated(persisted.coverage, delivery.historySource), 'baileys');
      }
      return;
    }
    if (wasNewContact && persisted.isNew) {
      newContactChats.add(msg.chatId);
    }
    if (persisted.isNew) {
      sse.broadcast('new_message', persisted.message);
      sse.broadcast('chat_updated', { chatId: msg.chatId });
      // #492: live inbound traffic reaches catalog subscribers; history
      // syncs and replays never re-fire integrator events.
      if (!msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true) {
        // #257: live inbound replies feed the low-reply-rate auto-pause rule.
        deferredServices.outboundGate?.recordInboundReply(msg.chatId, msg.timestamp);
        const catalogSource: CatalogSource = transportMode === 'meta-cloud' ? 'meta-cloud' : 'baileys';
        // #504: stage captured media bytes for the Chatwoot mirror before
        // the catalog emission enqueues its instruction (bytes never ride
        // the catalog itself — only the descriptor does).
        // #504 inbound pins: stage the validated payload before the
        // emission, same order as media bytes — coordinates never ride
        // the catalog, only the hasLocation fact does.
        if (msg.location) {
          chatwootBridge.stageInboundLocation({
            chatId: msg.chatId, waMessageId: msg.id, location: msg.location,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
          });
        }
        // #504 inbound cards + live starts: same staging order — the
        // validated payloads enqueue before the emission, whose
        // metadata-only facts dedupe against them.
        if (msg.contact || msg.sharedContacts) {
          chatwootBridge.stageInboundContactCards({
            chatId: msg.chatId, waMessageId: msg.id,
            contacts: msg.sharedContacts ?? (msg.contact ? [msg.contact] : []),
            ...(msg.droppedContactCards ? { droppedCount: msg.droppedContactCards } : {}),
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
          });
        }
        const liveStart = liveUpdateOf(msg);
        if (liveStart) {
          chatwootBridge.stageLiveLocationUpdate({
            chatId: msg.chatId, waMessageId: msg.id, senderId: msg.sender,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
            live: liveStart, updatedAt: msg.timestamp,
          });
        }
        const mediaKind = msg.mediaKind ?? (msg.type && msg.type !== 'text' ? msg.type : undefined);
        if (mediaKind && msg.mediaBuffer && msg.mediaBuffer.byteLength > 0) {
          chatwootBridge.stageInboundMedia({
            chatId: msg.chatId, waMessageId: msg.id, kind: mediaKind,
            mimeType: msg.mediaMimeType ?? 'application/octet-stream',
            fileName: msg.mediaFileName ?? mediaKind,
            bytes: msg.mediaBuffer,
          });
        }
        emitCatalog({
          event: 'message.received',
          data: {
            chatId: msg.chatId, messageId: msg.id,
            ...(msg.text ? { text: msg.text } : {}),
            messageType: msg.type ?? 'text', timestamp: msg.timestamp,
            ...(mediaKind ? { mediaKind, mediaMimeType: msg.mediaMimeType, mediaFileName: msg.mediaFileName } : {}),
            // #504 final: group mirrors attribute messages to their sender.
            ...(msg.sender && msg.sender !== msg.chatId ? { senderId: msg.sender } : {}),
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
            ...(msg.location ? { hasLocation: true } : {}),
            ...(msg.contact || msg.sharedContacts
              ? { hasContactCard: true, contactCardCount: (msg.sharedContacts ?? [msg.contact]).length }
              : {}),
            ...(msg.liveLocation ? { hasLiveLocation: true } : {}),
          },
        }, catalogSource);
        if (wasNewContact) {
          emitCatalog({ event: 'contact.created', data: { chatId: msg.chatId } }, catalogSource);
        }
        // #501: live group traffic keeps the durable group snapshot fresh;
        // the service TTL-gates the fetch, so this is one store read while
        // the snapshot is current and a drift check once it ages out.
        if (msg.chatId.endsWith('@g.us')) {
          void deferredServices.groupAdmin?.getMetadata(msg.chatId).catch((error: unknown) => {
            logEvent('warn', 'group_metadata_inbound_refresh_failed', {
              chat: hashChatId(msg.chatId),
              error: describeError(error),
            });
          });
        }
        // #461: a Baileys legacy tap with no booking id never resolves to a
        // deterministic selection; record its rejection at ingress. Booking
        // taps emit after the moderator resolves them against live offers.
        if (catalogSource === 'baileys' && msg.interactiveSelection &&
            !isBookingSelectionId(msg.interactiveSelection.selectedId)) {
          emitCatalog(mapInteractiveSelection(msg.chatId, msg.id, msg.interactiveSelection), 'baileys');
        }
      }
      // #463 slice b: Baileys inbound carries no ctwa referral, so the funnel ref
      // token in the message text is the click evidence. Meta Cloud events record
      // attribution in handleMetaEvent before reaching here; history and replays
      // never bind (a re-synced first message must not spend a token late).
      if (!msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true &&
          transportMode !== 'meta-cloud') {
        recordAttribution({ chatId: msg.chatId, timestampMs: msg.timestamp, text: msg.text });
      }
      // #415: a genuinely new owner-sent message (e.g. from the phone) answers the
      // chat, so held stand-down drafts for it are stale. Ledger sends are already
      // stored, so their echoes never reach this branch.
      if (msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true) {
        const expired = memoryStore.expireHeldDraftsForChat(msg.chatId, undefined, msg.timestamp);
        if (expired.length > 0) {
          logEvent('info', 'held_drafts_superseded', { chat: hashChatId(msg.chatId), count: expired.length, by: 'owner_message' });
          for (const draftId of expired) sse.broadcast('draft_updated', { draftId, status: 'expired' });
        }
        // #508: the owner answered by hand, so a reply still waiting out its
        // sampled delay (or queued behind one) must never double-send.
        const cancelled = deferredServices.sendIntents?.cancelPendingAutopilot(msg.chatId, 'owner_manual_send');
        if (cancelled && cancelled.length > 0) {
          logEvent('info', 'pending_replies_cancelled', { chat: hashChatId(msg.chatId), count: cancelled.length, by: 'owner_message' });
        }
      }
    }
    // #495: an edit/delete that arrived before this original applied on
    // save; emit its events now. The fresh job's turn refreshes the focal
    // text from the store, so no separate replan is needed here.
    if (persisted.correction) {
      correctionSideEffects({
        kind: persisted.correction.kind, chatId: msg.chatId, messageId: msg.id,
        message: persisted.correction.message,
        historical: delivery?.historical === true || delivery?.replayed === true,
      });
    }
    // The reopen and webhook are committed; notify the live cockpit.
    if (persisted.reopened) {
      sse.broadcast('chat_updated', { chatId: msg.chatId, conversationStatus: 'open', reopened: true });
    }

    if (!eligible || !persisted.created || !persisted.job) return;
    // Claim before pushing: if the process dies while the message sits in the
    // RAM burst buffer, the lease expires and the recovery sweep re-drives it.
    const claimed = memoryStore.getInboundJobLedger().claim(persisted.job.id, inboundOwner);
    if (claimed) burstAccumulator.push(msg);
    // A rejected push (intake stopped) is safe: the durable job's lease
    // expires and recovery re-drives the work on this or the next process.
  };

  // WA-005: re-drive durable inbound jobs whose owner died mid-flight.
  const inboundOwner = 'inbound-' + process.pid + '-' + Date.now();
  const recoverInboundJobs = () => {
    try {
      const ledger = memoryStore.getInboundJobLedger();
      ledger.recoverExpiredLeases();
      for (const job of ledger.due()) {
        if (job.provenance?.shadow && !shadowIngress) continue;
        const claimed = ledger.claim(job.id, inboundOwner);
        if (!claimed) continue;
        if (claimed.provenance?.shadow) {
          shadowIngress?.finishClaim(claimed, Date.now());
        } else if (!burstAccumulator.push(claimed.payload)) return;
      }
    } catch (err) {
      logEvent('warn', 'inbound_recovery_sweep_failed', { error: describeError(err) });
    }
  };
  recoverInboundJobs();
  const inboundRecoveryTimer = setInterval(recoverInboundJobs, 5000);
  inboundRecoveryTimer.unref();

  // #452: retention lifecycle for the operational ledgers — a deferred boot
  // sweep, then one batched sweep per policy interval (6h by default).
  const retentionScheduler = new RetentionScheduler({
    runSweep: (policy, sweepOptions) => memoryStore.runRetentionSweep(policy, sweepOptions),
    diagnostics,
    onVacuum: () => memoryStore.checkpointAndVacuum(),
    onSweep: (report) => sse.broadcast('retention_sweep', {
      ok: report.ok,
      emptied: report.tables.reduce((sum, t) => sum + t.emptied, 0),
      deleted: report.tables.reduce((sum, t) => sum + t.deleted, 0),
      budgetExhausted: report.budgetExhausted,
    }),
  });
  retentionScheduler.start();
  // #415: held stand-down drafts expire with the service window; the sweep is
  // idempotent and lazy reads expire too, so a missed tick never sends a stale draft.
  const expireHeldDrafts = () => {
    try {
      const expired = memoryStore.expirePendingDrafts();
      if (expired.length === 0) return;
      logEvent('info', 'held_drafts_expired', { count: expired.length });
      for (const draftId of expired) sse.broadcast('draft_updated', { draftId, status: 'expired' });
    } catch (err) {
      logEvent('warn', 'held_draft_expiry_failed', { error: describeError(err) });
    }
  };
  expireHeldDrafts();
  const heldDraftExpiryTimer = setInterval(expireHeldDrafts, 60_000);
  heldDraftExpiryTimer.unref();

  // #503: one resolver (one cache) for ledger sends, direct socket sends,
  // and Meta broadcasts. Meta generates previews server-side, so the Meta
  // outcome only asserts preview_url; Baileys previews ride guardedFetch.
  const linkPreviewResolver = createLinkPreviewResolver({
    enabled: () => moderatorAgent.getPersona().linkPreviews !== false,
    transport: transportMode === 'meta-cloud' ? 'meta' : 'baileys',
  });
  // #497: poll lifecycle — votes become deterministic intent (catalog
  // event + automations + live tally), never a moderator turn. Expiry is
  // swept on the same cadence as held drafts; vote-time expiry inside the
  // store makes a missed tick harmless.
  const runPollAutomationActions = async (
    chatId: string,
    event: 'poll_vote' | 'poll_closed',
    pollSelection?: Parameters<typeof runPollAutomations>[0]['pollSelection'],
    pollResults?: Parameters<typeof runPollAutomations>[0]['pollResults'],
  ): Promise<void> => {
    const crmStore = memoryStore.getCrmStore();
    if (!crmStore.listAutomations().some((rule) => rule.enabled)) return;
    let autoReplyIndex = 0;
    try {
      await runPollAutomations({
        crmStore,
        memoryStore,
        // #458 slice 3: poll-driven stage moves feed flywheel stage accounting too.
        onStageTransition: flywheelStore
          ? (input) => flywheelStore?.recordTurnEvent({ brandId: learningBrandId, kind: 'stage_transition', ...input })
          : undefined,
        chatId,
        event,
        pollSelection,
        pollResults,
        sendText: async (targetChatId, text) => {
          const sendIntents = deferredServices.sendIntents;
          if (!sendIntents) return { disposition: 'failed' as const, state: 'unavailable' };
          const replyIdx = ++autoReplyIndex;
          let dispatch: AutomationReplyDispatch = { disposition: 'unknown', state: 'dispatch_incomplete' };
          await rateLimiter.enqueue(targetChatId, async () => {
            const sent = await sendIntents.sendText({
              sourceKind: 'autopilot',
              sourceId: `${chatId}:${pollSelection?.pollMessageId ?? pollResults?.pollMessageId ?? 'poll'}:poll-automation:${replyIdx}`,
              sourceRevision: 1,
              actionKind: 'text',
              chatId: targetChatId,
              text,
              policyRevision: moderatorAgent.getPolicy().version
            });
            dispatch = { disposition: classifySendState(sent.intent.state), intentId: sent.intent.id, state: sent.intent.state };
            sse.broadcast('chat_updated', { chatId: targetChatId });
          });
          return dispatch;
        },
        sendPoll: async (targetChatId, payload) => {
          const sendIntents = deferredServices.sendIntents;
          if (!sendIntents) return;
          const replyIdx = ++autoReplyIndex;
          await rateLimiter.enqueue(targetChatId, async () => {
            await sendIntents.sendPoll({
              sourceKind: 'autopilot',
              sourceId: `${chatId}:${pollSelection?.pollMessageId ?? pollResults?.pollMessageId ?? 'poll'}:poll-automation-poll:${replyIdx}`,
              sourceRevision: 1,
              actionKind: 'poll',
              chatId: targetChatId,
              text: payload.question,
              poll: payload,
              policyRevision: moderatorAgent.getPolicy().version
            });
            sse.broadcast('chat_updated', { chatId: targetChatId });
          });
        },
      });
    } catch (err) {
      logEvent('warn', 'poll_automation_failed', { error: describeError(err) });
    }
  };

  const handlePollVote = (event: WhatsAppPollVoteEvent): void => {
    try {
      const pollStore = memoryStore.getPollStore();
      const context = pollStore.getPollDecryptionContext(event.chatId, event.pollMessageId);
      if (!context) {
        // Unknown poll or missing secret: count it when the poll is known,
        // never invent a tally for a poll we cannot verify.
        if (pollStore.getResults(event.chatId, event.pollMessageId)) {
          pollStore.noteUndecryptable(event.chatId, event.pollMessageId);
        } else {
          logEvent('warn', 'poll_vote_unknown_poll', { chat: hashChatId(event.chatId) });
        }
        return;
      }
      const mapping = mapPollVoteHashes(context.options, context.selectableCount, event.selectedHashes);
      if (!mapping.ok) {
        pollStore.noteInvalid(event.chatId, event.pollMessageId);
        logEvent('warn', 'poll_vote_invalid', { reason: mapping.reason });
        return;
      }
      const wasOpen = pollStore.getResults(event.chatId, event.pollMessageId)?.state === 'open';
      const selection = pollStore.recordVote({
        chatId: event.chatId,
        pollMessageId: event.pollMessageId,
        voterJid: event.voterJid,
        selectedIndexes: mapping.indexes,
        votedAtMs: event.votedAtMs,
        nowMs: Date.now(),
      });
      const results = pollStore.getResults(event.chatId, event.pollMessageId);
      if (results) sse.broadcast('poll_updated', { chatId: event.chatId, pollMessageId: event.pollMessageId, results });
      if (selection.status === 'applied') {
        emitCatalog(mapPollVoted(event.chatId, selection), 'baileys');
        void runPollAutomationActions(event.chatId, 'poll_vote', selection, results);
      }
      if (wasOpen && results?.state === 'expired') {
        emitCatalog(mapPollClosed({
          chatId: event.chatId, pollMessageId: event.pollMessageId, reason: 'expired',
          totalVoters: results.totalVoters,
          tallies: results.options.map((option) => ({ index: option.index, votes: option.votes })),
          closedAt: results.closedAt,
        }), 'baileys');
        void runPollAutomationActions(event.chatId, 'poll_closed', undefined, results);
      }
    } catch (err) {
      logEvent('warn', 'poll_vote_handle_failed', { error: describeError(err) });
    }
  };

  const expirePolls = () => {
    try {
      const expired = memoryStore.getPollStore().expireDue(Date.now());
      for (const results of expired) {
        sse.broadcast('poll_updated', { chatId: results.chatId, pollMessageId: results.pollMessageId, results });
        emitCatalog(mapPollClosed({
          chatId: results.chatId, pollMessageId: results.pollMessageId, reason: 'expired',
          totalVoters: results.totalVoters,
          tallies: results.options.map((option) => ({ index: option.index, votes: option.votes })),
          closedAt: results.closedAt,
        }), 'baileys');
        void runPollAutomationActions(results.chatId, 'poll_closed', undefined, results);
      }
    } catch (err) {
      logEvent('warn', 'poll_expiry_failed', { error: describeError(err) });
    }
  };
  expirePolls();
  const pollExpiryTimer = setInterval(expirePolls, 60_000);
  pollExpiryTimer.unref();

  // WA-023: the Baileys wrapper exists only for the Baileys transport. Meta mode never
  // constructs it, in any profile.
  if (runtimeProfile.baileysWrapperEnabled(transportMode)) {
    // #494: resolve the egress proxy once at composition. An invalid
    // config reaches the client, which refuses to connect (fail-closed)
    // while the dashboard stays up so the owner can see and fix it.
    const egressProxy = resolveEgressProxyConfig(process.env);
    if (egressProxy.kind === 'configured') {
      logEvent('info', 'whatsapp_egress_proxy_configured', { endpoint: describeEgressProxy(egressProxy.config) });
    } else if (egressProxy.kind === 'invalid') {
      logEvent('error', 'whatsapp_egress_proxy_invalid', { error: egressProxy.error });
    }
    let lastCatalogConnectionKey = '';
    let lastCatalogPairingCredential = '';
    // #502: the registry exists before the socket so no label event can land
    // before the sync service is composed; the service adopts it below.
    const labelRegistry = new BaileysLabelRegistry();
    const socketOptions: Omit<WhatsAppSocketOptions,'socketFactory'|'authStateFactory'> = {
    sessionDir: join(dataDir, DATA_DIRECTORIES.session.dir),
    audioTranscriber,
    egressProxy,
    resolveLinkPreview: (text) => linkPreviewResolver.resolve(text),
    onStateChange: (state) => {
      logEvent('info', 'whatsapp_state_changed', { state: state.state, egress: egressProxy.kind === 'configured' ? 'proxy' : 'direct' });
      transportHealth.recordState(state.state, Date.now());
      sse.broadcast('state_change', state);
      // #492: connection lifecycle to catalog subscribers. State changes
      // dedupe on the mapped state; QR rotations dedupe on the credential
      // value locally (the credential itself never leaves the process).
      for (const emission of mapBaileysPairingState(state, egressProxy.kind === 'configured' ? 'proxy' : 'direct')) {
        if (emission.event === 'connection.state_changed') {
          const key = `${String(emission.data.state)}:${String(emission.data.rawState)}`;
          if (key === lastCatalogConnectionKey) continue;
          lastCatalogConnectionKey = key;
        } else {
          const credential = state.qrDataUrl ?? state.pairingCode ?? '';
          if (!credential || credential === lastCatalogPairingCredential) continue;
          lastCatalogPairingCredential = credential;
        }
        emitCatalog(emission, 'baileys');
      }
      if (state.state === 'connected') {
        // #257: pairing/first connection anchors the warm-up age.
        memoryStore.getOutboundBudgetStore().noteAccountSeen(BAILEYS_ACCOUNT_KEY, Date.now());
        void sendIntents?.dispatchDue().catch((error) => logEvent('warn', 'delivery_resume_failed', { error: describeError(error) }));
        // #502: labels have synced through app-state; run the initial pass.
        deferredServices.labelSync?.notifyConnected();
      }
      // #257: unexpected disconnects and terminal transport failures feed
      // the auto-pause rules; a deliberate owner disconnect is not a signal.
      if (state.state === 'disconnected') {
        deferredServices.outboundGate?.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'disconnect' });
      } else if (state.state === 'failed') {
        deferredServices.outboundGate?.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'restriction' });
      }
    },
    onMessageStatus: ({ chatId, messageId, status, receipt }) => {
      if (status !== 'pending') transportHealth.recordReceipt(Date.now());
      if (status !== 'pending') sendIntents?.receipt(chatId, messageId, status);
      if (status === 'delivered' || status === 'read') broadcastOrchestrator?.onMessageReceipt(messageId, status);
      // #493: a delivery receipt proves the number is registered.
      if (status === 'delivered' || status === 'read') deferredServices.verification?.recordReceipt(chatId);
      const persistedStatus = memoryStore.updateMessageStatus(chatId, messageId, status);
      if (persistedStatus) sse.broadcast('message_status', { chatId, messageId, status: persistedStatus });
      // #492: receipts/statuses to catalog subscribers (pending is not a
      // provider-confirmed status and stays internal).
      const kind = receipt ?? (status === 'delivered' || status === 'read' ? status : status === 'sent' ? 'sent' : undefined);
      if (kind) emitCatalog(mapBaileysReceipt({ chatId, messageId, receipt: kind }), 'baileys');
    },
    onReaction: ({ chatId, messageId, emoji, fromMe }) => {
      memoryStore.addReaction(chatId, messageId, emoji);
      sse.broadcast('message_reaction', { chatId, messageId, emoji });
      sse.broadcast('chat_updated', { chatId });
      // #504 final: reactions reach catalog subscribers (the Chatwoot
      // mirror above all). Customer reactions emit message.reaction;
      // owner reactions from the phone emit message.sent as a reaction
      // dispatch. #504 remainder: removals (empty emoji) emit too, as
      // explicit retractions a mirror can surface honestly.
      if (fromMe) {
        emitCatalog(mapMessageSent({
          chatId, text: emoji, status: 'sent', sourceKind: 'ui', sourceId: `phone-reaction:${messageId}`,
          actionKind: 'reaction', reactionEmoji: emoji, reactionTargetMessageId: messageId,
          ...(emoji ? {} : { reactionRemoved: true }),
        }), 'baileys');
      } else {
        emitCatalog(mapMessageReaction({
          chatId, messageId, reactionEmoji: emoji, ...(emoji ? {} : { reactionRemoved: true }),
        }), 'baileys');
      }
    },
    // #495: sender edits correct stored history and replan stale replies.
    onMessageEdit: (event, metadata) => {
      const historical = metadata?.historical === true;
      const result = memoryStore.applyMessageEdit(event.chatId, event.messageId, {
        text: event.text, editedAt: event.editedAt, actor: event.sender, fromMe: event.fromMe,
      });
      if (result.applied && result.message) {
        correctionSideEffects({
          kind: 'edit', chatId: event.chatId, messageId: event.messageId,
          message: result.message, historical, sender: event.sender,
        });
        return;
      }
      // A history-only original: materialize the corrected message so the
      // stored history is complete (the buffered edit applies on save).
      if (result.buffered && historical && event.fallbackMessage) {
        const saved = memoryStore.saveInboundMessageWithJob(event.fallbackMessage, {
          createJob: false, trackLifecycle: false,
        });
        if (saved.message && saved.isNew) {
          sse.broadcast('new_message', saved.message);
          sse.broadcast('chat_updated', { chatId: event.chatId });
        }
      }
    },
    // #495: sender deletes tombstone the message and withdraw stale work.
    onMessageDelete: (event, metadata) => {
      const result = memoryStore.applyMessageDelete(event.chatId, event.messageId, {
        deletedAt: event.deletedAt, actor: event.sender, fromMe: event.fromMe,
      });
      if (result.applied && result.message) {
        correctionSideEffects({
          kind: 'delete', chatId: event.chatId, messageId: event.messageId,
          message: result.message, historical: metadata?.historical === true, sender: event.sender,
        });
      }
    },
    // #501 slice 3: join-request events feed the durable queue; the service
    // is constructed after the client, so route through deferredServices
    // like the group-metadata inbound refresh does.
    onGroupJoinRequest: (event) => {
      void deferredServices.groupAdmin?.ingestJoinRequestEvent(event).catch((error: unknown) => {
        logEvent('warn', 'group_join_request_ingest_failed', {
          chat: hashChatId(event.groupId),
          error: describeError(error),
        });
      });
    },
    onCall: (event) => {
      void deferredServices.callHandler?.handle(event);
    },
    // #496: presence feeds turn taking and the catalog. Events fire on
    // transitions only; the tracker itself is never persisted.
    onPresence: (event) => {
      const changed = presenceTracker.record(event.chatId, event.presence, Date.now());
      if (changed) {
        emitCatalog({
          event: 'presence.updated',
          data: {
            chatId: event.chatId, presence: event.presence,
            ...(event.lastSeenAt !== undefined ? { lastSeenAt: event.lastSeenAt } : {})
          }
        }, 'baileys');
      }
    },
    // #331: read live so a settings change applies without a restart.
    presenceMode: () => moderatorAgent.getPersona().presenceMode ?? 'always_online',
    // #499: per-viewer receipts on our own Status posts.
    onStatusReceipt: (event) => {
      deferredServices.statusService?.onStatusReceipt(event);
    },
    // #497: poll wiring — register creations durably, decrypt votes with
    // the stored secret, and turn applied votes into deterministic intent.
    onPollMessage: (event) => {
      try {
        memoryStore.getPollStore().registerPoll({
          chatId: event.chatId,
          pollMessageId: event.pollMessageId,
          creatorJid: event.creatorJid,
          payload: event.payload,
          ...(event.messageSecret ? { messageSecret: event.messageSecret } : {}),
          source: 'inbound',
          createdAt: event.timestampMs,
        });
      } catch (err) {
        logEvent('warn', 'poll_register_failed', { error: describeError(err) });
      }
    },
    onPollVote: handlePollVote,
    onPollVoteUndecryptable: ({ chatId, pollMessageId }) => {
      try {
        memoryStore.getPollStore().noteUndecryptable(chatId, pollMessageId);
      } catch (err) {
        logEvent('warn', 'poll_undecryptable_note_failed', { error: describeError(err) });
      }
    },
    pollDecryptionContext: async (chatId, pollMessageId) => {
      const context = memoryStore.getPollStore().getPollDecryptionContext(chatId, pollMessageId);
      return context ? { creatorJid: context.creatorJid, secret: context.secret } : null;
    },
    onLabelEvent: (event) => {
      // #502: before the service is composed the registry still records the
      // event, so the initial reconcile plans against everything the phone sent.
      if (deferredServices.labelSync) void deferredServices.labelSync.handleLabelEvent(event);
      else labelRegistry.apply(event);
    },
    onTeamProviderMessage: event => {
      try {
        participantAuthorization?.accept(event);
      } catch (err) {
        logEvent('warn', 'team_provider_message_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    // #504: capture inbound media bytes only while the Chatwoot mirror wants them.
    mediaCaptureEnabled: () => {
      const settings = memoryStore.getChatwootStore().getSettings();
      return settings.enabled && settings.mediaMirror;
    },
    onMessage: handleInboundMessage,
    onDroppedMessage: ({ reason, raw, historical, messageId }) => {
      const archive = memoryStore.getWebhookArchive();
      const now = Date.now();
      try {
        const recorded = archive.record({
          provider: 'baileys',
          rawBody: JSON.stringify(raw),
          headers: {},
          receivedAt: now,
          dedupeKey: messageId ? `baileys:${messageId}` : undefined,
          historical
        });
        if (recorded.created) {
          archive.markAttemptFailed(recorded.row.id, reason, classifyFailure({ code: reason }), now, reason);
        }
        const rawKey = isRecord(raw) && isRecord(raw.key) ? raw.key : undefined;
        archive.linkContacts(recorded.row.id, [rawKey?.remoteJid, rawKey?.participant].filter(
          (jid): jid is string => typeof jid === 'string' && jid.length > 0
        ));
      } catch (error) {
        logEvent('warn', 'inbound_archive_baileys_drop_failed', { error: describeError(error) });
      }
    }
    };
    whatsappClient = new WhatsAppSocketClient(options.baileys ? {...socketOptions,...options.baileys} : socketOptions);
    // #502: two-way label/tag sync. The writer rides the socket client's
    // label methods (honest errors when a port lacks them); every CRM tag
    // write reaches the phone through the store's mutation hook.
    const labelWriterClient = whatsappClient;
    const labelSyncService = new LabelSyncService({
      registry: labelRegistry,
      writer: {
        upsertLabel: (label) => labelWriterClient.upsertWhatsAppLabel(label),
        addChatLabel: (chatId, labelId) => labelWriterClient.addChatLabel(chatId, labelId),
        removeChatLabel: (chatId, labelId) => labelWriterClient.removeChatLabel(chatId, labelId),
      },
      crmStore: memoryStore.getCrmStore(),
      knownChats: () => new Set(memoryStore.listDossiers().map((dossier) => dossier.chatId)),
      emitCatalog,
      publishSse: (event, data) => sse.broadcast(event, data),
      transport: 'baileys',
    });
    labelSync = labelSyncService;
    deferredServices.labelSync = labelSyncService;
    memoryStore.getCrmStore().onTagMutation = (mutation) => { void labelSyncService.handleTagMutation(mutation); };
    labelSyncService.startPeriodic(6 * 60 * 60_000);
    // The CEO and the team can write from a LID chat that carries no phone number; let the
    // transport match those chats to the numbers saved in Settings and the Team tab.
    whatsappClient.setKnownPhonesProvider(() => [
      ceoSettings.getSettings().ceoPhone ?? '',
      ...ceoSettings.listRoster(true).map((member) => member.phone),
    ]);
  }

  // #580: older-history fetch orchestration. Meta mode composes the
  // service without a fetcher so every surface answers unsupported
  // honestly instead of pretending parity.
  const historyBackfill = new HistoryBackfillService({
    store: memoryStore,
    transportMode,
    fetcher: whatsappClient
      ? (chatId, count, anchor) => whatsappClient.fetchOlderHistory(chatId, count, anchor)
      : undefined,
    onCoverageUpdated: (coverage) => {
      emitCatalog(mapHistoryCoverageUpdated(coverage, 'fetch'), 'baileys');
      sse.broadcast('chat_updated', { chatId: coverage.chatId });
    },
  });

  // #451: silent-dead session watchdog. Baileys sockets recycle through the
  // client's generation machinery (bounded, durable cap, no credential
  // flush); Meta mode has no socket, so the same signal alerts directly.
  if (transportMode === 'meta-cloud') transportHealth.recordState('meta-cloud', Date.now());
  const muteWatchdog = new MuteWatchdog({
    mode: transportMode,
    store: transportHealth,
    getEvidence: (now) => memoryStore.getSendLedger().getMuteEvidence(now),
    recycle: whatsappClient ? () => whatsappClient.recycle() : undefined,
    onAlert: (alert) => sse.broadcast('transport_alert', alert),
    onAlertResolved: () => sse.broadcast('transport_alert_resolved', {}),
  });
  if (options.autoConnect) muteWatchdog.start();

  /**
   * #463: stamp where the conversation came from, at the moment the inbound arrives.
   * Evidence order: a Meta ctwa referral is platform-attested and records first; a
   * funnel ref token in the message text binds its pending click next (kept as a
   * later touch when the referral already claimed the origin); organic is the
   * default only when neither produced a touch. A capture failure never drops a
   * customer message, but it is logged, not swallowed.
   */
  const recordAttribution = (event: {
    chatId: string; timestampMs: number; attribution?: CtwaAttribution; text?: string;
  }): void => {
    if ((!captureAttribution && !funnelCaptureBrandId) || !attributionStore || !brandId ||
        isWhatsAppServiceChat(event.chatId)) return;
    const now = Date.now();
    if (event.timestampMs > now || now - event.timestampMs > 24 * 60 * 60_000) return;
    try {
      const context = { brandId, chatId: event.chatId, capturedAt: event.timestampMs };
      let captured = false;
      if (event.attribution && captureAttribution) {
        captured = captureMetaReferral(attributionStore, context, event.attribution).captured;
      }
      if (funnelCaptureBrandId && event.text) {
        const bound = bindFunnelRef(attributionStore, {
          brandId, chatId: event.chatId, text: event.text, now,
        });
        captured = captured || bound.bound;
      }
      if (!captured) captureOrganic(attributionStore, context);
    } catch {
      logEvent('warn', 'attribution_capture_failed');
    }
  };

  const handleMetaEvent = async (event: MetaCloudWebhookEvent, source: MetaCloudDeliverySource): Promise<void> => {
    // A replay proves only that stored work was drained, not that the provider is reachable now.
    if (source === 'live') {
      const receivedAt = Date.now();
      transportHealth.recordInbound(receivedAt);
      if (event.kind === 'receipt') transportHealth.recordReceipt(receivedAt);
    }
    if (event.kind === 'interactive_reply') {
      if (!recipientDirectory || !brandId || isWhatsAppServiceChat(event.chatId)) return;
      const alias = recipientDirectory.resolve({ brandId, jid: event.chatId });
      if (alias?.kind !== 'direct' || memoryStore.getMessage(event.chatId, event.nativeMessageId)) return;
      const recipient = recipientDirectory.bindRecipient({ brandId, jid: event.chatId });
      let message: ChatMessage | undefined;
      let bookingJob: { id: string } | undefined;
      // #461: a booking tap must reach the moderator to hold/confirm through
      // the agenda, so it persists with an inbound job carrying the
      // selection; every other tap keeps the advisory native-choice record.
      const persistBookingTap = (selection: InteractiveSelection): void => {
        const persisted = memoryStore.saveInboundMessageWithJob({
          id: event.nativeMessageId, chatId: event.chatId, sender: event.chatId, text: selection.selectedTitle,
          timestamp: event.timestampMs, isFromMe: false, type: 'text', replyToId: event.quotedMessageId,
          interactiveSelection: selection,
        }, { createJob: true });
        if (!persisted.isNew || !persisted.message) throw new Error('Interactive selection could not be persisted');
        message = persisted.message;
        bookingJob = persisted.job;
      };
      memoryStore.getSendLedger().consumeInteractiveReply({
        recipient, transportAccountId: metaConfig.phoneNumberId, nativePromptId: event.quotedMessageId,
        providerTimestamp: event.timestampMs, receivedAt: Date.now(), tap: event.tap
      }, (selection) => {
        if (isBookingSelectionId(selection.selectedId)) {
          persistBookingTap(selection);
          return;
        }
        const nativeChoice = toNativeChoiceReceipt(selection);
        if (!nativeChoice) throw new Error('Invalid native choice receipt');
        const persisted = memoryStore.saveInboundMessageWithJob({
          id: event.nativeMessageId, chatId: event.chatId, sender: event.chatId, text: selection.selectedTitle,
          timestamp: event.timestampMs, isFromMe: false, type: 'text', replyToId: event.quotedMessageId, nativeChoice
        }, { createJob: false });
        if (!persisted.isNew || !persisted.message) throw new Error('Interactive selection could not be persisted');
        message = persisted.message;
      }, (selection) => {
        // #492: tap outcomes reach catalog subscribers; rejected taps
        // carry the resolver status and never drive deterministic actions.
        emitCatalog(mapInteractiveSelection(event.chatId, event.nativeMessageId, selection), 'meta-cloud');
        if (selection.status === 'matched') {
          emitCatalog({
            event: 'message.received',
            data: {
              chatId: event.chatId, messageId: event.nativeMessageId, text: selection.selectedTitle,
              messageType: 'text', timestamp: event.timestampMs,
            },
          }, 'meta-cloud');
        }
        // #461: a stale or expired booking tap still reaches the moderator,
        // which re-offers fresh verified slots instead of booking blind.
        if (!message && isBookingSelectionId(selection.selectedId) &&
            (selection.status === 'stale_prompt' || selection.status === 'expired_prompt')) {
          persistBookingTap(selection);
        }
      });
      if (message) sse.broadcast('new_message', message);
      if (bookingJob && message) {
        const claimed = memoryStore.getInboundJobLedger().claim(bookingJob.id, inboundOwner);
        if (claimed) burstAccumulator.push(message);
      }
      return;
    }
    if (event.kind === 'inbound_reaction') {
      // #504 final: Meta reactions join the same reaction surface as
      // Baileys — stored, broadcast, and catalogued for mirrors. #504
      // remainder: an empty emoji is a removal and catalogues as an
      // explicit retraction, never as silence.
      memoryStore.addReaction(event.chatId, event.targetMessageId, event.emoji);
      sse.broadcast('message_reaction', { chatId: event.chatId, messageId: event.targetMessageId, emoji: event.emoji });
      sse.broadcast('chat_updated', { chatId: event.chatId });
      emitCatalog(mapMessageReaction({
        chatId: event.chatId, messageId: event.targetMessageId, reactionEmoji: event.emoji,
        ...(event.emoji ? {} : { reactionRemoved: true }),
      }), 'meta-cloud');
      return;
    }
    if (event.kind === 'unsupported_content') {
      // WA-024: surface unsupported inbound content explicitly; never fake
      // parity by routing it into the text pipeline.
      logEvent('warn', 'meta_unsupported_content', {
        chatId: event.chatId, messageType: event.messageType, nativeMessageId: event.nativeMessageId
      });
      sse.broadcast('unsupported_content', {
        chatId: event.chatId, messageId: event.nativeMessageId, messageType: event.messageType
      });
      return;
    }
    if (event.kind === 'inbound_media') {
      // #259: Meta media joins the Baileys pipeline: voice notes are downloaded and
      // transcribed, other media carries its caption or a label.
      const client = metaClient;
      if (!client) throw new Error('Meta Cloud transport is not initialized');
      recordAttribution({ ...event, text: event.media.caption });
      const { message, audio } = await metaInboundMediaMessage(event, {
        download: (mediaId, capBytes) => client.downloadMedia(mediaId, capBytes),
        transcriber: audioTranscriber,
        limiter: sharedMediaLimiter,
        alreadyStored: !!memoryStore.getMessage(event.chatId, event.nativeMessageId),
        // #504: capture non-audio bytes only while the Chatwoot mirror wants them.
        captureMedia: (() => {
          const settings = memoryStore.getChatwootStore().getSettings();
          return settings.enabled && settings.mediaMirror;
        })()
      });
      if (audio) {
        logEvent(audio === 'transcribed' || audio === 'skipped_duplicate' ? 'info' : 'warn', 'meta_inbound_audio', {
          chat: hashChatId(event.chatId), outcome: audio
        });
      }
      await handleInboundMessage(event.quotedMessageId ? { ...message, replyToId: event.quotedMessageId } : message, {
        historical: false,
        // This callback is reached only after signature, WABA and phone-number checks.
        replyContext: event.replyContext ?? 'standalone',
        provenance: brandId ? {
          provider: 'meta-cloud',
          providerMessageId: event.nativeMessageId,
          transportAccountId: metaConfig.phoneNumberId,
          brandId
        } : undefined
      });
      return;
    }
    if (event.kind === 'inbound_shareable') {
      // #622: pins and cards join the pipeline as typed messages with the
      // outbound summary text; the payload rides beside it for the cockpit.
      recordAttribution(event);
      const firstCard = event.contacts?.[0];
      await handleInboundMessage({
        id: event.nativeMessageId,
        chatId: event.chatId,
        sender: event.chatId,
        text: event.location
          ? renderLocationSummary(event.location)
          : firstCard
            ? renderContactSummary(firstCard)
            : event.contacts ? '👤 [بطاقة تواصل]' : '📍 [موقع]',
        timestamp: event.timestampMs,
        isFromMe: false,
        type: event.contacts ? 'contact' : 'location',
        ...(event.location ? { location: event.location } : {}),
        ...(firstCard ? { contact: firstCard } : {}),
        ...(event.contacts && event.contacts.length > 1 ? { sharedContacts: event.contacts } : {}),
        ...(event.droppedContactCards ? { droppedContactCards: event.droppedContactCards } : {}),
        ...(event.quotedMessageId ? { replyToId: event.quotedMessageId } : {})
      }, {
        historical: false,
        replyContext: event.replyContext ?? 'standalone',
        provenance: brandId ? {
          provider: 'meta-cloud',
          providerMessageId: event.nativeMessageId,
          transportAccountId: metaConfig.phoneNumberId,
          brandId
        } : undefined
      });
      return;
    }
    if (event.kind === 'inbound_text' && participantAuthorization && TEAM_PROVIDER_COMMAND.test(event.text)) {
      // #260 slice 3: reserved team consent commands never enter the reply path. They reach the
      // participant authority only after the webhook's signature, WABA and phone-number checks.
      if (event.text.length <= 256 && metaReceivingAccount && /^\d{8,15}@s\.whatsapp\.net$/.test(event.chatId)) {
        try {
          participantAuthorization?.accept({ accountJid: metaReceivingAccount, phoneJid: event.chatId, lidJid: null,
            messageId: event.nativeMessageId, observedAt: event.timestampMs, text: event.text });
        } catch (err) {
          logEvent('warn', 'team_provider_message_error', { error: describeError(err) });
        }
      }
      return;
    }
    if (event.kind === 'inbound_text') {
      recordAttribution(event);
      await handleInboundMessage({
        id: event.nativeMessageId,
        chatId: event.chatId,
        sender: event.chatId,
        text: event.text,
        timestamp: event.timestampMs,
        isFromMe: false,
        type: 'text',
        ...(event.quotedMessageId ? { replyToId: event.quotedMessageId } : {})
      }, {
        historical: false,
        // This callback is reached only after signature, WABA and phone-number checks.
        replyContext: event.replyContext ?? 'standalone',
        provenance: brandId ? {
          provider: 'meta-cloud',
          providerMessageId: event.nativeMessageId,
          transportAccountId: metaConfig.phoneNumberId,
          brandId
        } : undefined
      });
      return;
    }
    // #417: Meta template lifecycle changes update the synced store that
    // broadcast preflight gates on.
    if (event.kind === 'template_status_update') {
      const updated = memoryStore.getMetaTemplateStore().applyStatusUpdate({
        name: event.templateName, language: event.languageCode,
        providerStatus: event.providerStatus, providerId: event.providerTemplateId,
        reason: event.reason,
      }, Date.now());
      logEvent('info', 'meta_template_status_updated', {
        template: updated.name, language: updated.language, status: updated.status,
      });
      sse.broadcast('template_status_updated', {
        templateName: updated.name, languageCode: updated.language, status: updated.status,
      });
      emitCatalog(mapMetaTemplateEvent(event, updated.status), 'meta-cloud');
      return;
    }
    if (event.kind === 'template_quality_update') {
      memoryStore.getMetaTemplateStore().applyQualityUpdate({
        name: event.templateName, language: event.languageCode, qualityScore: event.qualityScore,
      }, Date.now());
      sse.broadcast('template_quality_updated', {
        templateName: event.templateName, languageCode: event.languageCode, qualityScore: event.qualityScore,
      });
      emitCatalog(mapMetaTemplateEvent(event), 'meta-cloud');
      return;
    }
    if (event.kind === 'receipt') {
      sendIntents.receipt(event.chatId, event.nativeMessageId, event.status);
      if (event.status === 'delivered' || event.status === 'read') {
        broadcastOrchestrator?.onMessageReceipt(event.nativeMessageId, event.status);
        deferredServices.verification?.recordReceipt(event.chatId);
      }
      const persistedStatus = memoryStore.updateMessageStatus(
        event.chatId, event.nativeMessageId, event.status
      );
      if (persistedStatus) {
        sse.broadcast('message_status', {
          chatId: event.chatId,
          messageId: event.nativeMessageId,
          status: persistedStatus
        });
      }
      emitCatalog(mapMetaStatusEvent(event), 'meta-cloud');
      return;
    }
    sendIntents.deliveryFailed(event.chatId, event.nativeMessageId);
    // #413: Meta's failed-delivery status errors explain why (window closed,
    // undeliverable, template problem) — surface the bounded classification to
    // the operator instead of a bare failure.
    if (event.metaError) {
      logEvent('warn', 'meta_delivery_failed', {
        chat: hashChatId(event.chatId),
        code: event.metaError.code ?? 0,
        classification: event.metaError.classification,
        nextAction: event.metaError.nextAction
      });
    }
    emitCatalog(mapMetaStatusEvent(event), 'meta-cloud');
    sse.broadcast('message_delivery_failed', {
      chatId: event.chatId, messageId: event.nativeMessageId,
      ...(event.metaError ? {
        metaError: {
          classification: event.metaError.classification,
          summary: event.metaError.summary,
          nextAction: event.metaError.nextAction,
          ...(event.metaError.code !== undefined ? { code: event.metaError.code } : {}),
          ...(event.metaError.details ? { details: event.metaError.details } : {})
        }
      } : {})
    });
  };

  const metaClient = transportMode === 'meta-cloud'
    ? new MetaCloudApi({
      config: metaConfig,
      fetch: options.metaCloud?.fetch,
      now: options.metaCloud?.now,
      onEvent: handleMetaEvent,
      archive: memoryStore.getWebhookArchive()
    })
    : undefined;

  // Replay sweep: re-drives unfinished accepted archive rows through the
  // same parse+dispatch as live traffic; InboundJobLedger job ids and
  // message-id dedupe keep redelivery idempotent across restarts.
  const webhookReplay = new WebhookReplayService({
    store: memoryStore.getWebhookArchive(),
    extraDeadCount: () => memoryStore.getInboundJobLedger().failedCount(),
    processors: {
      'meta-cloud': async (row) => metaClient ? metaClient.replayArchived(row.id) : 'skipped',
      baileys: async (row) => {
        if (!whatsappClient) return 'skipped';
        const archive = memoryStore.getWebhookArchive();
        const now = Date.now();
        archive.noteReplay(row.id, now);
        const outcome = await whatsappClient.replayArchivedMessage(row.rawBody);
        if (outcome.message && !outcome.dropReason) {
          await handleInboundMessage(outcome.message, { historical: row.historical, replayed: true });
          archive.markProcessed(row.id, now);
          return 'processed';
        }
        const reason = outcome.dropReason ?? 'unknown_drop';
        const updated = archive.markAttemptFailed(
          row.id, reason, classifyFailure({ code: reason }), now, reason
        );
        return updated?.status === 'dead' ? 'dead' : 'error';
      }
    },
    onAlert: (kind, summary) => {
      sse.broadcast('inbound_archive_alert', {
        kind, summary, failedInboundJobs: memoryStore.getInboundJobLedger().failedCount()
      });
      if (kind === 'raised') {
        logEvent('warn', 'inbound_dead_letter_alert', {
          deadArchiveRows: summary.dead,
          failedInboundJobs: memoryStore.getInboundJobLedger().failedCount()
        });
        try {
          const traceId = diagnostics.startTrace();
          diagnostics.recordStage({ traceId, stage: 'received', outcome: 'failed' });
        } catch { /* diagnostics must never break intake */ }
      }
    }
  });
  webhookReplayRef.current = webhookReplay;

  // Meta's 24-hour service window opens with the customer's latest inbound message.
  const lastInboundAtMs = (chatId: string): number => memoryStore.getMessages(chatId, 100)
    .filter(message => !message.isFromMe)
    .reduce((latest, message) => Math.max(latest, message.timestamp), 0);
  // #259: both transports can send voice replies and reactions.
  const voiceTransportReady = metaClient !== undefined || (transportMode === 'baileys' && whatsappClient !== undefined);
  const sendChatReaction = metaClient
    ? (chatId: string, messageId: string, emoji: string) =>
      metaClient.sendReaction({ to: chatId, messageId, emoji, lastInboundAtMs: lastInboundAtMs(chatId) })
    : whatsappClient
      ? (chatId: string, messageId: string, emoji: string) => whatsappClient.sendReaction(chatId, messageId, emoji)
      : undefined;

  // #461 remainder: agenda reminder template sends re-verify at dispatch
  // against live agenda state — the delivery is still live, the booking
  // still stands at the same start, the configured template still matches
  // the intent, and the synced registry still calls it approved. Agenda
  // fails closed with no synced approval record. Reminders are
  // transactional (the customer booked), so proactive quiet hours do not
  // gate them; relevance expires at the appointment start.
  const agendaForTemplateVerify: { current?: ReturnType<MemoryStore['createOwnerAgenda']> } = {};
  const verifyAgendaTemplateAuthorization = async (
    intent: SendIntent, now: number
  ): Promise<VerifiedTemplateAuthorization> => {
    const agenda = agendaForTemplateVerify.current;
    if (!agenda || intent.sourceKind !== 'autopilot' || intent.actionKind !== 'template' ||
        !intent.template || !intent.templateEligibility) {
      throw new Error('Trusted agenda template authorization is unavailable');
    }
    const context = agenda.reminderDispatchContext(intent.sourceId);
    if (!context) throw new Error('Agenda reminder delivery no longer exists');
    const { delivery, reservation, chatId: reminderChatId } = context;
    const configured = agenda.reminderTransports().whatsappTemplate;
    const record = memoryStore.getMetaTemplateStore().getTemplate(intent.template.name, intent.template.languageCode);
    if (delivery.kind !== 'reminder' || delivery.channel !== 'whatsapp' ||
        reminderChatId !== intent.chatId ||
        reservation.status !== 'confirmed' || reservation.startMs !== delivery.startMs ||
        reservation.startMs <= now ||
        !configured || configured.name !== intent.template.name ||
        configured.languageCode !== intent.template.languageCode ||
        !record || record.status !== 'approved' || record.missingSince !== undefined ||
        intent.templateEligibility.consentRef !== `agenda-booking:${reservation.id}` ||
        intent.templateEligibility.optedInAtMs !== delivery.createdAtMs ||
        intent.templateEligibility.sourceWorkflowId !== 'agenda-reminder') {
      throw new Error('Agenda reminder consent, booking or template authorization revoked');
    }
    return {
      consentRef: intent.templateEligibility.consentRef,
      optedInAtMs: delivery.createdAtMs,
      approvedTemplate: { name: record.name, languageCode: record.language },
      sourceWorkflowId: 'agenda-reminder',
      relevant: true,
      relevanceVerifiedAtMs: now,
      relevanceExpiresAtMs: Math.min(reservation.startMs, now + 5 * 60_000),
      quietHours: { from: 0, to: 0, timeZone: 'UTC' },
    };
  };

  // Late-bound agenda handle: the template verifier is wired before the
  // agenda exists, and fails closed until it does.
  const agendaRef: { current?: OwnerAgenda } = {};

  // Maps a ledger outcome to the agenda delivery vocabulary (#461): a
  // dispatch-time template/identity refusal holds the delivery with its
  // reason for the owner; anything else is a bounded transport failure.
  const agendaOutcomeFromIntent = (state: string, intentId: string): AgendaDeliveryOutcome => {
    if (state === 'accepted' || state === 'delivered' || state === 'read') return { state: 'sent' };
    const reason = memoryStore.getSendLedger().getEvents(intentId).at(-1)?.reason ?? '';
    if (/template|authorization|identity|binding/i.test(reason)) {
      return { state: 'held', holdReason: `dispatch_blocked: ${reason.slice(0, 400)}` };
    }
    return { state: 'failed' };
  };

  // The template ledger rechecks fresh owner evidence after the durable intent is claimed.
  // A scheduled trigger, including its original consent reference, never proves eligibility.
  const verifyProactiveTemplateAuthorization = async (
    intent: SendIntent, now: number
  ): Promise<VerifiedTemplateAuthorization> => {
    const source = intent.sourceId.match(/^a08:([a-f0-9]{64})$/);
    if (!source || intent.sourceKind !== 'autopilot' || intent.sourceRevision !== 1 ||
        intent.actionKind !== 'template' || !options.proactiveEligibility ||
        !recipientDirectory || !brandId || !intent.template || !intent.templateEligibility) {
      throw new Error('Trusted proactive template authorization is unavailable');
    }
    const triggerId = source[1];
    if (!triggerId) {
      throw new Error('Trusted proactive template authorization is unavailable');
    }
    const trigger = capabilities.followups.get(triggerId);
    const alias = recipientDirectory.resolve({ brandId, jid: intent.chatId });
    if (!trigger || trigger.status !== 'attempting' || trigger.brandId !== brandId ||
        !alias || alias.kind !== 'direct' || alias.contactId !== trigger.contactId ||
        !trigger.consentRef ||
        trigger.consentRef !== intent.templateEligibility.consentRef ||
        trigger.sourceWorkflowId !== intent.templateEligibility.sourceWorkflowId ||
        trigger.templateRef !== intent.template.name) {
      throw new Error('Proactive source or recipient identity changed');
    }
    const live = await options.proactiveEligibility(trigger, now);
    if (live.channel !== 'meta-cloud' || !Object.is(live.optIn, true) ||
        !Object.is(live.templateApproved, true) || live.contactJid !== intent.chatId ||
        live.optedInAtMs !== intent.templateEligibility.optedInAtMs ||
        live.template?.name !== intent.template.name ||
        live.template?.languageCode !== intent.template.languageCode ||
        !live.relevance || !Object.is(live.relevance.relevant, true) ||
        live.relevance.sourceWorkflowId !== trigger.sourceWorkflowId) {
      throw new Error('Proactive consent, recipient or template authorization revoked');
    }
    return {
      consentRef: trigger.consentRef,
      optedInAtMs: live.optedInAtMs,
      approvedTemplate: {
        name: live.template.name,
        languageCode: live.template.languageCode
      },
      sourceWorkflowId: trigger.sourceWorkflowId,
      relevant: true,
      relevanceVerifiedAtMs: live.relevance.verifiedAtMs,
      relevanceExpiresAtMs: live.relevance.expiresAtMs,
      quietHours: {
        from: live.quietHours.from,
        to: live.quietHours.to,
        timeZone: live.timeZone
      }
    };
  };

  // #257: one outbound budget gate shared by the send-intent layer and
  // broadcasts. Eligibility reads prior inbound history from the store;
  // template consent counts as opt-in at the intent itself.
  // #719: the owner's own number is never held by the gate, and an
  // automatic pause reaches the owner on WhatsApp through the executive sender.
  const ownerChatId = (): string | undefined => {
    const { ceoPhone } = ceoSettings.getSettings();
    return ceoPhone ? `${ceoPhone}@s.whatsapp.net` : undefined;
  };
  const alertOwnerOfPause = createOutboundPauseAlerter({
    ownerChatId,
    send: sendExecutiveText,
    language: () => moderatorAgent.getPersona().language ?? 'en',
  });
  const outboundGate = new OutboundGate({
    store: memoryStore.getOutboundBudgetStore(),
    policy: () => outboundPolicyFromPersona(moderatorAgent.getPersona()),
    hasPriorInbound: (chatId) => memoryStore.getMessages(chatId, 100).some((message) => !message.isFromMe),
    emitCatalog: (event, data) => {
      emitCatalog(mapOutboundBudgetEvent(event, data), 'baileys');
      alertOwnerOfPause(event, data);
    },
    exemptChat: (chatId) => chatId === ownerChatId(),
    campaignReplyRates: campaignReplyRatesFor(memoryStore.getBroadcastStore()),
  });
  deferredServices.outboundGate = outboundGate;
  // #493: one verification service for the send gate, broadcast/import
  // preflight, and the operator surfaces. Baileys probes through the
  // socket's onWhatsApp; Meta Cloud gets no probe (unsupported, honestly
  // reported). LID pairings land in contact identity as observed aliases
  // plus a transport-candidate review — a verified merge still needs the
  // directory's evidence adapters, never this check alone.
  const verification = createWhatsAppVerificationService({
    store: memoryStore.getWhatsAppVerificationStore(),
    ...(whatsappClient && transportMode === 'baileys'
      ? { probe: { verifyBatch: (digits: readonly string[]) => whatsappClient.verifyOnWhatsApp(digits) } }
      : {}),
    getPersona: () => moderatorAgent.getPersona(),
    hasInboundHistory: (chatId) => memoryStore.hasInboundMessage(chatId),
    ...(recipientDirectory && brandId ? {
      captureLid: (phoneJid: string, lidJid: string) => {
        recipientDirectory.observeAlias({ brandId, jid: phoneJid });
        recipientDirectory.observeAlias({ brandId, jid: lidJid });
        const phone = recipientDirectory.resolve({ brandId, jid: phoneJid });
        const lid = recipientDirectory.resolve({ brandId, jid: lidJid });
        const alreadyPaired = phone?.verified === true && lid?.verified === true && phone.contactId === lid.contactId;
        if (!alreadyPaired && !recipientDirectory.hasConflictingProviderPair(brandId, phoneJid, lidJid)) {
          recipientDirectory.queueReview({ brandId, firstJid: phoneJid, secondJid: lidJid, reason: 'transport_candidate' });
        }
      },
    } : {}),
    emitCatalog: (emission) => emitCatalog(emission, 'baileys'),
  });
  deferredServices.verification = verification;

  // #260 slice 2: set once the production host is known (it is built after this service).
  // Until then, and on any deployment without the host, owner and Meta Cloud, team sends deny.
  let teamDeliveryVerifier: TeamDeliveryVerifier | undefined;
  // #211: owner-set quiet hours for automated proactive sends; unset keeps dispatch unchanged.
  const proactiveQuietHours = quietHoursFromEnv();
  const sendIntents = new SendIntentService({
    memoryStore,
    verifyTeamDelivery: (intent, db, at) => teamDeliveryVerifier?.(intent, db, at) === true,
    teamGovernedChat,
    // #211: the same opt-out records conversions honour, rechecked at dispatch.
    consent: (chatId) => conversionSuppression(brandId ?? 'default', chatId),
    quietHours: () => proactiveQuietHours,
    diagnostics,
    outboundGate,
    verification,
    cancelOnNewMessage: () => moderatorAgent.getPersona().cancelOnNewMessage,
    customerTyping,
    // #622: share draft approvals re-read the configured payload from settings.
    resolveSharePayload: (selection) => resolveSharePayload(moderatorAgent.getPersona(), selection),
    brandId: recipientDirectory ? brandId : undefined,
    recipientDirectory,
    interactiveTransport: metaClient && recipientDirectory && brandId ? {
      accountId: metaConfig.phoneNumberId,
      send: (to, payload) => {
        const ledger = memoryStore.getInboundJobLedger();
        const now = Date.now();
        const recent = memoryStore.getMessages(to, 100).find(message => {
          if (message.isFromMe || message.timestamp <= now - 86_400_000 || message.timestamp > now) return false;
          const source = ledger.getJob(InboundJobLedger.jobIdFor(to, message.id))?.provenance;
          return source?.provider === 'meta-cloud' && source.providerMessageId === message.id &&
            source.transportAccountId === metaConfig.phoneNumberId && source.brandId === brandId;
        });
        return metaClient.sendInteractive({ to, payload, lastInboundAtMs: recent?.timestamp ?? 0 });
      }
    } : undefined,
    // #497: native polls ride the Baileys socket; Meta-only deployments
    // leave this unset and poll sends refuse with the capability reason.
    pollTransport: whatsappClient ? {
      send: (chatId, payload) => {
        if (!whatsappClient) throw new Error('WhatsApp client unavailable');
        return whatsappClient.sendPoll(chatId, payload);
      }
    } : undefined,
    sendTemplate: metaClient ? (request) => metaClient.sendTemplate(request) : undefined,
    // #499: Baileys-only status dispatch; absent on Meta Cloud so status
    // intents fail terminally with the honest adapter reason. The budget
    // seam wires the #257 gate: admission resolves at network time (a
    // hold or refusal fails the post with the reason recorded rather
    // than landing stale), and only a landed post is recorded.
    statusDispatch: transportMode === 'baileys' && whatsappClient ? {
      resolveAudience: (postId) => deferredServices.statusService?.resolveAudience(postId)
        ?? { ok: false, reason: 'status_service_unavailable' },
      checkBudget: (request) => {
        const admission = outboundGate.admit({
          accountKey: request.accountId, intentKey: request.postId,
          chatId: 'status@broadcast', sendClass: request.classification,
        });
        return admission.decision === 'allow' ? { ok: true } : { ok: false, reason: admission.reason };
      },
      recordBudget: (request) => {
        outboundGate.recordDispatch({
          accountKey: request.accountId, intentKey: request.postId,
          chatId: 'status@broadcast', sendClass: request.classification,
        });
      },
      prepareMedia: (mediaUrl, kind) => kind === 'image'
        ? fetchGuardedImage(mediaUrl)
        : fetchGuardedStatusVideo(mediaUrl),
      send: (request) => whatsappClient.sendStatusPost({
        kind: request.kind,
        text: request.text,
        ...(request.media ? { media: { bytes: request.media.bytes, mimetype: request.media.mimetype } } : {}),
        ...(request.backgroundColor !== undefined ? { backgroundColor: request.backgroundColor } : {}),
        ...(request.font !== undefined ? { font: request.font } : {}),
        statusJidList: request.statusJidList,
      }),
    } : undefined,
    // One dispatch-time template gate: proactive (A08) intents keep their
    // trigger verifier; agenda intents (#461) verify against live agenda
    // consent/relevance evidence and the synced template lifecycle.
    verifyTemplateEligibility: metaClient
      ? async (intent, now) => {
        if (intent.sourceId.startsWith('rem:')) return verifyAgendaTemplateAuthorization(intent, now);
        // Internal waitlist offers (#461) verify against live offer evidence.
        if (intent.sourceId.startsWith('agenda-offer:')) {
          const agenda = agendaRef.current;
          if (!agenda) throw new Error('Agenda template authorization is unavailable');
          return verifyAgendaOfferTemplateAuthorization(intent, now, {
            settings: () => agenda.messageSettings(),
            registry: (name, language) => ({
              record: memoryStore.getMetaTemplateStore().getTemplate(name, language),
              syncState: memoryStore.getMetaTemplateStore().getSyncState(),
            }),
            evidence: (candidate, atMs) => agenda.templateEvidence(candidate.sourceId, atMs),
          });
        }
        return verifyProactiveTemplateAuthorization(intent, now);
      }
      : undefined,
    prepareText: async (intent, inboundId) => {
      const readReceipts = moderatorAgent.getPersona().readReceipts !== false;
      const typingMs = Math.max(0, intent.simulatedDelayMs ?? 0);
      // #331: the durable timeline records the read mark, so a resume after
      // admission marking (or an earlier bubble) never marks read twice.
      const ledger = memoryStore.getSendLedger();
      const timeline = intent.pacing ?? (intent.batchId ? ledger.batchFirst(intent.id)?.pacing : undefined);
      const alreadyRead = timeline?.readMarkedAt !== undefined;
      if (metaClient) {
        const startedAt = Date.now();
        // Meta's typing indicator necessarily marks the inbound read, so respect the owner's privacy switch.
        if (readReceipts) {
          if (typingMs > 0) await metaClient.sendTypingIndicator(inboundId);
          else if (intent.batchOrdinal === 0 && !alreadyRead) await metaClient.markRead(inboundId);
          if (!alreadyRead && (typingMs > 0 || intent.batchOrdinal === 0)) {
            ledger.markPacingRead(intent.batchId ? ledger.batchFirst(intent.id)?.id ?? intent.id : intent.id, Date.now());
          }
        }
        const remaining = Math.max(0, typingMs - (Date.now() - startedAt));
        if (remaining > 0) await Bun.sleep(remaining);
      } else {
        if (readReceipts && intent.batchOrdinal === 0 && whatsappClient && !alreadyRead) {
          const marked = await whatsappClient.markRead(intent.chatId, inboundId);
          if (marked) ledger.markPacingRead(intent.id, Date.now());
        }
        if (typingMs > 0) await Bun.sleep(typingMs);
      }
    },
    sendText: (chatId, text, sendOptions) => {
      if (!metaClient) {
        if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
        return whatsappClient.sendMessage(chatId, text, sendOptions);
      }
      return metaClient.sendText({
        to: chatId, text, lastInboundAtMs: lastInboundAtMs(chatId),
        previewUrl: sendOptions?.previewUrl === true,
      });
    },
    prepareLinkPreview: (text) => linkPreviewResolver.resolve(text),
    sendReaction: sendChatReaction,
    // #498: location/contact ride both transports; Meta enforces its 24-hour
    // service window inside the transport, Baileys sends natively.
    locationContactSource: metaClient ? 'meta-cloud' : 'baileys',
    sendLocation: (chatId, payload, sendOptions) => {
      if (!metaClient) {
        if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
        return whatsappClient.sendLocation(chatId, payload, sendOptions);
      }
      return metaClient.sendLocation({ to: chatId, payload, replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId) });
    },
    sendContact: (chatId, payload, sendOptions) => {
      if (!metaClient) {
        if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
        return whatsappClient.sendContact(chatId, payload, sendOptions);
      }
      return metaClient.sendContacts({ to: chatId, payload, replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId) });
    },
    // #504: owner live shares are Baileys-only — Meta has no live
    // surface, so meta mode leaves the adapter unwired and the
    // capability row says so honestly.
    ...(metaClient ? {} : {
      sendLiveLocation: (chatId: string, update: LiveLocationUpdate) => {
        if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
        return whatsappClient.sendLiveLocation(chatId, update);
      },
    }),
    sendSticker: metaClient
      ? (chatId, bytes, sendOptions) => metaClient.sendSticker({
        to: chatId, bytes, replyToMessageId: sendOptions?.replyToMessageId,
        lastInboundAtMs: lastInboundAtMs(chatId),
      })
      : transportMode === 'baileys' && whatsappClient
        ? (chatId, bytes, sendOptions) => whatsappClient.sendSticker(chatId, bytes, sendOptions)
        : undefined,
    // Send the exact inspected bytes. Catalog URL images stay Baileys-only;
    // #584 media-ref images upload by media ID on Meta.
    prepareImage: transportMode === 'baileys' && whatsappClient ? (mediaUrl) => fetchGuardedImage(mediaUrl) : undefined,
    sendImage: metaClient
      ? (chatId, bytes, sendOptions) => {
          if (sendOptions?.mediaUrl) throw new Error('Catalog URL image delivery requires Baileys transport');
          return metaClient.sendMediaByUpload({
            to: chatId, kind: 'image', bytes, mimeType: sendOptions?.mimetype ?? 'image/jpeg',
            caption: sendOptions?.caption, replyToMessageId: sendOptions?.replyToMessageId,
            lastInboundAtMs: lastInboundAtMs(chatId)
          });
        }
      : transportMode === 'baileys' && whatsappClient
      ? (chatId, bytes, sendOptions) => whatsappClient.sendRichMedia(chatId, {
        kind: 'image', buffer: bytes, caption: sendOptions?.caption, mimetype: sendOptions?.mimetype
      }, { replyToMessageId: sendOptions?.replyToMessageId })
      : undefined,
    prepareVoice: voiceSynthesizer?.available && voiceTransportReady
      ? async (text, chatId) => {
          const opus = await voiceSynthesizer.synthesizeVoice(text, selectVoiceProfile(moderatorAgent.getPersona(), chatId));
          const enriched = await sharedAudioPrep.enrichOpus(opus, false);
          return { bytes: enriched.bytes, seconds: enriched.seconds, durationSeconds: enriched.durationSeconds, waveform: enriched.waveform, waveformPresent: enriched.waveformPresent };
        }
      : undefined,
    sendVoice: voiceTransportReady
      ? (chatId, audio, sendOptions) => {
        // #259: Meta Cloud uploads the synthesized OGG/Opus and sends it by media ID.
        if (metaClient) {
          return metaClient.sendVoiceNote({
            to: chatId, audio, replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
          });
        }
        if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
        return whatsappClient.sendVoiceNote(chatId, audio, {
          replyToMessageId: sendOptions?.replyToMessageId, seconds: sendOptions?.seconds, waveform: sendOptions?.waveform
        });
      }
      : undefined,
    // #584: allowlisted file/voice media sends on both transports.
    catalogSource: metaClient ? 'meta-cloud' : 'baileys',
    prepareMedia: (media) => prepareMediaForSend(media, resolveMediaRoots(dataDir)),
    sendDocument: (chatId, prepared, sendOptions) => {
      if (metaClient) {
        return metaClient.sendMediaByUpload({
          to: chatId, kind: 'document', bytes: prepared.bytes, mimeType: prepared.mimetype,
          fileName: prepared.fileName, caption: sendOptions?.caption,
          replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
        });
      }
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendRichMedia(chatId, {
        kind: 'document', buffer: prepared.bytes, fileName: prepared.fileName,
        mimetype: prepared.mimetype, caption: sendOptions?.caption
      }, { replyToMessageId: sendOptions?.replyToMessageId });
    },
    sendAudioFile: (chatId, prepared, sendOptions) => {
      if (metaClient) {
        return metaClient.sendMediaByUpload({
          to: chatId, kind: 'audio', bytes: prepared.bytes, mimeType: prepared.mimetype,
          replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
        });
      }
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendRichMedia(chatId, {
        kind: 'audio', buffer: prepared.bytes, mimetype: prepared.mimetype
      }, { replyToMessageId: sendOptions?.replyToMessageId });
    },
    // #504 final: video file sends on both transports.
    sendVideoFile: (chatId, prepared, sendOptions) => {
      if (metaClient) {
        return metaClient.sendMediaByUpload({
          to: chatId, kind: 'video', bytes: prepared.bytes, mimeType: prepared.mimetype,
          caption: sendOptions?.caption,
          replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
        });
      }
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendRichMedia(chatId, {
        kind: 'video', buffer: prepared.bytes, caption: sendOptions?.caption, mimetype: prepared.mimetype
      }, { replyToMessageId: sendOptions?.replyToMessageId });
    },
    stageSentMedia: (input) => deferredServices.chatwootBridge?.stageOutboundMedia({ ...input, kind: input.mediaKind }),
    stageSentLocation: (input) => deferredServices.chatwootBridge?.stageOutboundLocation(input),
    stageSentLiveLocation: (input) => deferredServices.chatwootBridge?.stageOwnerLiveLocationUpdate(input),
    publish: (event, data) => sse.broadcast(event, data)
  });
  deferredServices.sendIntents = sendIntents;

  // #499: WhatsApp Status posting. Constructed on every transport so the
  // API/MCP surfaces answer honestly; creation is refused where the
  // capability row says unsupported (Meta Cloud has no Status endpoint).
  const statusService = new StatusService({
    store: memoryStore.getStatusStore(),
    broadcastStore: memoryStore.getBroadcastStore(),
    ledger: memoryStore.getSendLedger(),
    delivery: sendIntents,
    deleteStatus: transportMode === 'baileys' && whatsappClient
      ? (nativeMessageId) => whatsappClient.deleteStatusPost(nativeMessageId)
      : undefined,
    statusSupported: () => supportsFeature(transportCapabilities(transportMode), 'status-posting')
      && Boolean(whatsappClient),
    emitCatalog: (emission) => emitCatalog(emission, 'baileys'),
    publish: (event, data) => sse.broadcast(event, data),
    policyRevision: () => moderatorAgent.getPolicy().version,
  });
  deferredServices.statusService = statusService;
  const statusTickTimer = setInterval(() => {
    void statusService.tick().catch((err) => logEvent('warn', 'status_tick_failed', { error: describeError(err) }));
  }, 30_000);
  statusTickTimer.unref();
  // #504: Chatwoot bridge — mirror rides the catalog's durable sink so a
  // mirror row commits atomically with the webhook outbox rows; reply-back
  // sends through the same SendIntentService as every human send. Secrets
  // are env-only; with none configured the bridge stays inert.
  const chatwootEnv = chatwootEnvConfig(process.env);
  const chatwootBridge = new ChatwootBridge({
    store: memoryStore.getChatwootStore(),
    apiToken: chatwootEnv.apiToken,
    webhookSecret: chatwootEnv.webhookSecret,
    // #504 final: group chats name their Chatwoot contact by subject.
    contactName: (chatId) => memoryStore.getDossier(chatId)?.name ?? memoryStore.getChat(chatId)?.name,
    // #504 final: Chatwoot attachment bytes enter the same allowlisted
    // outbox as owner uploads, then re-admit so voice notes carry the
    // voice kind the PTT preparation requires.
    admitReplyMedia: async ({ fileName, bytes, forVoice }) => {
      const outbox = mediaOutboxDir(dataDir);
      if (!outbox) throw new Error('Media outbox is unavailable');
      const written = await writeOutboxFile(outbox, fileName, bytes);
      return forVoice ? admitMedia(written.ref, resolveMediaRoots(dataDir), { forVoice: true }) : written;
    },
    getDelivery: () => sendIntents,
    setChatMode: (chatId, mode) => memoryStore.setChatMode(chatId, mode),
    expireHeldDrafts: (chatId) => {
      const expired = memoryStore.expireHeldDraftsForChat(chatId);
      for (const draftId of expired) sse.broadcast('draft_updated', { draftId, status: 'expired' });
      return expired;
    },
    onMirrorDead: (delivery) => sse.broadcast('chatwoot_mirror_dead', { deliveryId: delivery.id, event: delivery.event }),
    // #504 depth: labels sync rides CRM tags (which #502/#615 keep aligned
    // with WhatsApp labels); assignment/status sync rides the #419
    // lifecycle as the 'helpdesk' actor.
    getContactTags: (chatId) => memoryStore.getCrmStore().getContactTags(chatId).map((tag) => tag.name),
    setContactTags: (chatId, names) => {
      const crmStore = memoryStore.getCrmStore();
      crmStore.setContactTags(chatId, names);
      // The catalog event makes the change visible to every integrator;
      // the bridge recognizes its own sync state and does not echo it.
      void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tags: names });
    },
    assignConversation: (chatId, assignee, actor) => {
      const result = memoryStore.assignConversation(chatId, assignee, actor);
      return result.ok ? { ok: true, changed: result.changed } : { ok: false };
    },
    setConversationStatus: (chatId, status, actor) => {
      const result = memoryStore.setConversationStatus(chatId, status, actor);
      return result.ok ? { ok: true, changed: result.changed } : { ok: false, reason: result.reason };
    },
  });
  deferredServices.chatwootBridge = chatwootBridge;
  memoryStore.getCrmStore().onCatalogEventDurable = (envelope) => chatwootBridge.enqueueCatalogEvent(envelope);

  // #500: call handling composes the call log, the send ledger, and the
  // transport's reject. Baileys-only: Meta Cloud exposes no call events
  // (see the call-handling capability row), so no handler exists there.
  if (whatsappClient) {
    const client = whatsappClient;
    deferredServices.callHandler = new CallHandler({
      callLog: memoryStore.getCallLogStore(),
      settings: () => {
        const persona = moderatorAgent.getPersona();
        return {
          autoReject: persona.callAutoReject === true,
          fallbackText: persona.callFallbackText ?? CALL_FALLBACK_DEFAULT_TEXT,
          fallbackCooldownMinutes: persona.callFallbackCooldownMinutes ?? CALL_FALLBACK_DEFAULT_COOLDOWN_MINUTES,
        };
      },
      policyRevision: () => moderatorAgent.getPolicy().version,
      rejectCall: (callId, callFrom) => client.rejectCall(callId, callFrom),
      sendFallbackText: (input) => sendIntents.sendText(input),
      sendFailureReason: (intentId) => memoryStore.getSendLedger().getEvents(intentId).at(-1)?.reason,
      timeline: {
        save: (message) => memoryStore.addCallTimelineMessage(message),
        updateText: (chatId, messageId, text) => memoryStore.updateCallTimelineText(chatId, messageId, text),
      },
      publish: (event, data) => sse.broadcast(event, data),
      // #492: call.received rides the catalog — one emission fans out to
      // webhook endpoints and SSE parity under the catalog name.
      onCallReceived: (record) => emitCatalog({
        event: 'call.received',
        data: { chatId: record.chatId, callId: record.callId, isVideo: record.isVideo, status: record.status },
      }, 'baileys'),
    });
  }

  // #501 slice 1: group metadata + invite lifecycle. Baileys-only like call
  // handling — Meta Cloud has no group administration (group-admin capability
  // row), so no service exists there and the surfaces say so honestly.
  const groupAdmin = whatsappClient
    ? new GroupAdminService({
        transport: whatsappClient,
        store: memoryStore.getGroupStore(),
        sendInviteText: (input) => sendIntents.sendText(input),
        isOptedOut: (chatId) => memoryStore.getBroadcastStore().isOptedOut(chatId),
        policyRevision: () => moderatorAgent.getPolicy().version,
        emitCatalog: (emission) => emitCatalog(emission, 'baileys'),
      })
    : undefined;
  deferredServices.groupAdmin = groupAdmin;

  const resolvedProactiveEligibility = options.proactiveEligibility ?? (
    process.env.AGENT_PROACTIVE_AUTOPILOT_ENABLED === '1'
      ? createDefaultProactiveEligibility({
          brandId: learningBrandId,
          intelligenceStore: proactiveIntelligenceStore,
          getContactMeta: (contactId) => {
            const chat = memoryStore.getChat(contactId);
            if (!chat) return null;
            return {
              contactJid: chat.id,
              optedInAtMs: chat.lastTimestamp ?? undefined,
              templateApproved: false,
            };
          },
        })
      : undefined
  );

  // Proactive delivery is opt-in at runtime: a trusted source must provide live
  // consent, template approval and workflow relevance for every actual send.
  if (runtimeProfile.proactiveEnabled && metaClient && recipientDirectory && brandId && resolvedProactiveEligibility) {
    proactiveScheduler = new ProactiveEngagementScheduler({
      store: capabilities.followups,
      eligibility: resolvedProactiveEligibility,
      sender: {
        submit: async (command: ProactiveTemplateIntentCommand) => {
          const trigger = capabilities.followups.get(command.triggerId);
          const alias = recipientDirectory.resolve({ brandId, jid: command.contactJid });
          if (!trigger || trigger.status !== 'attempting' ||
              command.brandId !== brandId || trigger.brandId !== brandId ||
              trigger.contactId !== command.contactId ||
              trigger.sourceWorkflowId !== command.sourceWorkflowId ||
              trigger.consentRef !== command.consentRef ||
              trigger.templateRef !== command.templateRef ||
              !alias || alias.kind !== 'direct' || alias.contactId !== trigger.contactId ||
              command.sourceId !== `a08:${trigger.triggerId}` ||
              command.template.name !== trigger.templateRef) {
            throw new Error('Proactive trigger or recipient does not match trusted identity');
          }
          const result = await sendIntents.sendTemplate({
            sourceKind: 'autopilot',
            sourceId: command.sourceId,
            sourceRevision: command.sourceRevision,
            actionKind: 'template',
            chatId: alias.jid,
            text: '',
            policyRevision: moderatorAgent.getPolicy().version,
            expiresAt: command.expiresAtMs,
            template: command.template,
            templateEligibility: {
              consentRef: command.consentRef,
              optedInAtMs: command.optedInAtMs,
              sourceWorkflowId: command.sourceWorkflowId,
              relevanceVerifiedAtMs: command.relevanceVerifiedAtMs,
              quietHours: command.quietHours
            }
          });
          return {
            intentId: result.intent.id,
            state: result.intent.state,
            providerMessageId: result.intent.nativeMessageId
          };
        },
        lookup: async (identity) => {
          if (identity.brandId !== brandId) return undefined;
          const saved = memoryStore.getSendLedger().getBySource({
            sourceKind: identity.sourceKind,
            sourceId: identity.sourceId,
            sourceRevision: identity.sourceRevision,
            actionKind: 'template'
          });
          return saved ? {
            intentId: saved.id,
            state: saved.state,
            providerMessageId: saved.nativeMessageId
          } : undefined;
        }
      }
    });
  }

  // Initialize Smart Broadcast Orchestrator
  const broadcastStore = memoryStore.getBroadcastStore();
  const broadcastOrchestrator = new BroadcastOrchestrator({
    store: broadcastStore,
    memoryStore,
    composer: new BroadcastComposer({
      provider: meteredProvider('broadcast'),
      brandName: moderatorAgent.getPersona().name,
      brandContext: async (goal) => {
        const result = await capabilities.knowledge.retrieve({brandId: brandId || 'default', question: goal, limit: 5});
        return result.evidence.filter(item => item.authority === 'official').map(item => item.text);
      },
    }),
    whatsappClient,
    metaClient,
    resolveLinkPreview: (text) => linkPreviewResolver.resolve(text),
    verification,
    templateStore: memoryStore.getMetaTemplateStore(),
    voiceSynthesizer,
    voiceName: (chatId) => selectVoiceProfile(moderatorAgent.getPersona(), chatId),
    defaultTransport: transportMode,
    outboundGate,
    publish: (event, data) => sse.broadcast(event, data),
  });
  deferredServices.broadcastOrchestrator = broadcastOrchestrator;
  registerBroadcastTools(capabilities.registry, brandId || 'default', {
    store: broadcastStore,
    orchestrator: broadcastOrchestrator,
  });
  registerStatusTools(capabilities.registry, brandId || 'default', { service: statusService });
  const broadcastFollowUpTimer = setInterval(() => {
    void broadcastOrchestrator?.tickFollowUps().catch((err) => logEvent('warn', 'broadcast_followup_tick_failed', { error: describeError(err) }));
  }, 60_000);
  broadcastFollowUpTimer.unref();

  // Initialize Scatter-Gather Funnel Engine (WA-023: only when the profile enables it)
  const funnelEngine = runtimeProfile.funnelEnabled ? createDefaultFunnelEngine({ port }) : undefined;
  registerOperationalHarnessTools(capabilities.registry, brandId || 'default', {
    funnelEngine,
    sendSticker: transportMode === 'baileys' && whatsappClient
      ? (chatId, bytes) => whatsappClient.sendSticker(chatId, bytes)
      : undefined,
    // #498: harness location/contact sends go through the send ledger (FL-064).
    sendLocation: async (chatId, payload) => {
      const result = await sendIntents.sendLocation({
        sourceKind: 'mcp', sourceId: `harness-location:${crypto.randomUUID()}`, sourceRevision: 1,
        actionKind: 'location', chatId, text: renderLocationSummary(payload), location: payload, policyRevision: 1,
      });
      if (!['accepted', 'delivered', 'read'].includes(result.intent.state)) {
        throw new Error(`Location send did not complete: ${result.intent.state}`);
      }
      return result;
    },
    sendContact: async (chatId, payload) => {
      const result = await sendIntents.sendContact({
        sourceKind: 'mcp', sourceId: `harness-contact:${crypto.randomUUID()}`, sourceRevision: 1,
        actionKind: 'contact', chatId, text: renderContactSummary(payload), contact: payload, policyRevision: 1,
      });
      if (!['accepted', 'delivered', 'read'].includes(result.intent.state)) {
        throw new Error(`Contact send did not complete: ${result.intent.state}`);
      }
      return result;
    },
  });
  // #622: moderator share tools select configured sources by id only.
  registerShareableSourceTools(capabilities.registry, brandId || 'default', {
    listSources: () => shareSourceMetadata(moderatorAgent.getPersona()),
    sendShare: async (chatId, selection) => {
      const payload = resolveSharePayload(moderatorAgent.getPersona(), selection);
      if (!payload) throw new Error(`Configured share source ${selection.sourceId} is unavailable`);
      const sourceId = `${chatId}:harness:share:${selection.sourceId}:${crypto.randomUUID()}`;
      const result = 'location' in payload
        ? await sendIntents.sendLocation({
          sourceKind: 'mcp', sourceId, sourceRevision: 1, actionKind: 'location', chatId,
          text: renderLocationSummary(payload.location), location: payload.location, policyRevision: 1,
        })
        : await sendIntents.sendContact({
          sourceKind: 'mcp', sourceId, sourceRevision: 1, actionKind: 'contact', chatId,
          text: renderContactSummary(payload.contact), contact: payload.contact, policyRevision: 1,
        });
      if (!['accepted', 'delivered', 'read'].includes(result.intent.state)) {
        throw new Error(`Share send did not complete: ${result.intent.state}`);
      }
      return result;
    },
  });
  registerContextHarnessTools(capabilities.registry, brandId || 'default', {
    memoryStore,
  });

  // Explicit dashboard-owner provisioning; no participant or execution authority is implied.
  const dashboardToken = options.dashboardToken ?? process.env.AGENT_DASHBOARD_TOKEN ?? '';
  let productionHost: ProductionHostState | undefined;
  if (!options.teamCoordinatorHost && !options.teamCoordinatorShadow && dataDir !== ':memory:') {
    if (dashboardToken.trim().length < 24) productionHost = { state: 'authentication_required' };
    else {
      try {
        const configuredHost = new ProductionTeamCoordinatorHost(dataFilePath('main', dataDir));
        productionHost = { state: 'configured', host: configuredHost };
        if(configuredHost.dashboardOwner&&whatsappClient&&transportMode==='baileys'){
          try{
            participantAuthorization=new ProductionParticipantAuthorization(configuredHost,join(dataDir,DATA_FILES.contactIdentity.file),()=>whatsappClient?.getVerifiedReceivingAccount());
            productionHost.authorization=participantAuthorization;
          }catch(error){logEvent('warn','team_participant_authorization_unavailable',{error:describeError(error)});}
        }
        // #260 slice 3: the same participant authority on Meta Cloud (enrollment, consent, grants),
        // with consent messages from the signed webhook and bindings in the send service's brand.
        if(configuredHost.dashboardOwner&&metaClient&&transportMode==='meta-cloud'&&brandId){
          try{
            participantAuthorization=new ProductionParticipantAuthorization(configuredHost,join(dataDir,DATA_FILES.contactIdentity.file),()=>metaReceivingAccount,{brandId});
            productionHost.authorization=participantAuthorization;
            // A supplied fetch (a test seam) makes the lookup safe without connecting anything else.
            if(options.autoConnect!==false||options.metaCloud?.fetch){
              void metaClient.fetchPhoneHealth().then((health)=>{
                const digits=health.displayPhoneNumber?.replace(/\D/g,'');
                if(digits&&/^\d{8,15}$/.test(digits))metaReceivingAccount=`${digits}@s.whatsapp.net`;
                return metaReceivingAccount;
              }).catch((error:unknown)=>logEvent('warn','team_meta_receiving_account_unavailable',{error:describeError(error)}));
            }
          }catch(error){logEvent('warn','team_participant_authorization_unavailable',{error:describeError(error)});}
        }
      } catch (error) {
        productionHost = { state: 'unavailable' };
        logEvent('warn', 'team_production_host_unavailable', { error: describeError(error) });
      }
    }
  }
  const host = productionHost?.state === 'configured' ? productionHost.host : undefined;
  let executiveTeamApproval: Omit<TeamCoordinatorApprovalRoutes, 'database' | 'dashboardOwner'> | undefined;
  // #260 slice 2: live team follow-up facts. Every owner control starts closed (shadow mode,
  // sensitive risk, no release approval, no escalation, no opt-in), so this changes nothing
  // until the owner turns each piece on.
  // #260 slice 3: the fence uses the participant authority's identity (its bound transport account
  // and brand), so enrollments, grants and approvals it records are the ones the fence reads. Until
  // the owner binds the Meta number, linked chats keep refusing executive sends.
  const metaTeamAuthority = transportMode === 'meta-cloud' ? participantAuthorization?.policy()?.authority : undefined;
  if (host?.dashboardOwner && host.coordinatorId && transportMode === 'meta-cloud' && recipientDirectory && brandId && !metaTeamAuthority) {
    logEvent('info', 'team_meta_fence_waiting_for_binding', {});
  }
  if (host?.dashboardOwner && host.coordinatorId && metaTeamAuthority && recipientDirectory && brandId) {
    try {
      const authority = metaTeamAuthority;
      const facts = createTeamRuntimeFactsPort({
        authority, directory: recipientDirectory, database: host.database, transport: 'meta-cloud',
        chatMode: (chatId) => memoryStore.getChat(chatId)?.agentMode,
        lastInboundAt: (chatId, now) => {
          const ledger = memoryStore.getInboundJobLedger();
          const recent = memoryStore.getMessages(chatId, 100).find(message => {
            if (message.isFromMe || message.timestamp > now) return false;
            const source = ledger.getJob(InboundJobLedger.jobIdFor(chatId, message.id))?.provenance;
            return source?.provider === 'meta-cloud' && source.providerMessageId === message.id &&
              source.transportAccountId === metaConfig.phoneNumberId && source.brandId === brandId;
          });
          return recent?.timestamp ?? null;
        },
      });
      teamDeliveryVerifier = createProductionTeamDeliveryVerifier({ authority, directory: recipientDirectory, facts, database: host.database });
      // #260 slice 3: executive follow-ups the owner linked to a project task send through the
      // fence, each message held for the owner's approval of its exact text.
      const bridge = new ExecutiveTeamBridge({
        authority, directory: recipientDirectory, database: host.database, facts,
        ledger: () => memoryStore.getSendLedger(),
        dispatch: (intentId) => {
          const service = deferredServices.sendIntents;
          if (!service) throw new Error('Send service not initialized');
          return service.dispatch(intentId);
        },
      });
      executiveTeamRoute = createExecutiveTeamRoute({
        bridge, linkedThreads: (chatId) => ceoSettings.listActiveLinkedThreads(chatId), ledger: () => memoryStore.getSendLedger(),
      });
      executiveTeamApproval = {
        directory: recipientDirectory, authority, canDecideProject: host.canReadProject,
        resolveApproval: (scope, _db, now) => {
          const resolved = bridge.resolve(scope.approvalId, now);
          return resolved?.input.team.projectId === scope.projectId ? resolved : undefined;
        },
        onDecided: (approvalId, state, now) => {
          if (state === 'rejected') {
            try { bridge.markRejected(approvalId, now); } catch (error) {
              logEvent('warn', 'executive_team_reject_record_failed', { error: describeError(error) });
            }
            return;
          }
          // The next autopilot retry releases it too if this attempt fails.
          void bridge.release(approvalId, now).catch((error: unknown) => {
            logEvent('warn', 'executive_team_release_failed', { error: describeError(error) });
          });
        },
      };
    } catch (error) {
      logEvent('warn', 'team_delivery_facts_unavailable', { error: describeError(error) });
    }
  }
  // #258 slice 5: the production host mounts the draft slot, so objective
  // drafting runs through the pinned slot in production instead of staying
  // an unmounted host-supplied adapter. An unavailable slot refuses new
  // draft requests with its reason; stored reviews still replay.
  // #258 slice 11: the participant authorization is the consented-roster
  // authority for draft assignees; without it drafts stay honestly unresolved.
  const productionDraftMount = host
    ? createProductionDraftMount({
      host,
      draft: draftSlot,
      resolveZone: () => resolveDraftZone(ceoSettings.getSettings().timeZone),
      roster: participantAuthorization,
    })
    : undefined;
  if (productionDraftMount) {
    logEvent('info', 'team_draft_mounted', {
      draft: productionDraftMount.draft.provider,
      draftAvailable: productionDraftMount.draft.available,
      draftModel: productionDraftMount.draft.modelId ?? 'none',
      consentedRoster: productionDraftMount.consentedRoster,
    });
  }
  const productionDraftAssignments = host?.dashboardOwner && participantAuthorization
    ? new DraftAssigneeAssignments(host.database, host.dashboardOwner, host.canReadProject)
    : undefined;
  const productionReadScope = host?.dashboardOwner && {
    teamCoordinatorDigest: { database: host.database, dashboardOwner: host.dashboardOwner, canReadProject: host.canReadProject },
    teamCoordinatorContext: true,
    teamCoordinatorContextReady: () => host.status() === 'ready',
    teamCoordinatorMetadata: true,
    teamCoordinatorRoster: true,
    teamCoordinatorEnrollment: { canManageProject: host.canReadProject },
    teamCoordinatorRuntimeControls: { canManageProject: host.canReadProject },
    ...(executiveTeamApproval ? { teamCoordinatorApproval: executiveTeamApproval } : {}),
    teamCoordinatorExecutiveLink: { canManageProject: host.canReadProject },
    teamCoordinatorProjects: { readProjectPage: host.readProjectPage },
    ...(productionDraftMount ? {
      teamCoordinatorDraft: {
        workflow: productionDraftMount.workflow,
        resolveCurrentProject: productionDraftMount.resolveCurrentProject,
      },
    } : {}),
    ...(productionDraftAssignments && participantAuthorization ? {
      teamCoordinatorDraftAssignments: {
        roster: participantAuthorization,
        assignments: productionDraftAssignments,
      },
    } : {}),
  };

  const ownerAgenda = (options.ownerAgendaEnabled ?? process.env.WA_OWNER_AGENDA_ENABLED === '1') &&
    dashboardToken.trim() && brandId
    ? memoryStore.createOwnerAgenda(brandId, (jid) => {
      if (!memoryStore.getChat(jid) || isWhatsAppServiceChat(jid) || ceoSettings.isVerifiedCeoSender(jid)) return false;
      const phone = jid.split('@')[0];
      if (ceoSettings.listRoster(true).some(member => member.phone.replace(/\D/g, '') === phone)) return false;
      return transportMode !== 'meta-cloud' || recipientDirectory?.resolve({ brandId, jid })?.kind === 'direct';
    }, {
      salesPipeline: capabilities.salesPipeline,
      // #461 reminder channels: global engagement opt-out suppresses
      // email/SMS too; copy locale follows the chat's Arabic signal.
      isContactOptedOut: (jid) => capabilities.followups.isOptedOut(brandId, jid),
      // #461 ledger unification: WhatsApp reminders send through the
      // SendLedger under the agenda delivery id as source identity.
      whatsappReminder: {
        transportKind: metaClient ? 'meta-cloud' as const : 'baileys' as const,
        lastInboundAtMs: (chatId) => lastInboundAtMs(chatId),
        templateRegistry: (name, languageCode) => {
          const record = memoryStore.getMetaTemplateStore().getTemplate(name, languageCode);
          return record ? {
            status: record.status,
            missing: record.missingSince !== undefined,
            bodyVariableCount: record.bodyVariableCount,
            headerVariableCount: record.headerVariableCount,
            headerFormat: record.headerFormat,
            urlButtonVariable: record.buttons?.some(b => b.urlHasVariable) ?? false,
          } : undefined;
        },
        submit: async ({ deliveryId, chatId, text, revision, expiresAtMs }) => {
          const result = await sendIntents.sendSystemText({
            sourceKind: 'autopilot', sourceId: deliveryId, sourceRevision: revision,
            actionKind: 'text', chatId, text,
            policyRevision: moderatorAgent.getPolicy().version, expiresAt: expiresAtMs,
          });
          return {
            intentId: result.intent.id, state: result.intent.state,
            nativeMessageId: result.intent.nativeMessageId ?? null, route: 'text' as const,
          };
        },
        // #461 remainder: out-of-window reminders ride the approved
        // template. Only exposed when the template transport can actually
        // dispatch (Meta + recipient directory); otherwise the agenda
        // holds with template_unapproved instead of burning retries.
        ...(metaClient && recipientDirectory ? {
          submitTemplate: async ({ deliveryId, chatId, text, revision, expiresAtMs, nowMs, template }) => {
            const context = agendaForTemplateVerify.current?.reminderDispatchContext(deliveryId);
            const result = await sendIntents.sendTemplate({
              sourceKind: 'autopilot', sourceId: deliveryId, sourceRevision: revision,
              actionKind: 'template', chatId, text,
              policyRevision: moderatorAgent.getPolicy().version,
              // Template intents cap at a 1h TTL; dispatch is immediate and
              // retries re-submit under fresh revisions.
              expiresAt: Math.min(expiresAtMs, nowMs + 55 * 60_000),
              template,
              templateEligibility: {
                consentRef: `agenda-booking:${context?.reservation.id ?? deliveryId}`,
                optedInAtMs: context?.delivery.createdAtMs ?? nowMs,
                sourceWorkflowId: 'agenda-reminder',
                relevanceVerifiedAtMs: nowMs,
                quietHours: { from: 0, to: 0, timeZone: 'UTC' },
              },
            });
            return {
              intentId: result.intent.id, state: result.intent.state,
              nativeMessageId: result.intent.nativeMessageId ?? null, route: 'template' as const,
              policyDenied: memoryStore.getSendLedger().getEvents(result.intent.id)
                .some(e => e.reason === 'template_policy_denied'),
            };
          },
        } : {}),
        lookupBySource: ({ deliveryId, revision }) => {
          for (const actionKind of ['template', 'text'] as const) {
            const saved = memoryStore.getSendLedger().getBySource({
              sourceKind: 'autopilot', sourceId: deliveryId, sourceRevision: revision, actionKind,
            });
            if (saved) return {
              intentId: saved.id, state: saved.state, nativeMessageId: saved.nativeMessageId ?? null,
              route: actionKind,
              policyDenied: memoryStore.getSendLedger().getEvents(saved.id)
                .some(e => e.reason === 'template_policy_denied'),
            };
          }
          return undefined;
        },
        lookupById: (intentId) => {
          const saved = memoryStore.getSendLedger().getIntent(intentId);
          return saved ? {
            intentId: saved.id, state: saved.state, nativeMessageId: saved.nativeMessageId ?? null,
            route: saved.actionKind === 'template' ? 'template' as const : 'text' as const,
            policyDenied: memoryStore.getSendLedger().getEvents(saved.id)
              .some(e => e.reason === 'template_policy_denied'),
          } : undefined;
        },
      },
      // Backfill: what the pre-unification proactive path already did
      // with this reservation's reminder (opportunity → follow-up/draft).
      legacyWhatsAppReminder: (reservationId, contactId) => {
        const opportunity = proactiveIntelligenceStore.getOpportunity(
          deterministicOpportunityId('reservation_upcoming', learningBrandId, contactId, `res:${reservationId}`));
        if (!opportunity) return { state: 'none' as const };
        if (opportunity.state === 'sent') {
          const trigger = capabilities.followups.getByWorkflow(learningBrandId, opportunity.id);
          const intent = trigger ? memoryStore.getSendLedger().getBySource({
            sourceKind: 'autopilot', sourceId: `a08:${trigger.triggerId}`,
            sourceRevision: 1, actionKind: 'template',
          }) : undefined;
          return { state: 'sent' as const, intentId: intent?.id ?? null };
        }
        if (opportunity.state === 'drafted') {
          const draftId = `draft_proactive_${opportunity.id}`;
          const outcome = memoryStore.getDraftOutcome(draftId);
          if (outcome === 'sent') {
            const intent = memoryStore.getSendLedger().getBySource({
              sourceKind: 'draft', sourceId: draftId, sourceRevision: 1, actionKind: 'text',
            }) ?? memoryStore.getSendLedger().getBySource({
              sourceKind: 'draft', sourceId: draftId, sourceRevision: 1, actionKind: 'voice',
            });
            return { state: 'sent' as const, intentId: intent?.id ?? null };
          }
          return outcome === 'waiting'
            ? { state: 'draft_pending' as const }
            : { state: 'none' as const };
        }
        return { state: 'none' as const };
      },
      contactLocale: (jid) => {
        const chat = memoryStore.getChat(jid);
        return /\p{Script=Arabic}/u.test(`${chat?.name ?? ''} ${chat?.lastMessage ?? ''}`) ? 'ar' : 'en';
      },
      contactName: (jid) => memoryStore.getChat(jid)?.name?.trim() || null,
      // #461 agenda messages (public and internal waitlist offers): the
      // agenda plans text vs approved-template vs held from the Meta 24h
      // window; delivery rides the send ledger (FL-064) under deterministic
      // intent ids (FL-067), so tick retries can never double-send. Links
      // are absolutized only when the operator configures a public base URL.
      deliveryContext: (chatId) => ({
        transport: metaClient ? 'meta-cloud' : 'baileys',
        lastInboundAtMs: lastInboundAtMs(chatId),
      }),
      templateRegistry: (name, language) => ({
        record: memoryStore.getMetaTemplateStore().getTemplate(name, language),
        syncState: memoryStore.getMetaTemplateStore().getSyncState(),
      }),
      // #461 consent aliases: a public form's explicit consent binds the
      // entered phone in the identity directory, so never-messaged visitors
      // stop holding as recipient_identity_unbound. Meta-only: Baileys has
      // no directory and binds by chat id directly.
      consentAliases: recipientDirectory ? {
        bind: (input) => { recipientDirectory.bindConsentAlias({ brandId, ...input }); },
        list: () => recipientDirectory.listConsentAliases(brandId),
        revoke: (jid) => recipientDirectory.revokeConsentAlias({ brandId, jid, reason: 'owner_revoke' }),
      } : undefined,
      deliverAgendaMessage: async (message: AgendaOutboundMessage): Promise<AgendaDeliveryOutcome> => {
        const base = publicBookingBaseUrl();
        const absolutize = (value: string) =>
          base && message.linkPath ? value.replace(message.linkPath, `${base}${message.linkPath}`) : value;
        try {
          if (message.route === 'template' && message.template) {
            const sent = await sendIntents.sendTemplate({
              sourceKind: 'autopilot',
              sourceId: message.sourceId,
              sourceRevision: 1,
              actionKind: 'template',
              chatId: message.chatId,
              text: '',
              policyRevision: moderatorAgent.getPolicy().version,
              expiresAt: message.expiresAtMs,
              template: {
                name: message.template.name,
                languageCode: message.template.languageCode,
                ...(message.template.parameters.length
                  ? {
                    components: [{
                      type: 'body' as const,
                      parameters: message.template.parameters.map(text => ({ type: 'text' as const, text: absolutize(text) })),
                    }],
                  }
                  : {}),
              },
              templateEligibility: {
                consentRef: message.consentRef,
                optedInAtMs: message.optedInAtMs,
                sourceWorkflowId: AGENDA_TEMPLATE_WORKFLOW_ID,
                relevanceVerifiedAtMs: Date.now(),
                quietHours: { from: 0, to: 0, timeZone: 'UTC' },
              },
            });
            return agendaOutcomeFromIntent(sent.intent.state, sent.intent.id);
          }
          const sent = await sendIntents.sendText({
            sourceKind: 'autopilot',
            sourceId: message.sourceId,
            sourceRevision: 1,
            actionKind: 'text',
            chatId: message.chatId,
            text: absolutize(message.text),
            policyRevision: moderatorAgent.getPolicy().version,
            expiresAt: message.expiresAtMs,
          });
          return agendaOutcomeFromIntent(sent.intent.state, sent.intent.id);
        } catch (error) {
          if (error instanceof RecipientBindingChangedError) {
            return {
              state: 'held',
              holdReason: 'recipient_identity_unbound: this WhatsApp number has no contact identity yet; it binds when the visitor consents on a public form or messages the business once',
            };
          }
          throw error;
        }
      },
      onAgendaEvent: (event) => sse.broadcast('agenda_updated', {
        type: event.type, appointmentId: event.appointment.id,
        status: event.appointment.status, startMs: event.appointment.startMs,
        meetingState: event.appointment.meetingState, meetingUrl: event.appointment.meetingUrl,
      }),
    })
    : undefined;
  agendaRef.current = ownerAgenda;
  // #461 moderator booking lane: the agenda owns verified availability and
  // holds; the moderator detects intent and drives taps. Opt-out parity
  // reads the broadcast store, so an opted-out chat gets no booking offers.
  if (ownerAgenda) {
    moderatorAgent.setBookingLane({
      services: () => ownerAgenda.bookableServices(),
      offerSlots: (input) => ownerAgenda.offerBookingSlots(input),
      liveOffer: (chatId) => ownerAgenda.liveBookingOffer(chatId),
      claimSlot: (input) => ownerAgenda.claimBookingSlot(input),
      confirmHold: (input) => ownerAgenda.confirmBookingHold(input),
      releaseHold: (input) => ownerAgenda.releaseBookingHold(input),
      joinWaitlist: async (input) => ownerAgenda.joinBookingWaitlist(input),
      nextAppointment: (chatId) => ownerAgenda.nextAppointmentForChat(chatId),
      cancelAppointment: (input) => ownerAgenda.cancelBookingAppointment(input),
      isOptedOut: (chatId) => broadcastStore.isOptedOut(chatId),
    });
    // Owner-sent offers ride the ledger: native choices on Meta, the
    // numbered-text fallback on Baileys (sendOwnerInteractive is Meta-only).
    ownerAgenda.setBookingOfferDelivery(async (chatId, payload, offerId) => {
      try {
        const sent = await sendIntents.sendOwnerInteractive({ chatId, sourceId: `booking-offer:${offerId}`, payload });
        return sent.intent.state !== 'failed';
      } catch {
        const sent = await sendIntents.sendText({
          sourceKind: 'ui', sourceId: `booking-offer:${offerId}`, sourceRevision: 1,
          actionKind: 'text', chatId, text: renderInteractiveFallbackText(payload),
          policyRevision: moderatorAgent.getPolicy().version,
        });
        return sent.intent.state !== 'failed';
      }
    });
  }
  // #461: hold expiry, waitlist promotion, no-show marking and calendar
  // write-back retries run on a 60s tick instead of lazy on-access expiry.
  let agendaTickTimer: ReturnType<typeof setInterval> | undefined;
  if (ownerAgenda && options.autoConnect) {
    agendaTickTimer = setInterval(() => {
      void ownerAgenda.tick().catch((error) => {
        logEvent('warn', 'agenda_tick_failed', { error: describeError(error) });
      });
    }, 60_000);
    agendaTickTimer.unref();
  }

  agendaForTemplateVerify.current = ownerAgenda;

  const proactiveCoordinator = new ProactiveCoordinator({
    brandId: learningBrandId,
    store: proactiveIntelligenceStore,
    memoryStore,
    proposals: capabilities.proposals,
    salesPipeline: capabilities.salesPipeline,
    ordersStore: capabilities.salesOrders,
    agendaReservations: ownerAgenda,
    followups: capabilities.followups,
    // #461 unification: with the agenda live, its ledger owns WhatsApp
    // reservation reminders; the proactive sweep stands down for them.
    agendaOwnsWhatsAppReminders: ownerAgenda !== undefined,
    worldModel: jepaWorldModel,
    publishSse: (event, data) => sse.broadcast(event, data),
  });
  if (options.autoConnect) {
    proactiveCoordinator.startPeriodicSweep(5 * 60_000);
  }

  // #579: lazy media retrieval — durable descriptors fetch on demand through
  // the active transport (Baileys via the #494 fetchAgent egress, Meta by
  // media id), cached content-hash keyed under the data directory.
  const mediaRetrieval = new MediaRetrievalService({
    store: memoryStore.getMediaDescriptorStore(),
    cacheDir: dataDir === ':memory:' ? join(tmpdir(), `wa-media-cache-${process.pid}`) : join(dataDir, DATA_DIRECTORIES.mediaCache.dir),
    referenceSecret: resolveMediaReferenceSecret(dataDir),
    fetchers: {
      baileys: async (descriptor) => {
        if (!whatsappClient) throw new MediaRetrievalError('transport_unavailable', 'Baileys transport is not connected');
        return whatsappClient.downloadMediaStream(descriptor);
      },
      'meta-cloud': async (descriptor, capBytes) => {
        if (!metaClient || descriptor.retrieval.transport !== 'meta-cloud') {
          throw new MediaRetrievalError('transport_unavailable', 'Meta Cloud transport is not connected');
        }
        try {
          const downloaded = await metaClient.downloadMedia(descriptor.retrieval.mediaId, capBytes);
          return Readable.from([downloaded.bytes]);
        } catch (error) {
          if (error instanceof MetaCloudMediaError) {
            if (error.reason === 'too_large') throw new MediaRetrievalError('too_large', 'Meta media exceeds the size cap');
            if (error.metaError?.httpStatus === 404) throw new MediaRetrievalError('expired', 'Meta no longer serves this media');
          }
          throw error;
        }
      },
    },
  });
  // Cache retention: a boot sweep clears bytes orphaned by offline erasures,
  // then one sweep per retention interval prunes by age and size budget.
  const sweepMediaCache = () => {
    void mediaRetrieval.sweepCache().catch((error) => logEvent('warn', 'media_cache_sweep_failed', { error: describeErrorDetail(error) }));
  };
  sweepMediaCache();
  const mediaSweepTimer = setInterval(sweepMediaCache, 6 * 60 * 60_000);
  mediaSweepTimer.unref();
  // #504: owner live-share sessions over the same store + delivery;
  // the sweep settles expired/inactive shares beside the mirror drain.
  const liveShares = new LiveShareService({ store: memoryStore, delivery: sendIntents });
  const liveShareSweepTimer = setInterval(() => {
    void liveShares.sweep().catch((error) => logEvent('warn', 'live_share_sweep_failed', { error: describeError(error) }));
  }, 30_000);
  liveShareSweepTimer.unref();

  // Create API App
  const app = createApiServer({
    proactiveCoordinator,
    proactiveIntelligenceStore,
    ownerAgenda,
    ownerIdentityReview: brandId && recipientDirectory ? { brandId, directory: recipientDirectory } : undefined,
    contactDirectory: recipientDirectory,
    brandId,
    ownerAttributionReport: (captureAttribution || funnelCaptureBrandId) && brandId && attributionStore ? {
      brandId,
      ledger: () => attributionStore.listConversions(brandId, 100),
      suppressionCounts: () => attributionStore.conversionSuppressionCounts(brandId),
      captureCounts: () => attributionStore.pendingClickCounts(brandId),
      health: () => attributionStore.conversionHealth(brandId),
      settings: {
        read: () => attributionStore.getAttributionSettings(brandId),
        save: (settings) => attributionStore.saveAttributionSettings(brandId, settings),
        configured: () => ({ meta: Boolean(metaConversionSender), google: Boolean(googleConversionSender) }),
        pendingByPlatform: () => {
          const health = attributionStore.conversionHealth(brandId);
          return { meta: health.meta.pending, google: health.google.pending };
        },
      },
      retryConversion: (idempotencyKey) => attributionStore.retryConversion(idempotencyKey),
      origins: (chatIds) => Object.fromEntries(chatIds.map((chatId) => {
        const origin = attributionStore.getOrigin(brandId, chatId);
        return [chatId, origin ? agentVisibleOrigin(origin) : undefined];
      })),
      readPaymentPreview: () => capabilities.salesOrders.paymentEvidencePreview(brandId),
      read: () => {
        const cutoff = Date.now() - 30 * 86_400_000;
        return campaignRevenue(capabilities.salesPipeline.listPipeline(brandId, 500), (chatId) => {
          const origin = attributionStore.getOrigin(brandId, chatId);
          return origin && origin.capturedAt > cutoff ? origin : undefined;
        });
      }
    } : undefined,
    funnelCapture: funnelCaptureBrandId && attributionStore ? {
      capture: ({ surface, params, capturedAt }) =>
        captureFunnelClick(attributionStore, { brandId: funnelCaptureBrandId, surface, params, capturedAt }),
    } : undefined,
    // #463: Lead Ads intake runs only when the owner configured the page
    // webhook (verify token + page token + the Meta app secret the Cloud
    // webhook already uses) for a brand that captures attribution.
    leadAds: attributionStore && brandId && (captureAttribution || funnelCaptureBrandId)
      && process.env.WA_META_LEAD_ADS_VERIFY_TOKEN?.trim()
      && process.env.WA_META_LEAD_ADS_PAGE_ACCESS_TOKEN?.trim()
      && process.env.META_CLOUD_APP_SECRET?.trim() ? {
        verifyToken: process.env.WA_META_LEAD_ADS_VERIFY_TOKEN.trim(),
        appSecret: process.env.META_CLOUD_APP_SECRET.trim(),
        process: (body) => processLeadAdsWebhook({
          store: attributionStore,
          brandId,
          fetchLead: createGraphLeadFetcher({
            pageAccessToken: process.env.WA_META_LEAD_ADS_PAGE_ACCESS_TOKEN?.trim() ?? '',
          }),
          // FL-066: roster numbers never become CRM leads.
          isStaffChatId: (chatId) => ceoSettings.getRosterMemberByChatId(chatId)?.active === true,
          intakeLead: (lead) => {
            const existing = memoryStore.getDossier(lead.chatId);
            const consentFact = `Meta Lead Ads form submitted (consent evidence ${lead.consent.evidence})`;
            memoryStore.saveDossier(existing
              ? {
                ...existing,
                facts: existing.facts.includes(consentFact) ? existing.facts : [...existing.facts, consentFact].slice(-50),
                updatedAt: Date.now(),
              }
              : {
                chatId: lead.chatId,
                name: lead.name ?? lead.chatId.split('@')[0] ?? lead.chatId,
                phone: lead.phone,
                stage: 'lead',
                facts: [consentFact],
                commitments: [],
                updatedAt: Date.now(),
              });
            memoryStore.getCrmStore().addTagToContact(lead.chatId, 'lead-ads');
            logEvent('info', 'attribution_lead_ads_intaken', { chatIdHash: hashChatId(lead.chatId) });
          },
        }, body),
      } : undefined,
    crmAttribution: attributionStore && brandId ? { brandId, store: attributionStore } : undefined,
    registerRuntimeReadMcp: options.registerRuntimeReadMcp,
    onPollClosed: (results) => {
      void runPollAutomationActions(results.chatId, 'poll_closed', undefined, results);
    },
    memoryStore,
    whatsappClient,
    historyBackfill,
    labelSync,
    moderatorAgent,
    dossierReextraction,
    sendIntents,
    groupAdmin,
    verification,
    liveShares,
    chatwootBridge,
    diagnostics,
    mediaRetrieval,
    retention: retentionScheduler,
    sse,
    audioTranscriber,
    voiceSynthesizer,
    voiceSampleStore,
    voiceDesignPlanner: brief => planVoiceDesign(llmProvider,brief),
    fablePatchPlanner: (brief, current) => planFablePatch(llmProvider, brief, current),
    llmProvider: {
      id: llmProvider.id,
      capabilities: { ...llmProvider.capabilities },
      supportedModels: llmProvider.models.catalog.map((m) => ({ id: m.id, name: m.name })),
      webSearch: (() => { const slot = createWebSearchProvider(llmProvider); return { available: slot.available, provider: slot.id }; })(),
      transcription: { available: transcriptionSlot.available, provider: transcriptionSlot.id },
      // #258 slice 6: draft status carries the live mount health (implementation,
      // token source, token-cache state) recomputed per read; never the token.
      get draft() {
        const health = draftSlot.health?.();
        return {
          available: draftSlot.available,
          provider: draftSlot.id,
          ...(draftSlot.modelId ? { model: draftSlot.modelId } : {}),
          ...(health ? {
            implementation: health.implementation,
            ...(health.tokenSource ? { tokenSource: health.tokenSource } : {}),
            ...(health.location ? { location: health.location } : {}),
            ...(health.tokenCached !== undefined ? { tokenCached: health.tokenCached } : {}),
          } : {}),
          // #258 slice 11: whether draft assignees can resolve from the
          // consented roster, and how many members currently consent.
          // #258 slice 12: counted inside the dashboard owner's partition.
          consentedRoster: host?.dashboardOwner
            ? participantAuthorization?.summary({ workspaceId: host.dashboardOwner.workspaceId, ownerId: host.dashboardOwner.actorId })
              ?? { available: false, consentedMembers: 0, ownerId: host.dashboardOwner.actorId }
            : { available: false, consentedMembers: 0, ownerId: '' },
        };
      },
      // #258 slice 9: stored-voice support and the designed voices the
      // persona actually owns (consented records), so Settings can tell
      // "provider cannot serve them" apart from "none created yet".
      tts: { available: voiceSynthesizer?.available ?? false, provider: voiceSynthesizer?.id ?? 'unavailable', streaming: voiceSynthesizer?.streamingSynthesis ?? false, storedVoices: voiceSynthesizer?.storedVoices ?? false, voiceCloning: voiceSynthesizer?.voiceCloning ?? false, designedVoices: (moderatorAgent.getPersona().voiceProfiles ?? []).filter((profile) => profile.designed).length, clonedVoices: (moderatorAgent.getPersona().voiceProfiles ?? []).filter((profile) => profile.designed?.clone).length, designedVoiceLifecycle: (() => { const states = { active: 0, consentRevoked: 0, deleted: 0, providerDeleteFailed: 0 }; for (const profile of moderatorAgent.getPersona().voiceProfiles ?? []) { if (!profile.designed) continue; const state = profile.designed.lifecycle?.state ?? 'active'; if (state === 'active') states.active++; else if (state === 'consent_revoked') states.consentRevoked++; else if (state === 'deleted') states.deleted++; else states.providerDeleteFailed++; } return states; })(), sampleRetention: (() => { const status = voiceSampleStore.status(moderatorAgent.getSettingsScope()); return { available: status.available, retained: status.retained, ...(status.nearestExpiry ? { nearestExpiry: status.nearestExpiry } : {}) }; })() },
    },
    funnelEngine,
    usageLedger: promptUsageLedger,
    budgetPolicies,
    budgetWorkspaceId,
    // #459: operator surface for prompt versions, sharing the one store.
    ownerPromptReport: {
      store: capabilities.promptVersions,
      platformText: STRICT_PERSONA_LOCK_HIERARCHY,
      gateContext: () => ({
        providerConfigured: llmProvider.isConfigured?.() ?? true,
        channelConnected: Boolean(metaClient) || whatsappClient?.getState().state === 'connected',
      }),
      onPointerMoved: (_scopeId, layer) => {
        if (layer === 'tenant') moderatorAgent.refreshPromptText();
      },
    },
    dashboardToken,
    bindHost: options.bindHost ?? process.env.HOST,
    teamCoordinatorProductionHost: productionHost,
    ...productionReadScope,
    dualMemoryManager,
    reflectionWorker,
    reflectionEngine,
    flywheel: flywheelStore && flywheelWorker ? {
      store: flywheelStore,
      brandId: learningBrandId,
      settings: () => resolveFlywheelSettings(moderatorAgent.getPersona()),
      worker: flywheelWorker,
      buildTurns: () => buildJudgeTurns({ memoryStore, customers: capabilities.customers, brandId: learningBrandId, flywheelStore }),
      emitCatalog: (emission) => emitCatalog(emission, 'crm'),
      apply: flywheelApply,
    } : undefined,
    rsiLedger,
    rsiOrchestrator,
    jepaWorldModel,
    transportMode,
    webhookReplay,
    // #413: phone quality + messaging tier on the status surface, with
    // transitions pushed to the operator cockpit as they happen.
    metaPhoneHealth: metaClient ? () => metaClient.fetchPhoneHealth() : undefined,
    // #719: Meta sends are recorded under this number's account key; health mirrors its tier.
    metaPhoneNumberId: transportMode === 'meta-cloud' ? metaConfig.phoneNumberId : undefined,
    accountRegistry: accountBinding.registry,
    accountId: accountBinding.account?.id,
    onMetaPhoneHealthTransition: metaClient ? ({ transitions, health, atMs }) => {
      sse.broadcast('meta_phone_health_transition', {
        atMs,
        kinds: transitions.map((t) => t.kind),
        severity: transitions.some((t) => t.severity === 'critical') ? 'critical'
          : transitions.some((t) => t.severity === 'warn') ? 'warn' : 'info',
        summary: transitions.map((t) => t.summary).join(' '),
        qualityRating: health === 'unavailable' ? 'unavailable' : health.qualityRating
      });
    } : undefined,
    runtimeProfile: runtimeProfile.name,
    capabilityMatrix: capabilityMatrix(runtimeProfile, transportMode),
    funnelDisabled: !runtimeProfile.funnelEnabled,
    mcpClientManager,
    broadcastOrchestrator,
    statusService,
    ceoSettings,
    capabilities,
    ...options.teamCoordinatorHost
  });

  registerCapabilityRoutes(app, capabilities, options.capabilityToken ?? process.env.AGENT_CAPABILITIES_OWNER_TOKEN ?? '', brandId);
  if (metaClient) registerMetaCloudWebhookRoutes(app, metaClient);

  // Enable HTTP response compression (gzip/deflate)
  app.use('*', compress());

  // Cache-Control headers for immutable hashed assets (only when actually served as non-HTML asset)
  app.use('/assets/*', async (c, next) => {
    await next();
    const contentType = c.res.headers.get('content-type') ?? '';
    if (c.res.status === 200 && !contentType.includes('text/html')) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    }
  });

  // Never let unknown /api/* routes fall through to the SPA HTML fallback.
  app.all('/api/*', (c) => c.json({ error: 'API endpoint not found' }, 404));

  // Serve static UI assets if built
  app.use('/*', serveStatic({ root: './ui/dist' }));
  app.get('*', async (c, next) => {
    c.header('Cache-Control', 'no-cache');
    return serveStatic({ path: './ui/dist/index.html' })(c, next);
  });

  const proactiveAbort = options.autoConnect && proactiveScheduler ? new AbortController() : undefined;
  if (proactiveAbort && proactiveScheduler) {
    void proactiveScheduler.start({
      signal: proactiveAbort.signal,
      onError: (error) => logEvent('warn', 'proactive_scheduler_tick_failed', { error: describeError(error) })
    });
  }
  // #453: durable CRM webhook delivery. Enqueue happens at the event
  // site; this sweep claims due ledger rows under a lease, retries on
  // the ladder, and dead-letters with an operator alert. It runs
  // regardless of WhatsApp connectivity — receivers are independent.
  const crmWebhookStore = memoryStore.getCrmStore();
  // #453: log sink here; registerCrmRoutes composes the live SSE broadcast
  // onto these sinks (mirroring transport_alert) when it owns the stream.
  crmWebhookStore.onWebhookAlert = (alert) =>
    logEvent('warn', 'crm_webhook_alert', { endpointId: alert.endpointId, kind: alert.kind, message: alert.message });
  crmWebhookStore.onWebhookAlertResolved = (alert) =>
    logEvent('info', 'crm_webhook_alert_resolved', { endpointId: alert.endpointId, kind: alert.kind });
  crmWebhookStore.onWebhookAlertAcknowledged = (alert) =>
    logEvent('info', 'crm_webhook_alert_acknowledged', { endpointId: alert.endpointId, kind: alert.kind });
  let webhookDrain: Promise<void> | undefined;
  let webhookDrainStopping = false;
  const drainWebhooks = () => {
    if (webhookDrain || webhookDrainStopping) return;
    webhookDrain = crmWebhookStore
      .drainDueWebhookDeliveries({ shouldContinue: () => !webhookDrainStopping })
      .then(() => undefined)
      .catch((error) => logEvent('warn', 'crm_webhook_drain_failed', { error: describeError(error) }))
      .finally(() => { webhookDrain = undefined; });
  };
  drainWebhooks();
  const webhookDrainTimer = setInterval(drainWebhooks, 30_000);
  webhookDrainTimer.unref();
  const stopWebhookDrain = () => {
    webhookDrainStopping = true;
    clearInterval(webhookDrainTimer);
    return webhookDrain;
  };

  // #504: Chatwoot mirror drain on the same cadence as webhook deliveries;
  // a Chatwoot outage retries on the ladder without touching WhatsApp turns.
  let chatwootDrain: Promise<void> | undefined;
  let chatwootDrainStopping = false;
  const drainChatwoot = () => {
    if (chatwootDrain || chatwootDrainStopping) return;
    chatwootDrain = chatwootBridge
      .drain({ shouldContinue: () => !chatwootDrainStopping })
      .then(() => undefined)
      .catch((error) => logEvent('warn', 'chatwoot_mirror_drain_failed', { error: describeError(error) }))
      .finally(() => { chatwootDrain = undefined; });
  };
  drainChatwoot();
  const chatwootDrainTimer = setInterval(drainChatwoot, 30_000);
  chatwootDrainTimer.unref();
  const stopChatwootDrain = () => {
    chatwootDrainStopping = true;
    clearInterval(chatwootDrainTimer);
    return chatwootDrain;
  };

  let deliveryRetryTimer: ReturnType<typeof setInterval> | undefined;
  if (options.autoConnect) {
    // Crash-between-ack recovery: rows accepted before a restart replay now.
    void webhookReplay.sweep().catch((error) => logEvent('warn', 'inbound_archive_boot_replay_failed', { error: describeError(error) }));
    deliveryRetryTimer = setInterval(() => {
      if (metaClient || whatsappClient?.getState().state === 'connected') {
        void sendIntents.dispatchDue().catch((error) => logEvent('warn', 'delivery_retry_scan_failed', { error: describeError(error) }));
      }
      void webhookReplay.sweep().catch((error) => logEvent('warn', 'inbound_archive_replay_sweep_failed', { error: describeError(error) }));
    }, 5000);
    deliveryRetryTimer.unref();
    if (whatsappClient) void whatsappClient.start();
  }

  const shutdown = async () => {
    muteWatchdog.stop();
    const webhookDrainFinished = stopWebhookDrain();
    void stopChatwootDrain();
    if (deliveryRetryTimer) clearInterval(deliveryRetryTimer);
    clearInterval(liveShareSweepTimer);
    clearInterval(inboundRecoveryTimer);
    clearInterval(heldDraftExpiryTimer);
    clearInterval(broadcastFollowUpTimer);
    clearInterval(statusTickTimer);
    retentionScheduler.stop();
    await reflectionWorker?.stopPeriodicSweep();
    proactiveCoordinator.stop();
    if (agendaTickTimer) clearInterval(agendaTickTimer);
    proactiveAbort?.abort();
    // WA-008: drain and retry outstanding learning-state writes before closing stores.
    await dualMemoryManager.flushPendingWrites();
    // WA-007: stop intake first so late inbound work is durably deferred to
    // the job ledger, then drain within a deadline and report what is left.
    burstAccumulator.stopIntake();
    const drainResult = await burstAccumulator.drain({ deadlineMs: 10_000 });
    if (!drainResult.completed) {
      logEvent('warn', 'burst_drain_deadline_elapsed', { inFlight: drainResult.inFlightChats.length });
    }
    sse.close();
    if (transportMode === 'baileys') {
      await whatsappClient?.disconnect(false);
      releasePairingLease(accountBinding.registry, accountBinding.account?.id);
    }
    await webhookDrainFinished;
    clearInterval(attributionTimer);
    if (conversionSyncTimer) clearInterval(conversionSyncTimer);
    attributionStore?.close();
    memoryStore.close();
    proactiveIntelligenceStore.close();
    rsiLedger?.close();
    shadowIngress?.close();
    participantAuthorization?.close();
    host?.close();
    recipientDirectory?.close();
    followUpAutopilot.stop();
    ceoSettings.close();
    capabilities.close();
    await mcpClientManager.shutdown();
    dataDirectoryUse.release();
  };

  const unregSchedulers = defaultLifecycle.register('schedulers', 'stop_ingestion', async () => {
    muteWatchdog.stop();
    void stopWebhookDrain();
    if (deliveryRetryTimer) clearInterval(deliveryRetryTimer);
    clearInterval(heldDraftExpiryTimer);
    clearInterval(broadcastFollowUpTimer);
    clearInterval(statusTickTimer);
    retentionScheduler.stop();
    await reflectionWorker?.stopPeriodicSweep();
    proactiveCoordinator.stop();
    if (agendaTickTimer) clearInterval(agendaTickTimer);
    proactiveAbort?.abort();
  });
  const unregBurst = defaultLifecycle.register('burst_queue', 'drain_queues', async () => {
    clearInterval(inboundRecoveryTimer);
    burstAccumulator.stopIntake();
    const result = await burstAccumulator.drain({ deadlineMs: 10_000 });
    if (!result.completed) {
      logEvent('warn', 'burst_drain_deadline_elapsed', { inFlight: result.inFlightChats.length });
    }
  });
  const unregTransport = defaultLifecycle.register('transport', 'disconnect_transport', async () => {
    sse.close();
    if (transportMode === 'baileys') {
      await whatsappClient?.disconnect(false);
      releasePairingLease(accountBinding.registry, accountBinding.account?.id);
    }
  });
  const unregDatastores = defaultLifecycle.register('datastores', 'close_datastores', async () => {
    await dualMemoryManager.flushPendingWrites();
    await stopWebhookDrain();
    clearInterval(attributionTimer);
    attributionStore?.close();
    memoryStore.close();
    proactiveIntelligenceStore.close();
    rsiLedger?.close();
    shadowIngress?.close();
    participantAuthorization?.close();
    host?.close();
    recipientDirectory?.close();
    followUpAutopilot.stop();
    ceoSettings.close();
    capabilities.close();
    await mcpClientManager.shutdown();
    dataDirectoryUse.release();
  });

  return {
    app,
    port,
    learningMirror,
    memoryStore,
    whatsappClient,
    metaClient,
    mcpClientManager,
    runtimeProfile: runtimeProfile.name,
    capabilityMatrix: capabilityMatrix(runtimeProfile, transportMode),
    recipientDirectory,
    transportMode,
    moderatorAgent,
    coordinator,
    inboundPlanner,
    proactiveScheduler,
    stopProactiveScheduler: () => proactiveAbort?.abort(),
    burstAccumulator,
    sse,
    capabilities,
    funnelEngine,
    dualMemoryManager,
    reflectionWorker,
    reflectionEngine,
    webhookReplay,
    shutdown,
    unregisterLifecycle: () => {
      unregSchedulers();
      unregBurst();
      unregTransport();
      unregDatastores();
    }
  };
}

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1';
  assertSafeDashboardBind(host, process.env.AGENT_DASHBOARD_TOKEN ?? '');
  assertTrustedProxyRequiresToken(process.env);
  const attachConfig = readRuntimeAttachConfig(process.env);
  // #202: the attach gateway is an owner-mode surface; legacy mode keeps it off.
  assertAttachAllowed(process.env, attachConfig !== undefined);
  defaultLifecycle.attachSignalHandlers();
  if (process.env.EVENT_LOOP_MONITOR_ENABLED !== 'false') {
    defaultLifecycle.registerEventLoopStallMonitor();
  }
  try {
    await bootWithRuntimeAttach(attachConfig, defaultLifecycle, async (attachPort, registerRuntimeReadMcp) => {
      const agent = await createFableWhatsAppAgent({ autoConnect: true, registerRuntimeReadMcp, bindHost: host });
      const server = Bun.serve({
        fetch: agent.app.fetch,
        port: agent.port,
        hostname: host
      });
      defaultLifecycle.registerHttpServer(server);
      if (attachPort !== undefined) logEvent('info', 'runtime_attach_listening', { host: '127.0.0.1', port: attachPort });
      logEvent('info', 'runtime_listening', { url: `http://localhost:${agent.port}` });
    });
  } catch (error) {
    await defaultLifecycle.shutdown('STARTUP_FAILURE');
    throw error;
  }
}

/**
 * #416: the owner's reply cap. An explicit option wins; the env var is the deployment knob, and a
 * missing or invalid value means off, which is the shipped default.
 */
export function resolveAutopilotReplyCap(
  options: { maxAutopilotRepliesPerConversation?: number },
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  const raw = options.maxAutopilotRepliesPerConversation ?? Number(env.AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(100, Math.floor(raw));
}
