import { liveSettingsModel } from './domain/setup-state';
import { llmKnownModelIds } from './ai/providers/llm-provider';
import { createInboundPlanner } from './agent/inbound-planner';
import type { ProductionParticipantAuthorization } from './agent/team-coordinator/production-participant-authorization';
import { assertAttachAllowed } from './runtime-mode';
import type { TeamDeliveryVerifier } from './agent/team-coordinator/delivery';
import { validateShadowMetaSetup } from './agent/team-coordinator/shadow-ingress';
import { CeoExecutiveSettingsStore } from './agent/team-coordinator/executive/ceo-settings';
import { type createExecutiveTeamRoute, ExecutiveTeamSendError } from './agent/team-coordinator/executive/team-bridge';
import type { ProactiveEngagementScheduler } from './agent/proactive-scheduler';
import type { BroadcastOrchestrator } from './agent/broadcast-orchestrator';
import { AudioTranscriber } from './ai/audio-transcriber';
import { createLlmProvider, resolveGeminiProviderConfig } from './ai/provider-config';
import { ModeratorAgent } from './ai/moderator-agent';
import { DossierReextractionService } from './domain/dossier-reextract';
import { createTranscriptionProvider, createTtsProviderFromEnv } from './ai/providers/speech';
import { withDesignedVoiceUsageAudit } from './ai/designed-voice-lifecycle';
import type { VoiceDonorVerifierSlot } from './ai/voice-donor-roster';
import { createVoiceSampleStoreFromEnv } from './ai/voice-sample-store';
import { createHostDraftProvider } from './ai/providers/vertex-draft-host';
import { MemoryStore } from './domain/memory-store';
import { resolveDataDir } from './domain/data-dir';
import { type SendIntentService } from './domain/send-intent-service';
import { meterProvider } from './ai/metered-provider';
import type { BudgetAgentId } from './ai/budget-policy-store';
import type { ChatwootBridge } from './integrations/chatwoot/chatwoot-bridge';
import { type OutboundGate } from './domain/outbound-budget';
import { type WhatsAppVerificationService } from './domain/whatsapp-verification';
import { DiagnosticsCore } from './observability/diagnostics-core';
import { HumanRateLimiter } from './domain/rate-limiter';
import { resolveActiveRouterPreferences } from './flywheel/router-preferences';
import { SSEBroadcaster } from './server/sse';
import {
  type CatalogEmission, type CatalogSource,
} from './domain/event-catalog';
import type { CallHandler } from './agent/call-handler';
import type { GroupAdminService } from './agent/group-admin-service';
import { assertSafeDashboardBind } from './server/dashboard-auth';
import { assertTrustedProxyRequiresToken } from './server/host-pinning';
import { type WhatsAppSocketClient } from './transport/whatsapp-socket';
import type { LabelSyncService } from './crm/label-sync-service';
import type { StatusService } from './agent/status-service';
import { resolveRuntimeProfile, capabilityMatrix } from './runtime-profile';
import { DataDirectoryUse } from './persistence/data-directory-use';
import { resolveRuntimeDatastore } from './persistence/postgres/runtime-selection';
import { isAbsolute, join } from 'node:path';
import { describeError, logEvent } from './observability/safe-log';
import { formatPreUpgradeSnapshot, preUpgradeSnapshot } from './persistence/upgrade-snapshot';
import { agentVisibleOrigin } from './attribution';
import { defaultLifecycle } from './server/lifecycle';
import { bootWithRuntimeAttach, readRuntimeAttachConfig } from './server/runtime-attach';
import { McpClientManager } from './mcp/client-manager';
import { DATA_DIRECTORIES } from './persistence/sqlite/data-files';
import { resolveAccountBinding } from './accounts/account-binding';
export { resolveAutopilotReplyCap } from './startup/agent-options';
import { createAgentShutdown } from './startup/agent-shutdown';
import type { FableWhatsAppAgentOptions } from './startup/agent-options';
import { startBackgroundWork } from './startup/background-work';
import { createAgentApiApp } from './startup/api-app';
import { startMediaServices } from './startup/media-services';
import { wireOwnerAgenda } from './startup/owner-agenda';
import { wireProductionHost } from './startup/production-host';
import { wireBroadcastAndFunnel } from './startup/broadcast-funnel';
import { wireChannelServices } from './startup/channel-services';
import { wireStatusAndChatwoot } from './startup/status-chatwoot';
import { wireSendIntents } from './startup/send-intents';
import { wireTemplateAuthorization } from './startup/template-authorization';
import { wireMetaTransport } from './startup/meta-transport';
import { wireBaileysTransport } from './startup/baileys-transport';
import { wirePollAutomation } from './startup/poll-automation';
import { wireInboundPipeline } from './startup/inbound-pipeline';
import { wireExecutiveTeam } from './startup/executive-team';
import { wireLearningStack } from './startup/learning-stack';
import { wireAttributionAndCapabilities } from './startup/attribution-capabilities';
import { createApprovalReplyReader } from './crm/approval-reply-reader';
import { announcingDrafts } from './server/announcing-drafts';

