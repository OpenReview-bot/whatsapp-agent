import { serveStatic } from 'hono/bun';
import { compress } from 'hono/compress';
import { registerCapabilityRoutes, type CapabilityEngine } from '../agent/capabilities-api';
import { registerSetupRoutes } from '../server/setup-routes';
import { registerPortableExportRoutes } from '../server/portable-export-routes';
import { registerClientTokenRoutes } from '../server/client-token-routes';
import { ClientTokenStore } from '../security/client-token-store';
import { resolveDataDir } from '../domain/data-dir';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { setupRoutesDeps } from './setup-probes';
import { startTimeRulesSweep, timeRulesEnabled } from '../crm/time-rules-runtime';
import type { ProductionParticipantAuthorization } from '../agent/team-coordinator/production-participant-authorization';
import type { ProductionTeamCoordinatorHost } from '../agent/team-coordinator/production-host';
import type { ProductionHostState } from '../server/team-coordinator-host-routes';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import type { ProactiveIntelligenceStore } from '../agent/proactive-intelligence-store';
import type { ProactiveCoordinator } from '../agent/proactive-coordinator';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import { createWebSearchProvider } from '../ai/providers/web-search';
import { type ModeratorAgent, STRICT_PERSONA_LOCK_HIERARCHY } from '../ai/moderator-agent';
import type { DossierReextractionService } from '../domain/dossier-reextract';
import type { TranscriptionProvider, TtsProvider } from '../ai/providers/speech';
import type { VoiceSampleStore } from '../ai/voice-sample-store';
import type { VoiceDonorVerifierSlot } from '../ai/voice-donor-roster';
import type { OwnerAgenda } from '../agenda/owner-agenda';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { BudgetPolicyStore } from '../ai/budget-policy-store';
import type { LiveShareService } from '../domain/live-share-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { WebhookReplayService } from '../domain/webhook-archive';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import { createApiServer } from '../server/api';
import type { FlywheelApplyService } from '../flywheel/apply';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import { type FlywheelWorker, buildJudgeTurns } from '../flywheel/worker';
import { resolveFlywheelSettings } from '../flywheel/types';
import { planVoiceDesign } from '../ai/voice-design-planner';
import { planFablePatch } from '../ai/fable-patch-planner';
import type { SSEBroadcaster } from '../server/sse';
import { announcingDrafts } from '../server/announcing-drafts';
import type { CatalogEmission, CatalogSource } from '../domain/event-catalog';
import type { HistoryBackfillService } from '../domain/history-backfill';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import { MetaAnalyticsClient } from '../transport/meta-analytics';
import type { MediaRetrievalService } from '../agent/media-retrieval';
import type { StatusService } from '../agent/status-service';
import { registerMetaCloudWebhookRoutes } from '../server/meta-cloud-routes';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { DualMemoryManager } from '../domain/learning-memory';
import type { ReflectionEngine } from '../ai/reflection-engine';
import type { RsiLedger } from '../domain/rsi-ledger';
import type { JepaWorldModel } from '../ai/jepa-world-model';
import type { RsiCycleOrchestrator } from '../ai/rsi-loop';
import { capabilityMatrix, type RuntimeProfileConfig } from '../runtime-profile';
import type { ReflectionWorker } from '../agent/reflection-worker';
import type { RetentionScheduler } from '../persistence/retention-sweep';
import { hashChatId, logEvent } from '../observability/safe-log';
import { type AttributionStore, agentVisibleOrigin, campaignRevenue, captureFunnelClick, createGraphLeadFetcher, processLeadAdsWebhook } from '../attribution';
import type { McpClientManager } from '../mcp/client-manager';
import type { AccountBinding } from '../accounts/account-binding';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { ConversionSender } from '../attribution/outbox';
import type { PollResults, PollVoteSelection } from '../domain/poll-message';
import type { LlmProvider } from '../ai/providers/llm-provider';
import type { DraftProvider } from '../ai/providers/draft';
import type { FableFunnelEngine } from '../funnel/engine';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type { ApiDependencies } from '../server/api-dependencies';
import type { ConversationSlaSweeper } from '../agent/conversation-sla-sweeper';
import type { MetaCloudApiConfig } from '../transport/meta-cloud-types';

