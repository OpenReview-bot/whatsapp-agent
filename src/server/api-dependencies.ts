import type { ClientTokenStore } from '../security/client-token-store';
import type { OwnerAttributionReport } from '../attribution/owner-report';
import type { FunnelCaptureDeps } from './funnel-capture-routes';
import type { LeadAdsRouteDeps } from './lead-ads-routes';
import type { AttributionStore } from '../attribution/store';
import type { OwnerPromptReport } from '../prompts/routes';
import type { OwnerAgenda } from '../agenda/owner-agenda';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { MediaRetrievalService } from '../agent/media-retrieval';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { VoiceDesignPlan } from '../ai/voice-design-planner';
import type { TtsProvider } from '../ai/providers/speech';
import type { VoiceSampleStore } from '../ai/voice-sample-store';
import type { VoiceDonorVerifierSlot } from '../ai/voice-donor-roster';
import type { MemoryStore } from '../domain/memory-store';
import type { DossierReextractionService } from '../domain/dossier-reextract';
import type { HistoryBackfillService } from '../domain/history-backfill';
import type { PollResults } from '../domain/poll-message';
import type { SendIntentService } from '../domain/send-intent-service';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { LiveShareService } from '../domain/live-share-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { ProactiveCoordinator } from '../agent/proactive-coordinator';
import type { ProactiveIntelligenceStore } from '../agent/proactive-intelligence-store';
import type { MetaHealthTransition, MetaPhoneHealth } from '../transport/meta-error';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { MetaBilledAnalyticsQuery, MetaBilledAnalyticsReport } from '../transport/meta-analytics';
import type { SSEBroadcaster } from './sse';
import type { FableFunnelEngine } from '../funnel';
import type { TeamCoordinatorApprovalRoutes } from './team-coordinator-approval-routes';
import type { ProductionHostState } from './team-coordinator-host-routes';
import type { TeamCoordinatorGrantRoutes } from './team-coordinator-grant-routes';
import type { ProjectEnrollmentConfig } from './team-coordinator-enrollment-requests';
import type { TeamRuntimeControlsRoutes } from './team-coordinator-runtime-controls-routes';
import type { ExecutiveTeamLinkRoutes } from './team-coordinator-executive-team-link-routes';
import type { ProjectLibraryConfig } from './team-coordinator-library-routes';
import type { TeamCoordinatorDraftProposeRoutes } from './team-coordinator-draft-propose-routes';
import type {
  TeamCoordinatorDraftAssignmentRoutes,
} from './team-coordinator-draft-assignment-routes';
import type { TeamCoordinatorMutationConfig } from './team-coordinator-mutation-routes';
import type { CapabilityEngine } from '../agent/capabilities-api';
import type { RuntimeReadMcpHandler } from './runtime-attach';
import type { TeamCoordinatorProjectRoutes } from './team-coordinator-project-routes';
import type { TeamCoordinatorDigestRoutes } from './team-coordinator-routes';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import type { StatusService } from '../agent/status-service';
import type { OwnerIdentityReview } from './owner-identity-review';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { DualMemoryManager } from '../domain/learning-memory';
import type { ReflectionWorker } from '../agent/reflection-worker';
import type { ReflectionEngine } from '../ai/reflection-engine';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import type { ConversationSlaSweeper } from '../agent/conversation-sla-sweeper';
import type { WebhookReplayService } from '../domain/webhook-archive';
import type { RsiLedger } from '../domain/rsi-ledger';
import type { RsiCycleOrchestrator } from '../ai/rsi-loop';
import type { JepaWorldModel } from '../ai/jepa-world-model';
import type { McpClientManager } from '../mcp/client-manager';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type { AiTrafficRadar } from './ai-traffic-radar';
import type { AccountRegistry } from '../accounts/account-registry';
import type { SandboxVerifier } from '../integrations/sandbox-verify';
import type { AutonomousRunBrake } from '../agent/run-brake';
import type { BudgetPolicyStore } from '../ai/budget-policy-store';
import type { DecisionQueueStore } from '../domain/decision-queues';
import type { ToolSafeguardAuditLedger } from '../security/tool-safeguard-audit';
import type { SecretProposalStore } from '../security/secret-proposals';
import type { SalesPipelineStore } from '../sales/pipeline-store';
import type { RetentionScheduler } from '../persistence/retention-sweep';
import type { FlywheelRouteDeps } from './flywheel-routes';
import type { FablePatchConfig, FablePatchDocument } from '../domain/fable-patch';
import type { AuditChain } from '../security/audit-chain';

/** Everything createApiServer is built from: stores, transports, services and owner settings. */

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
  /** ADR-0003: roster check for donor voices linked to a team member; filled once the production roster is wired. */
  voiceDonorVerifier?: VoiceDonorVerifierSlot;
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
  /** #260 slice 3: owner writes to the team follow-up runtime controls and recipient opt-ins. */
  teamCoordinatorRuntimeControls?: Pick<TeamRuntimeControlsRoutes,'canManageProject'|'now'>;
  /** #260 slice 3: owner links from executive follow-ups to Team Coordinator tasks. */
  teamCoordinatorExecutiveLink?: Pick<ExecutiveTeamLinkRoutes,'canManageProject'|'now'>;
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
  /** #899: SLA escalation ladder sweeper; routes return 503 for manual sweep when unwired. */
  slaSweeper?: ConversationSlaSweeper;
  diagnostics?: DiagnosticsCore;
  transportMode?: 'baileys' | 'meta-cloud';
  /** #1054: demo mode flag for the status payload and cockpit badge. */
  demoMode?: boolean;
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
  /** #719: the Meta phone number id whose sends the outbound ledger records under `meta:<id>`. */
  metaPhoneNumberId?: string;
  /** #900: Meta Cloud client subset for owner-triggered flow sync. */
  metaClient?: Pick<MetaCloudApi, 'listFlows'>;
  /** #900: default-off kill switch override for WhatsApp Flows (defaults to META_FLOWS_ENABLED === '1'). */
  flowsEnabled?: () => boolean;
  /** #904: read-only Meta billed analytics (meta-cloud mode only). */
  metaBilledAnalytics?: (query: MetaBilledAnalyticsQuery) => Promise<MetaBilledAnalyticsReport>;
  /** #222: sandbox verifier for integration drafts; tests inject one with a fake transport. */
  integrationVerifier?: SandboxVerifier;
  /** #217: the shared account registry, when configured; owner routes answer 503 without it. */
  accountRegistry?: AccountRegistry;
  /** #217: the registered account this process runs as, when bound. */
  accountId?: string;
  /** #1112: scoped dashboard client tokens; without it only the owner token is accepted. */
  clientTokens?: () => ClientTokenStore;
  /** #930: where sensitive reads leave their audit rows; absent in runtimes without the chain. */
  auditChain?: Pick<AuditChain, 'recordRead'>;
  dataDir?: string;
  mcpClientManager?: McpClientManager;
  broadcastOrchestrator?: BroadcastOrchestrator;
  statusService?: StatusService;
  ceoSettings?: CeoExecutiveSettingsStore;
  usageLedger?: AiUsageLedger;
  runBrake?: AutonomousRunBrake;
  budgetPolicies?: BudgetPolicyStore;
  /** #215: workspace that budgets apply to; the same id moderator admission uses. */
  budgetWorkspaceId?: string;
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