function buildMcpClientManager(brandId: string, memoryStore: MemoryStore, sse: SSEBroadcaster): McpClientManager {
  return new McpClientManager({
    brandId,
    store: memoryStore.getMcpConnectionStore(),
    keepAliveIntervalMs: 45_000,
    onStateChange: () => sse.broadcast('mcp_updated', { updatedAt: Date.now() }),
  });
}

export async function createFableWhatsAppAgent(options: FableWhatsAppAgentOptions = {}) {
  // Fail before constructing a SQLite store if a partial PostgreSQL cutover was requested.
  resolveRuntimeDatastore();
  const port = options.port ?? Number(process.env.PORT || 3000);
  const dataDir = resolveDataDir(options.dataDir);
  const transportMode = options.transport ?? process.env.WHATSAPP_TRANSPORT ?? 'baileys';
  if (transportMode !== 'baileys' && transportMode !== 'meta-cloud') {
    throw new Error('Unsupported WhatsApp transport mode');
  }
  // #952: with WA_UPGRADE_SNAPSHOT on, a data directory with pending migrations is snapshotted
  // before anything opens it. Flag off by default: with the flag off this is one env read.
  const preUpgrade = preUpgradeSnapshot({ dataDir });
  if (preUpgrade.taken) logEvent('info', 'pre_upgrade_snapshot_taken', { path: preUpgrade.path });
  else if (preUpgrade.reason !== 'flag_off') logEvent('info', 'pre_upgrade_snapshot_skipped', { reason: preUpgrade.reason });
  if (preUpgrade.taken) logEvent('info', 'pre_upgrade_snapshot_detail', { line: formatPreUpgradeSnapshot(preUpgrade) });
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
  // ADR-0003: the roster is wired below; until then roster-linked donor voices refuse.
  const voiceDonorVerifier: VoiceDonorVerifierSlot = {};
  const rawVoiceSynthesizer = runtimeProfile.voiceEnabled ? createTtsProviderFromEnv(process.env) : undefined;
  const voiceSynthesizer = rawVoiceSynthesizer
    ? withDesignedVoiceUsageAudit(rawVoiceSynthesizer, { recordDesignedVoiceUse: (id) => moderatorAgentHolder.agent?.recordDesignedVoiceUse(id) }, voiceDonorVerifier)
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
  let proactiveScheduler: ProactiveEngagementScheduler | undefined;
  const {
    capabilities, attributionStore, recipientDirectory, captureAttribution, funnelCaptureBrandId,
    conversionSuppression, metaConversionSender, googleConversionSender, attributionTimer,
    conversionSyncTimer
  } = wireAttributionAndCapabilities({
    transportMode, dataDir, get proactiveScheduler() { return proactiveScheduler; }, brandId, options,
    meteredProvider, memoryStore, voiceSynthesizer
  });
  const audioTranscriber = new AudioTranscriber(llmProvider);
  const rateLimiter = new HumanRateLimiter();

  const {
    learningBrandId, dualMemoryManager, jepaWorldModel, proactiveIntelligenceStore, flywheelStore,
    flywheelPromptVersions, moderatorAgentRef, reflectionWorker, reflectionEngine, flywheelWorker,
    flywheelApply, rsiLedger, rsiOrchestrator, learningMirror
  } = await wireLearningStack({
    options, dataDir, memoryStore, runtimeProfile, meteredProvider, capabilities, emitCatalog
  });

  const mcpClientManager = buildMcpClientManager(learningBrandId, memoryStore, sse);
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
  llmProvider.setUnifiedModel(() => liveSettingsModel(moderatorAgent.getPersona().model, llmKnownModelIds(llmProvider.models)));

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
  const { coordinator, sendExecutiveText, followUpAutopilot, slaSweeper } = wireExecutiveTeam({
    deferredServices, memoryStore, moderatorAgent, get executiveTeamRoute() { return executiveTeamRoute; },
    ceoSettings, meteredProvider, sse, capabilities, emitCatalog, dataDir, teamGovernedChat, options,
    inboundPlanner, brandId
  });

  let participantAuthorization: ProductionParticipantAuthorization | undefined;
  // #260 slice 3: the Meta Cloud number as a WhatsApp jid, read from the phone health endpoint at
  // start. Team consent messages (TC-ID / TC-CONSENT / TC-REVOKE) are accepted only while it is known.
  let metaReceivingAccount: string | undefined;
  const TEAM_PROVIDER_COMMAND = /^TC-(?:ID|CONSENT|REVOKE)(?:\s|$)/;
  const {
    transportHealth, correctionSideEffects, presenceTracker, handleInboundMessage, burstAccumulator,
    inboundOwner, webhookReplayRef, customerTyping, retentionScheduler, inboundRecoveryTimer,
    heldDraftExpiryTimer, shadowIngress
  } = wireInboundPipeline({
    moderatorAgent, transportMode, sse, memoryStore, emitCatalog, rateLimiter, learningBrandId,
    deferredServices, coordinator, reflectionWorker, flywheelStore,
    get whatsappClient() { return whatsappClient; }, get metaClient() { return metaClient; },
    get voiceTransportReady() { return voiceTransportReady; }, options, recipientDirectory, dataDir,
    dossierReextraction, brandId, get proactiveScheduler() { return proactiveScheduler; },
    approvalReplies: createApprovalReplyReader({
      rounds: capabilities.approvalRounds, drafts: announcingDrafts(memoryStore, sse), notices: memoryStore.getNoticeStore(), brandId: brandId ?? 'default',
      dialect: (brand) => capabilities.salesPipeline.getConfig(brand).dialect,
    }),
    get recordAttribution() { return recordAttribution; }, get chatwootBridge() { return chatwootBridge; },
    diagnostics, ceoSettings
  });

  const { linkPreviewResolver, handlePollVote, runPollAutomationActions } = wirePollAutomation({
    moderatorAgent, transportMode, memoryStore, flywheelStore, learningBrandId, deferredServices, rateLimiter,
    sse, emitCatalog
  });

  const { historyBackfill, muteWatchdog } = wireBaileysTransport({
    runtimeProfile, transportMode, dataDir, audioTranscriber, linkPreviewResolver, transportHealth, sse,
    emitCatalog, memoryStore, get sendIntents() { return sendIntents; }, deferredServices,
    get broadcastOrchestrator() { return broadcastOrchestrator; }, correctionSideEffects, presenceTracker,
    moderatorAgent, handlePollVote, get participantAuthorization() { return participantAuthorization; },
    handleInboundMessage,
    get whatsappClient() { return whatsappClient; }, set whatsappClient(value) { whatsappClient = value; },
    options, get labelSync() { return labelSync; }, set labelSync(value) { labelSync = value; }, ceoSettings
  });

  const { metaClient, webhookReplay, recordAttribution } = wireMetaTransport({
    captureAttribution, funnelCaptureBrandId, attributionStore, brandId, metaConfig, sse, memoryStore,
    emitCatalog, recipientDirectory, audioTranscriber, deferredServices, TEAM_PROVIDER_COMMAND,
    burstAccumulator, transportHealth, handleInboundMessage, inboundOwner,
    get participantAuthorization() { return participantAuthorization; },
    get metaReceivingAccount() { return metaReceivingAccount; }, get sendIntents() { return sendIntents; },
    get broadcastOrchestrator() { return broadcastOrchestrator; }, transportMode, options, whatsappClient,
    diagnostics, webhookReplayRef
  });

  const {
    verifyAgendaTemplateAuthorization, agendaRef, verifyProactiveTemplateAuthorization, sendChatReaction,
    voiceTransportReady, lastInboundAtMs, agendaForTemplateVerify, agendaOutcomeFromIntent
  } = wireTemplateAuthorization({
    memoryStore, metaClient, transportMode, whatsappClient, options, recipientDirectory, brandId,
    capabilities
  });

  // #260 slice 2: set once the production host is known (it is built after this service).
  // Until then, and on any deployment without the host, owner and Meta Cloud, team sends deny.
  let teamDeliveryVerifier: TeamDeliveryVerifier | undefined;
  const { sendIntents, verification, outboundGate } = wireSendIntents({
    ceoSettings, sendExecutiveText, moderatorAgent, memoryStore, emitCatalog, deferredServices,
    whatsappClient, transportMode, recipientDirectory, brandId,
    get teamDeliveryVerifier() { return teamDeliveryVerifier; }, teamGovernedChat, conversionSuppression,
    diagnostics, customerTyping, metaClient, metaConfig, verifyAgendaTemplateAuthorization, agendaRef,
    verifyProactiveTemplateAuthorization, linkPreviewResolver, sendChatReaction, voiceSynthesizer,
    voiceTransportReady, dataDir, lastInboundAtMs, sse
  });

  const { statusService, chatwootBridge, statusTickTimer } = wireStatusAndChatwoot({
    memoryStore, sendIntents, transportMode, whatsappClient, emitCatalog, sse, moderatorAgent,
    deferredServices, dataDir
  });

  const { groupAdmin } = wireChannelServices({
    get whatsappClient() { return whatsappClient; }, deferredServices, memoryStore, moderatorAgent,
    sendIntents, sse, emitCatalog, options, learningBrandId, proactiveIntelligenceStore, runtimeProfile,
    metaClient, recipientDirectory, brandId,
    get proactiveScheduler() { return proactiveScheduler; }, set proactiveScheduler(value) { proactiveScheduler = value; },
    capabilities
  });

  const { broadcastStore, funnelEngine, broadcastOrchestrator, broadcastFollowUpTimer } = wireBroadcastAndFunnel({
    memoryStore, meteredProvider, moderatorAgent, capabilities, brandId,
    get whatsappClient() { return whatsappClient; }, metaClient, linkPreviewResolver, verification,
    voiceSynthesizer, transportMode, outboundGate, sse, deferredServices, statusService, runtimeProfile, port,
    sendIntents
  });

  const { dashboardToken, host, productionHost, productionReadScope } = wireProductionHost({
    options, dataDir, get whatsappClient() { return whatsappClient; }, transportMode,
    get participantAuthorization() { return participantAuthorization; }, set participantAuthorization(value) { participantAuthorization = value; },
    metaClient, brandId,
    get metaReceivingAccount() { return metaReceivingAccount; }, set metaReceivingAccount(value) { metaReceivingAccount = value; },
    recipientDirectory, memoryStore, metaConfig,
    get teamDeliveryVerifier() { return teamDeliveryVerifier; }, set teamDeliveryVerifier(value) { teamDeliveryVerifier = value; },
    deferredServices,
    get executiveTeamRoute() { return executiveTeamRoute; }, set executiveTeamRoute(value) { executiveTeamRoute = value; },
    ceoSettings, draftSlot
  });
  const donorRoster = participantAuthorization;
  if (donorRoster) voiceDonorVerifier.current = { verify: (link, context) => donorRoster.verifyVoiceDonor(link, context) };

  const { proactiveCoordinator, ownerAgenda, agendaTickTimer } = wireOwnerAgenda({
    options, dashboardToken, brandId, memoryStore, ceoSettings, transportMode, recipientDirectory,
    capabilities, metaClient, lastInboundAtMs, sendIntents, moderatorAgent, agendaForTemplateVerify,
    proactiveIntelligenceStore, learningBrandId, agendaOutcomeFromIntent, sse, agendaRef, broadcastStore,
    jepaWorldModel
  });

  const { liveShares, mediaRetrieval, liveShareSweepTimer } = startMediaServices({
    memoryStore, dataDir, get whatsappClient() { return whatsappClient; }, metaClient, sendIntents
  });

  // Create API App
  const { app } = createAgentApiApp({
    proactiveCoordinator, proactiveIntelligenceStore, ownerAgenda, brandId, recipientDirectory,
    captureAttribution, funnelCaptureBrandId, attributionStore, metaConversionSender, googleConversionSender,
    capabilities, ceoSettings, slaSweeper, memoryStore, options, runPollAutomationActions,
    get whatsappClient() { return whatsappClient; }, historyBackfill, get labelSync() { return labelSync; },
    moderatorAgent, dossierReextraction, sendIntents, groupAdmin, verification, liveShares, chatwootBridge,
    diagnostics, mediaRetrieval, retentionScheduler, sse, audioTranscriber, voiceSynthesizer,
    voiceSampleStore, voiceDonorVerifier, llmProvider, transcriptionSlot, draftSlot, host,
    get participantAuthorization() { return participantAuthorization; }, funnelEngine, promptUsageLedger,
    budgetPolicies, budgetWorkspaceId, metaClient, dashboardToken,
    productionHost, productionReadScope, dualMemoryManager,
    reflectionWorker, reflectionEngine,
    flywheelStore, flywheelWorker,
    learningBrandId, emitCatalog, flywheelApply, rsiLedger, rsiOrchestrator,
    jepaWorldModel, transportMode, webhookReplay, metaConfig, accountBinding, runtimeProfile,
    mcpClientManager, broadcastOrchestrator, statusService
  });

  const { stopWebhookDrain, stopChatwootDrain, deliveryRetryTimer, proactiveAbort } = startBackgroundWork({
    options, get proactiveScheduler() { return proactiveScheduler; }, memoryStore, chatwootBridge,
    webhookReplay, metaClient, get whatsappClient() { return whatsappClient; }, sendIntents
  });

  const { shutdown, unregSchedulers, unregBurst, unregTransport, unregDatastores } = createAgentShutdown({
    muteWatchdog, stopWebhookDrain, stopChatwootDrain,
    deliveryRetryTimer, liveShareSweepTimer, inboundRecoveryTimer,
    heldDraftExpiryTimer, broadcastFollowUpTimer, statusTickTimer, retentionScheduler,
    reflectionWorker, proactiveCoordinator,
    agendaTickTimer, proactiveAbort, dualMemoryManager, burstAccumulator,
    sse, transportMode, get whatsappClient() { return whatsappClient; }, accountBinding, attributionTimer,
    conversionSyncTimer, attributionStore, memoryStore, proactiveIntelligenceStore, rsiLedger, shadowIngress,
    get participantAuthorization() { return participantAuthorization; }, host, recipientDirectory,
    followUpAutopilot, ceoSettings, capabilities, mcpClientManager, dataDirectoryUse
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