/** Values createAgentApiApp reads from createFableWhatsAppAgent. */
export interface CreateAgentApiAppDeps {
  proactiveCoordinator: ProactiveCoordinator;
  proactiveIntelligenceStore: ProactiveIntelligenceStore;
  ownerAgenda: OwnerAgenda | undefined;
  brandId: string | undefined;
  recipientDirectory: ContactIdentityDirectory | undefined;
  captureAttribution: boolean;
  funnelCaptureBrandId: string | undefined;
  attributionStore: AttributionStore | undefined;
  metaConversionSender: ConversionSender | undefined;
  googleConversionSender: ConversionSender | undefined;
  capabilities: CapabilityEngine;
  ceoSettings: CeoExecutiveSettingsStore;
  slaSweeper?: ConversationSlaSweeper;
  memoryStore: MemoryStore;
  options: FableWhatsAppAgentOptions;
  runPollAutomationActions: (chatId: string, event: "poll_vote" | "poll_closed", pollSelection?: PollVoteSelection, pollResults?: PollResults) => Promise<void>;
  whatsappClient: WhatsAppSocketClient | undefined;
  historyBackfill: HistoryBackfillService;
  labelSync: LabelSyncService | undefined;
  moderatorAgent: ModeratorAgent;
  dossierReextraction: DossierReextractionService;
  sendIntents: SendIntentService;
  groupAdmin: GroupAdminService | undefined;
  verification: WhatsAppVerificationService;
  liveShares: LiveShareService;
  chatwootBridge: ChatwootBridge;
  diagnostics: DiagnosticsCore;
  mediaRetrieval: MediaRetrievalService;
  retentionScheduler: RetentionScheduler;
  sse: SSEBroadcaster;
  audioTranscriber: AudioTranscriber;
  voiceSynthesizer: TtsProvider | undefined;
  voiceSampleStore: VoiceSampleStore;
  voiceDonorVerifier: VoiceDonorVerifierSlot;
  llmProvider: LlmProvider;
  transcriptionSlot: TranscriptionProvider;
  draftSlot: DraftProvider;
  host: ProductionTeamCoordinatorHost | undefined;
  participantAuthorization: ProductionParticipantAuthorization | undefined;
  funnelEngine: FableFunnelEngine | undefined;
  promptUsageLedger: AiUsageLedger;
  budgetPolicies: BudgetPolicyStore;
  budgetWorkspaceId: string;
  metaClient: MetaCloudApi | undefined;
  dashboardToken: string;
  productionHost: ProductionHostState | undefined;
  productionReadScope: Partial<ApiDependencies> | undefined;
  dualMemoryManager: DualMemoryManager;
  reflectionWorker: ReflectionWorker | undefined;
  reflectionEngine: ReflectionEngine | undefined;
  flywheelStore: FlywheelStore | undefined;
  flywheelWorker: FlywheelWorker | undefined;
  learningBrandId: string;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  flywheelApply: FlywheelApplyService | undefined;
  rsiLedger: RsiLedger | undefined;
  rsiOrchestrator: RsiCycleOrchestrator | undefined;
  jepaWorldModel: JepaWorldModel | undefined;
  transportMode: 'baileys' | 'meta-cloud';
  webhookReplay: WebhookReplayService;
  metaConfig: MetaCloudApiConfig;
  accountBinding: AccountBinding;
  runtimeProfile: RuntimeProfileConfig;
  mcpClientManager: McpClientManager;
  broadcastOrchestrator: BroadcastOrchestrator;
  statusService: StatusService;
}

