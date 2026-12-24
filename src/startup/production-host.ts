import { ProductionParticipantAuthorization } from '../agent/team-coordinator/production-participant-authorization';
import { ProductionTeamCoordinatorHost } from '../agent/team-coordinator/production-host';
import { createProductionTeamDeliveryVerifier } from '../agent/team-coordinator/live-delivery';
import { createTeamRuntimeFactsPort } from '../agent/team-coordinator/runtime-facts';
import type { TeamDeliveryVerifier } from '../agent/team-coordinator/delivery';
import { createProductionDraftMount, resolveDraftZone } from '../agent/team-coordinator/production-draft';
import { DraftAssigneeAssignments } from '../agent/team-coordinator/draft-assignee-assignments';
import type { ProductionHostState } from '../server/team-coordinator-host-routes';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import { createExecutiveTeamRoute, ExecutiveTeamBridge } from '../agent/team-coordinator/executive/team-bridge';
import type { TeamCoordinatorApprovalRoutes } from '../server/team-coordinator-approval-routes';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import { InboundJobLedger } from '../domain/inbound-job-ledger';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { StatusService } from '../agent/status-service';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import { join } from 'node:path';
import { describeError, logEvent } from '../observability/safe-log';
import { dataFilePath, DATA_FILES } from '../persistence/sqlite/data-files';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { MetaCloudApiConfig } from '../transport/meta-cloud-types';
import type { DraftProvider } from '../ai/providers/draft';

/** Values wireProductionHost reads from createFableWhatsAppAgent. */
export interface WireProductionHostDeps {
  options: FableWhatsAppAgentOptions;
  dataDir: string;
  whatsappClient: WhatsAppSocketClient | undefined;
  transportMode: 'baileys' | 'meta-cloud';
  participantAuthorization: ProductionParticipantAuthorization | undefined;
  metaClient: MetaCloudApi | undefined;
  brandId: string | undefined;
  metaReceivingAccount: string | undefined;
  recipientDirectory: ContactIdentityDirectory | undefined;
  memoryStore: MemoryStore;
  metaConfig: MetaCloudApiConfig;
  teamDeliveryVerifier: TeamDeliveryVerifier | undefined;
  deferredServices: { sendIntents?: SendIntentService | undefined; broadcastOrchestrator?: BroadcastOrchestrator | undefined; callHandler?: CallHandler | undefined; groupAdmin?: GroupAdminService | undefined; outboundGate?: OutboundGate | undefined; verification?: WhatsAppVerificationService | undefined; statusService?: StatusService | undefined; labelSync?: LabelSyncService | undefined; chatwootBridge?: ChatwootBridge | undefined; };
  executiveTeamRoute: ((chatId: string, text: string, logicalId: string, actionKind: "text" | "voice") => Promise<boolean>) | undefined;
  ceoSettings: CeoExecutiveSettingsStore;
  draftSlot: DraftProvider;
}

/** Provisions the dashboard owner's production team-coordinator host and its read scope. */
export function wireProductionHost(deps: WireProductionHostDeps) {
  const {
    options, dataDir, transportMode, metaClient, brandId, recipientDirectory, memoryStore, metaConfig,
    deferredServices, ceoSettings, draftSlot
  } = deps;
  // Explicit dashboard-owner provisioning; no participant or execution authority is implied.
  const dashboardToken = options.dashboardToken ?? process.env.AGENT_DASHBOARD_TOKEN ?? '';
  let productionHost: ProductionHostState | undefined;
  if (!options.teamCoordinatorHost && !options.teamCoordinatorShadow && dataDir !== ':memory:') {
    if (dashboardToken.trim().length < 24) productionHost = { state: 'authentication_required' };
    else {
      try {
        const configuredHost = new ProductionTeamCoordinatorHost(dataFilePath('main', dataDir));
        productionHost = { state: 'configured', host: configuredHost };
        if(configuredHost.dashboardOwner&&deps.whatsappClient&&transportMode==='baileys'){
          try{
            deps.participantAuthorization=new ProductionParticipantAuthorization(configuredHost,join(dataDir,DATA_FILES.contactIdentity.file),()=>deps.whatsappClient?.getVerifiedReceivingAccount());
            productionHost.authorization=deps.participantAuthorization;
          }catch(error){logEvent('warn','team_participant_authorization_unavailable',{error:describeError(error)});}
        }
        // #260 slice 3: the same participant authority on Meta Cloud (enrollment, consent, grants),
        // with consent messages from the signed webhook and bindings in the send service's brand.
        if(configuredHost.dashboardOwner&&metaClient&&transportMode==='meta-cloud'&&brandId){
          try{
            deps.participantAuthorization=new ProductionParticipantAuthorization(configuredHost,join(dataDir,DATA_FILES.contactIdentity.file),()=>deps.metaReceivingAccount,{brandId});
            productionHost.authorization=deps.participantAuthorization;
            // A supplied fetch (a test seam) makes the lookup safe without connecting anything else.
            if(options.autoConnect!==false||options.metaCloud?.fetch){
              void metaClient.fetchPhoneHealth().then((health)=>{
                const digits=health.displayPhoneNumber?.replace(/\D/g,'');
                if(digits&&/^\d{8,15}$/.test(digits))deps.metaReceivingAccount=`${digits}@s.whatsapp.net`;
                return deps.metaReceivingAccount;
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
  const metaTeamAuthority = transportMode === 'meta-cloud' ? deps.participantAuthorization?.policy()?.authority : undefined;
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
      deps.teamDeliveryVerifier = createProductionTeamDeliveryVerifier({ authority, directory: recipientDirectory, facts, database: host.database });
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
      deps.executiveTeamRoute = createExecutiveTeamRoute({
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
      roster: deps.participantAuthorization,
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
  const productionDraftAssignments = host?.dashboardOwner && deps.participantAuthorization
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
    ...(productionDraftAssignments && deps.participantAuthorization ? {
      teamCoordinatorDraftAssignments: {
        roster: deps.participantAuthorization,
        assignments: productionDraftAssignments,
      },
    } : {}),
  };
  return { dashboardToken, host, productionHost, productionReadScope };
}
