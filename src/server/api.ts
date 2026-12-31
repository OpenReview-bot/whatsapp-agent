import { registerOwnerAttributionReport } from '../attribution/owner-report';
import { registerFunnelCaptureRoutes } from './funnel-capture-routes';
import { registerLeadAdsRoutes } from './lead-ads-routes';
import { registerOwnerPromptRoutes } from '../prompts/routes';
import { registerOwnerAgendaRoutes } from '../agenda/owner-agenda-routes';
import { registerPublicBookingRoutes } from '../agenda/public-booking-routes';
import { secureHeaders } from 'hono/secure-headers';
import { registerGroupRoutes } from './group-routes';
import { registerLearningRoutes } from './learning-routes';
import { registerProactiveRoutes } from './proactive-routes';
import { registerAuditRoutes } from './audit-routes';
import { registerPersonaRoutes } from './persona-routes';
import { registerInboundOpsRoutes } from './inbound-ops-routes';
import { registerFunnelRoutes } from './funnel-routes';
import { registerDatabaseRoutes } from './database-routes';
import { registerContactRoutes } from './contact-routes';
import { registerOperationRoutes } from './operation-routes';
import { registerChatMemoryRoutes } from './chat-memory-routes';
import { registerPollLiveRoutes } from './poll-live-routes';
import { registerShareableSourceRoutes } from './shareable-source-routes';
import { registerDraftRoutes } from './draft-routes';
import { registerAssignmentRoutes } from './assignment-routes';
import { registerChatAdminRoutes } from './chat-admin-routes';
import { registerContactAgreementsRoutes } from './contact-agreements-routes';
import { registerConversationNotesRoutes } from './conversation-notes-routes';
import { registerConversationSlaRoutes } from './conversation-sla-routes';
import { registerOwnerSettingsRegistry } from './settings-registry-wiring';
import { registerGroupAntiForwardRoutes } from './group-anti-forward-routes';
import { registerApiMcpRoutes } from './api-mcp-routes';
import { registerChatListRoutes } from './chat-list-routes';
import { registerConnectionStatusRoutes } from './connection-status-routes';
import { registerLiveRoutes } from './live-routes';
import { registerOwnerSendRoutes } from './owner-send-routes';
import { registerRichSendRoutes } from './rich-send-routes';
import { isMetaFlowsEnabled, registerMetaFlowRoutes } from './meta-flow-routes';
import { registerRuntimeHealthRoutes } from './runtime-health-routes';
import { registerMetaAnalyticsRoutes } from './meta-analytics-routes';
import { registerWorkspaceEmbeddedSignup } from './meta-embedded-signup-routes';
import { registerMcpToolProfileRoutes } from './mcp-tool-profile-routes';
import { embeddedSignupCspSources } from '../transport/meta-embedded-signup-config';
import { registerMediaRetrievalRoutes } from './media-retrieval-routes';
import { registerDiagnosticsRoutes } from './diagnostics-routes';
import { registerOwnerReportRoutes } from './owner-report-routes';
import { registerCallLogRoutes } from './call-log-routes';
import { registerWorkspaceRoutes } from './workspace-routes';
import { registerStickerStudioRoutes } from './sticker-studio-routes';
import { registerMessageRoutes } from './message-routes';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { fetchGuardedImage } from '../agent/media-bounds';
import { prepareMediaForSend, resolveMediaRoots } from '../media/media-store';
import { sharedAudioPrep } from '../media/audio-prep';
import { selectVoiceProfile } from '../ai/voice-synthesizer';
import { resolveDataDir } from '../domain/data-dir';
import { SendIntentService } from '../domain/send-intent-service';
import { createWhatsAppVerificationService } from '../domain/whatsapp-verification';
import { registerVerificationRoutes } from './verification-routes';
import { registerNoticeRoutes } from './notice-routes';
import { createDefaultFunnelEngine } from '../funnel/default-engine';
import { registerDashboardAuth, isAppOwnerSession } from './dashboard-auth';
import {
  evaluateHostPinning,
  resolveHostPinningConfig,
  type HostPinningConfig,
} from './host-pinning';
import {
  registerTeamCoordinatorApprovalPreviewRoutes,
} from './team-coordinator-approval-preview-routes';
import { registerTeamCoordinatorApprovalRoutes } from './team-coordinator-approval-routes';
import { registerTeamCoordinatorHostRoutes } from './team-coordinator-host-routes';
import { registerTeamCoordinatorGrantRoutes } from './team-coordinator-grant-routes';
import { registerProjectEnrollmentRequests } from './team-coordinator-enrollment-requests';
import {
  registerTeamCoordinatorRuntimeControlsRoutes,
} from './team-coordinator-runtime-controls-routes';
import { registerExecutiveTeamLinkRoutes } from './team-coordinator-executive-team-link-routes';
import { registerProjectLibraryRoutes } from './team-coordinator-library-routes';
import { registerTeamCoordinatorDraftProposeRoutes } from './team-coordinator-draft-propose-routes';
import {
  registerTeamCoordinatorDraftAssignmentRoutes,
} from './team-coordinator-draft-assignment-routes';
import { registerTeamCoordinatorContextRoutes } from './team-coordinator-context-routes';
import { registerTeamCoordinatorMemberRoutes } from './team-coordinator-member-routes';
import { registerTeamCoordinatorMutationRoutes } from './team-coordinator-mutation-routes';
import { registerTeamCoordinatorMetadataRoutes } from './team-coordinator-metadata-routes';
import { registerTeamCoordinatorProjectRoutes } from './team-coordinator-project-routes';
import { registerTeamCoordinatorRoutes } from './team-coordinator-routes';
import { registerCeoExecutiveSettingsRoutes } from './team-coordinator-executive-routes';
import { registerBroadcastRoutes } from './broadcast-routes';
import { registerStatusRoutes } from './status-routes';
import { registerOwnerIdentityReview } from './owner-identity-review';
import { registerCrmRoutes } from '../crm/crm-routes';
import { registerClaimBackfillRoutes } from './claim-backfill-routes';
import { registerChatwootRoutes } from '../integrations/chatwoot/chatwoot-routes';
import { BroadcastComposer } from '../agent/broadcast-composer';
import { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import { AiUsageLedger } from '../ai/usage-ledger';
import { AiTrafficRadar } from './ai-traffic-radar';
import { registerOpsSecurityRoutes } from './ops-security-routes';
import { registerControlPlaneRoutes } from './control-plane-routes';
import { registerIntegrationDraftRoutes } from '../integrations/routes';
import { registerExternalMcpRoutes } from './external-mcp-routes';
import { registerAccountRoutes } from '../accounts/routes';
import { registerAccountScope } from '../accounts/request-scope';
import { SandboxVerifier } from '../integrations/sandbox-verify';
import { AutonomousRunBrake } from '../agent/run-brake';
import { BudgetPolicyStore } from '../ai/budget-policy-store';
import { DecisionQueueStore } from '../domain/decision-queues';
import { ToolSafeguardAuditLedger } from '../security/tool-safeguard-audit';
import { SecretProposalStore } from '../security/secret-proposals';
import { registerFounderRoutes } from './founder-routes';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { registerFablePatchRoutes } from './fable-patch-routes';
import { registerFlywheelRoutes } from './flywheel-routes';
import type { ApiDependencies } from './api-dependencies';
import { registerSensitiveReadAudit } from './sensitive-read-audit';
export type { ApiDependencies } from './api-dependencies';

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

export { SSE_KEEP_ALIVE_MS } from './live-routes';

export function createApiServer(deps: ApiDependencies): Hono {
  const app = new Hono();
  const signupCsp = embeddedSignupCspSources(); // #901: Meta's popup hosts, only while the feature is on
  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", ...signupCsp.script],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      mediaSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'", ...signupCsp.connect],
      workerSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      frameSrc: signupCsp.frame.length ? signupCsp.frame : ["'none'"],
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
  const flowsEnabled = deps.flowsEnabled ?? (() => isMetaFlowsEnabled(process.env));
  const flowDelivery = () =>
    deps.transportMode === 'meta-cloud' && flowsEnabled() && delivery?.flowAvailable ? delivery : undefined;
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
  const isVerifiedDashboardOwner = registerDashboardAuth(app, dashboardToken, hostPinning, deps.accountId, { clientTokens: deps.clientTokens });
  // #219: a request that names another account is refused before any route runs (after the owner gate).
  registerAccountScope(app, { registry: () => deps.accountRegistry, accountId: deps.accountId });
  if (deps.auditChain) registerSensitiveReadAudit(app, deps.auditChain);
  app.get('/api/account/current', (c) => {
    c.header('Cache-Control', 'no-store');
    const account = deps.accountId ? deps.accountRegistry?.get(deps.accountId) : undefined;
    return c.json({ account: account ? { id: account.id, alias: account.alias, label: account.label, transport: account.transport } : null });
  });
  if (deps.ownerAgenda && dashboardToken.trim()) {
    registerOwnerAgendaRoutes(app, deps.ownerAgenda, isVerifiedDashboardOwner, deps.ownerAgenda.publicBooking());
    registerPublicBookingRoutes(app, deps.ownerAgenda.publicBooking());
  }
  if (deps.ownerIdentityReview && dashboardToken.trim()) {
    registerOwnerIdentityReview(app, deps.ownerIdentityReview, isVerifiedDashboardOwner);
  }
  const settingsAudit = typeof deps.memoryStore?.getSettingsAuditStore === 'function'
    ? deps.memoryStore.getSettingsAuditStore()
    : undefined;
  registerAuditRoutes(app, { auditStore: settingsAudit });
  if (deps.ownerAttributionReport && dashboardToken.trim()) {
    registerOwnerAttributionReport(app, { ...deps.ownerAttributionReport, settingsAudit }, isVerifiedDashboardOwner);
  }
  if (deps.funnelCapture) registerFunnelCaptureRoutes(app, deps.funnelCapture);
  if (deps.leadAds) registerLeadAdsRoutes(app, deps.leadAds);
  if (deps.ownerPromptReport && dashboardToken.trim()) {
    registerOwnerPromptRoutes(app, deps.ownerPromptReport, isVerifiedDashboardOwner);
  }
  // #221 slice 2: owner import of integration specs as drafts (no network, nothing activated).
  if (dashboardToken.trim()) {
    registerIntegrationDraftRoutes(app, { drafts: () => deps.memoryStore.getIntegrationDraftStore(), verifier: deps.integrationVerifier ?? new SandboxVerifier(), lifecycle: () => deps.memoryStore.getIntegrationLifecycleStore() }, isVerifiedDashboardOwner);
    // #217: owner routes for the account registry (503 until WA_ACCOUNT_REGISTRY_DIR is set).
    registerAccountRoutes(app, { registry: () => deps.accountRegistry, currentAccountId: deps.accountId }, isVerifiedDashboardOwner);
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
    },
    settingsAudit,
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
  registerTeamCoordinatorRuntimeControlsRoutes(app, deps.teamCoordinatorProductionHost
    ? c => isVerifiedDashboardOwner.browserSessionEpoch(c) !== undefined
    : isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorRuntimeControls ? { ...sharedCoordinatorScope, ...deps.teamCoordinatorRuntimeControls } : undefined,
    getEffectiveRequestOrigin);
  registerExecutiveTeamLinkRoutes(app, deps.teamCoordinatorProductionHost
    ? c => isVerifiedDashboardOwner.browserSessionEpoch(c) !== undefined
    : isVerifiedDashboardOwner,
    sharedCoordinatorScope && deps.teamCoordinatorExecutiveLink && deps.ceoSettings
      ? { ...sharedCoordinatorScope, ...deps.teamCoordinatorExecutiveLink, store: deps.ceoSettings } : undefined,
    getEffectiveRequestOrigin);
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

  registerDiagnosticsRoutes(app, deps);
  // #920: the owner's read-only daily report, behind the dashboard session like every /api route.
  registerOwnerReportRoutes(app, deps);
  // Liveness, readiness and Meta phone health (#451, #413, #719; #270: own module).
  const { metaHealthPayload, transportHealthFacts, metaTierInput } = registerRuntimeHealthRoutes(app, deps, { isVerifiedDashboardOwner });
  registerMetaAnalyticsRoutes(app, deps, { isVerifiedDashboardOwner });
  registerWorkspaceEmbeddedSignup(app, getWorkspaceDataDir(), { isVerifiedDashboardOwner }); // #901
  registerMcpToolProfileRoutes(app, { isVerifiedDashboardOwner }); // #1056

  // #257: number health, status and connection (#270: own module).
  const { outboundAccount } = registerConnectionStatusRoutes(app, deps, {
    currentDelivery: () => delivery, getDelivery, interactiveDelivery, pollDelivery, flowDelivery, flowsEnabled, isVerifiedDashboardOwner,
    metaHealthPayload, metaTierInput, transportHealthFacts, verification,
  });

  registerDatabaseRoutes(app, deps, idempotency);

  registerChatListRoutes(app, deps);

  registerCallLogRoutes(app, deps);

  // #501: group metadata, invites, participants and join requests (#270: own module).
  registerGroupRoutes(app, deps);

  registerChatMemoryRoutes(app, deps);

  registerMessageRoutes(app, deps);

  registerMediaRetrievalRoutes(app, deps, { dashboardToken, isVerifiedDashboardOwner });

  registerRichSendRoutes(app, deps, {
    isVerifiedDashboardOwner, idempotency, ownerScope, getDelivery, currentDelivery: () => delivery,
    interactiveDelivery, pollDelivery, supersedeHeldDraftsAfterHumanSend,
  });

  registerMetaFlowRoutes(app, deps, {
    isVerifiedDashboardOwner, idempotency, ownerScope, flowDelivery, flowsEnabled,
    metaClient: deps.metaClient, supersedeHeldDraftsAfterHumanSend,
  });

  registerPollLiveRoutes(app, deps, { isVerifiedDashboardOwner, idempotency, ownerScope, supersedeHeldDraftsAfterHumanSend });

  registerShareableSourceRoutes(app, deps, {
    isVerifiedDashboardOwner, idempotency, ownerScope, getDelivery, currentDelivery: () => delivery, supersedeHeldDraftsAfterHumanSend,
  });

  registerOwnerSendRoutes(app, deps, { getDelivery, getWorkspaceDataDir, idempotency, ownerScope, supersedeHeldDraftsAfterHumanSend });

  registerInboundOpsRoutes(app, deps);

  registerOperationRoutes(app, deps, { getDelivery, supersedeHeldDraftsAfterHumanSend });

  registerChatAdminRoutes(app, deps, { idempotency, ownerScope, getDelivery });
  registerAssignmentRoutes(app, deps);

  registerConversationNotesRoutes(app, deps);
  registerContactAgreementsRoutes(app, deps);
  registerGroupAntiForwardRoutes(app, deps);

  registerExternalMcpRoutes(app, deps, { isVerifiedDashboardOwner });
  const installLayer = registerOwnerSettingsRegistry(app, {
    slaStore: typeof deps.memoryStore?.getConversationSlaStore === 'function' ? () => deps.memoryStore.getConversationSlaStore() : undefined,
    settingsAudit,
  });
  registerConversationSlaRoutes(app, { ...deps, installLayer });

  registerDraftRoutes(app, deps, { getDelivery });

  registerLearningRoutes(app, deps);

  registerPersonaRoutes(app, { ...deps, settingsAudit }, isVerifiedDashboardOwner);

  registerContactRoutes(app, deps, { idempotency, ownerScope });

  registerLiveRoutes(app, deps);

  // Sticker Studio conversion endpoint
  registerStickerStudioRoutes(app);

  registerFunnelRoutes(app, funnelEngine);

  // --- Workspace & Data Lifecycle Management ---
  registerWorkspaceRoutes(app, deps, { getWorkspaceDataDir });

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
    registerBroadcastRoutes(app, { store: broadcastStore, orchestrator: broadcastOrchestrator, settingsAudit });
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
      settingsAudit,
    });
  }

  // #493: operator surface for onWhatsApp verification (stats, verdicts, recheck).
  registerVerificationRoutes(app, { verification });
  // #925: operator notice center (cockpit bell) over the shared store.
  if (typeof deps.memoryStore?.getNoticeStore === 'function') {
    registerNoticeRoutes(app, { notices: deps.memoryStore.getNoticeStore() });
  }
  // #504: Chatwoot bridge operator surfaces + reply-back webhook.
  if (deps.chatwootBridge && typeof deps.memoryStore?.getChatwootStore === 'function') {
    registerChatwootRoutes(app, {
      bridge: deps.chatwootBridge,
      store: deps.memoryStore.getChatwootStore(),
      isOwner: isVerifiedDashboardOwner,
      settingsAudit,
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
    budgetWorkspaceId: deps.budgetWorkspaceId,
    usageLedger,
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

  registerApiMcpRoutes(app, deps, {
    currentDelivery: () => delivery, dashboardToken, funnelEngine, getWorkspaceDataDir, outboundAccount, trafficRadar, usageLedger,
  });

  registerProactiveRoutes(app, deps);

  return app;
}