/** Builds the HTTP API app and its static UI routes from the wired runtime services. */
export function createAgentApiApp(deps: CreateAgentApiAppDeps) {
  const {
    proactiveCoordinator, proactiveIntelligenceStore, ownerAgenda, brandId, recipientDirectory,
    captureAttribution, funnelCaptureBrandId, attributionStore, metaConversionSender, googleConversionSender,
    capabilities, ceoSettings, slaSweeper, memoryStore, options, runPollAutomationActions, historyBackfill,
    moderatorAgent, dossierReextraction, sendIntents, groupAdmin, verification, liveShares, chatwootBridge,
    diagnostics, mediaRetrieval, retentionScheduler, sse, audioTranscriber, voiceSynthesizer,
    voiceSampleStore, voiceDonorVerifier, llmProvider, transcriptionSlot, draftSlot, host, funnelEngine, promptUsageLedger,
    budgetPolicies, budgetWorkspaceId, metaClient, dashboardToken, productionReadScope, dualMemoryManager,
    learningBrandId, emitCatalog, rsiLedger, rsiOrchestrator, jepaWorldModel, transportMode, webhookReplay,
    metaConfig, accountBinding, runtimeProfile, mcpClientManager, broadcastOrchestrator, statusService
  } = deps;
  // #926: owner time rules run on a timer only with WA_TIME_RULES=1; each rule is off until enabled.
  if (timeRulesEnabled() && memoryStore) {
    startTimeRulesSweep({
      store: capabilities.timeRules, brandId: 'default',
      sources: {
        listContactActivity: (after, limit) => memoryStore.listContactActivity(after, limit),
        deal: (chatId) => capabilities.salesPipeline.getDeal('default', chatId),
        lastOrderAt: (chatId) => capabilities.salesOrders.latestOrderForChat('default', chatId)?.createdAt,
      },
      targets: {
        notices: memoryStore.getNoticeStore(),
        addTagToContact: (chatId, tagName) => memoryStore.getCrmStore().addTagToContact(chatId, tagName),
        getDossier: (chatId) => memoryStore.getDossier(chatId),
        saveDossier: (dossier) => memoryStore.saveDossier(dossier),
      },
    });
  }
  // #930: settings changes are also appended to the tamper-evident audit chain.
  if (typeof memoryStore?.getSettingsAuditStore === 'function') memoryStore.getSettingsAuditStore().mirrorTo(capabilities.auditChain);
  // #1112: one lazily opened store serves both the owner's token routes and the dashboard's check.
  let clientTokenStore: ClientTokenStore | undefined;
  const clientTokens = () => (clientTokenStore ??= new ClientTokenStore(openDatabase(dataFilePath('main', memoryStore?.getDataDir() ?? resolveDataDir()))));
  const app = createApiServer({
    clientTokens,
    // #930: reading a customer's file or conversation is written to the audit chain.
    auditChain: capabilities.auditChain,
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
    whatsappClient: deps.whatsappClient,
    historyBackfill,
    labelSync: deps.labelSync,
    moderatorAgent,
    dossierReextraction,
    sendIntents,
    groupAdmin,
    verification,
    liveShares,
    chatwootBridge,
    slaSweeper,
    diagnostics,
    mediaRetrieval,
    retention: retentionScheduler,
    sse,
    audioTranscriber,
    voiceSynthesizer,
    voiceSampleStore,
    voiceDonorVerifier,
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
            ? deps.participantAuthorization?.summary({ workspaceId: host.dashboardOwner.workspaceId, ownerId: host.dashboardOwner.actorId })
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
        channelConnected: Boolean(metaClient) || deps.whatsappClient?.getState().state === 'connected',
      }),
      onPointerMoved: (_scopeId, layer) => {
        if (layer === 'tenant') moderatorAgent.refreshPromptText();
      },
    },
    dashboardToken,
    bindHost: options.bindHost ?? process.env.HOST,
    teamCoordinatorProductionHost: deps.productionHost,
    ...productionReadScope,
    dualMemoryManager,
    reflectionWorker: deps.reflectionWorker,
    reflectionEngine: deps.reflectionEngine,
    flywheel: deps.flywheelStore && deps.flywheelWorker ? {
      store: deps.flywheelStore,
      brandId: learningBrandId,
      settings: () => resolveFlywheelSettings(moderatorAgent.getPersona()),
      worker: deps.flywheelWorker,
      buildTurns: () => buildJudgeTurns({ memoryStore, customers: capabilities.customers, brandId: learningBrandId, flywheelStore: deps.flywheelStore }),
      emitCatalog: (emission) => emitCatalog(emission, 'crm'),
      apply: deps.flywheelApply,
    } : undefined,
    rsiLedger,
    rsiOrchestrator,
    jepaWorldModel,
    transportMode,
    demoMode: options.demoMode === true,
    webhookReplay,
    // #413: phone quality + messaging tier on the status surface, with
    // transitions pushed to the operator cockpit as they happen.
    metaPhoneHealth: metaClient ? () => metaClient.fetchPhoneHealth() : undefined,
    // #719: Meta sends are recorded under this number's account key; health mirrors its tier.
    metaPhoneNumberId: transportMode === 'meta-cloud' ? metaConfig.phoneNumberId : undefined,
    metaClient,
    metaBilledAnalytics: transportMode === 'meta-cloud'
      ? (() => {
        const analyticsClient = new MetaAnalyticsClient({
          config: metaConfig,
          cache: memoryStore.getMetaAnalyticsCache(),
        });
        return (query) => analyticsClient.fetchBilledAnalytics(query);
      })()
      : undefined,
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

  registerCapabilityRoutes(
    app,
    capabilities,
    options.capabilityToken ?? process.env.AGENT_CAPABILITIES_OWNER_TOKEN ?? '',
    brandId,
    typeof memoryStore?.getSettingsAuditStore === 'function' ? memoryStore.getSettingsAuditStore() : undefined,
    memoryStore ? announcingDrafts(memoryStore, sse) : undefined,
  );
  if (metaClient) registerMetaCloudWebhookRoutes(app, metaClient);
  // #929: the owner's secret-free export and its guarded, undoable restore.
  registerPortableExportRoutes(app, {
    dataDir: () => memoryStore?.getDataDir() ?? resolveDataDir(), audit: capabilities.auditChain, ownerSecret: dashboardToken || undefined,
  });
  // #1112: the owner issues and revokes scoped dashboard client tokens.
  registerClientTokenRoutes(app, { tokens: clientTokens, audit: capabilities.auditChain });
  // #927: the first-run setup checklist, from probes run on each read.
  registerSetupRoutes(app, setupRoutesDeps({ brandId: brandId ?? 'default', capabilities, memoryStore, moderatorAgent, llmProvider, metaClient, whatsappClient: deps.whatsappClient }));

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
  return { app };
}
