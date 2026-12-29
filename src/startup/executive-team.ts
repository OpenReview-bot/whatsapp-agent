import type { CapabilityEngine } from '../agent/capabilities-api';
import { AgentTurnCoordinator } from '../agent/turn-coordinator';
import type { InboundPlanner } from '../agent/inbound-planner';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler, retireDelegatedLeadDossiers } from '../agent/team-coordinator/executive/ceo-command-handler';
import { ConflictMediator } from '../agent/team-coordinator/executive/conflict-mediator';
import { FollowUpAutopilot } from '../agent/team-coordinator/executive/followup-autopilot';
import { ConversationSlaSweeper } from '../agent/conversation-sla-sweeper';
import { TeamConsensusEngine } from '../agent/team-coordinator/executive/team-consensus-engine';
import { RadarAlertEngine } from '../sales/radar-alerts';
import { createExecutiveSenders } from '../agent/team-coordinator/executive/executive-sender';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { SSEBroadcaster } from '../server/sse';
import type { CatalogEmission, CatalogSource } from '../domain/event-catalog';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { StatusService } from '../agent/status-service';
import { describeError, logEvent } from '../observability/safe-log';
import { dataFilePath } from '../persistence/sqlite/data-files';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { LlmProvider } from '../ai/providers/llm-provider';
import { resolveAutopilotReplyCap } from './agent-options';

/** Values wireExecutiveTeam reads from createFableWhatsAppAgent. */
export interface WireExecutiveTeamDeps {
  deferredServices: { sendIntents?: SendIntentService; broadcastOrchestrator?: BroadcastOrchestrator; callHandler?: CallHandler; groupAdmin?: GroupAdminService; outboundGate?: OutboundGate; verification?: WhatsAppVerificationService; statusService?: StatusService; labelSync?: LabelSyncService; chatwootBridge?: ChatwootBridge; };
  memoryStore: MemoryStore;
  moderatorAgent: ModeratorAgent;
  executiveTeamRoute: ((chatId: string, text: string, logicalId: string, actionKind: "text" | "voice") => Promise<boolean>) | undefined;
  ceoSettings: CeoExecutiveSettingsStore;
  meteredProvider: (agentId: "moderator" | "capabilities" | "reflection" | "flywheel_judge" | "team" | "broadcast") => LlmProvider;
  sse: SSEBroadcaster;
  capabilities: CapabilityEngine;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  dataDir: string;
  teamGovernedChat: (chatId: string) => boolean;
  options: FableWhatsAppAgentOptions;
  inboundPlanner: InboundPlanner | undefined;
  brandId: string | undefined;
}

/** Builds the executive senders, conflict mediator, radar alerts, consensus engine, follow-up autopilot, CEO command handler and the team coordinator. */
export function wireExecutiveTeam(deps: WireExecutiveTeamDeps) {
  const {
    deferredServices, memoryStore, moderatorAgent, ceoSettings, meteredProvider, sse, capabilities,
    emitCatalog, dataDir, teamGovernedChat, options, inboundPlanner, brandId
  } = deps;
  const executiveSenders = createExecutiveSenders({
    getService: () => deferredServices.sendIntents,
    getLedger: () => memoryStore.getSendLedger(),
    policyRevision: () => moderatorAgent.getPolicy().version,
    teamRoute: () => deps.executiveTeamRoute,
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
  const slaSweeper = new ConversationSlaSweeper({
    slaStore: memoryStore.getConversationSlaStore(),
    setChatMode: (chatId, mode) => memoryStore.setChatMode(chatId, mode),
    notify: sendExecutiveText,
    getOwnerChatId: () => {
      const { ceoPhone } = ceoSettings.getSettings();
      return ceoPhone ? `${ceoPhone}@s.whatsapp.net` : null;
    },
    resolveRosterChatId: (assigneeId) => ceoSettings.getRosterMemberById(assigneeId)?.chatId ?? null,
    publishSse: (event, data) => sse.broadcast(event, data),
    defaultTimeZone: () => ceoSettings.getSettings().timeZone,
  });
  const followUpAutopilot = new FollowUpAutopilot({
    store: ceoSettings,
    memoryStore,
    teamGovernedChat,
    consensusDeadlines: { sweep: (nowMs) => consensusEngine.sweepDeadlines(nowMs) },
    slaDeadlines: { sweep: (nowMs) => slaSweeper.sweep(nowMs) },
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
  return { coordinator, sendExecutiveText, followUpAutopilot, slaSweeper };
}
