import type { AgentTurnCoordinator } from '../agent/turn-coordinator';
import { ShadowMetaIngress } from '../agent/team-coordinator/shadow-ingress';
import type { ProactiveEngagementScheduler } from '../agent/proactive-scheduler';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { DossierReextractionService } from '../domain/dossier-reextract';
import { applyReplyCorrection } from '../domain/reply-correction';
import { withDraftHold } from '../domain/draft-hold-explanation';
import { createBurstReplyHandler } from '../agent/burst-reply-handler';
import { createInboundMessageHandler } from '../agent/inbound-message-handler';
import { BurstAccumulator, mediaBurstHoldMs } from '../domain/burst-accumulator';
import { InboundJobLedger } from '../domain/inbound-job-ledger';
import { PresenceTracker } from '../domain/presence-tracker';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { WebhookReplayService } from '../domain/webhook-archive';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import type { HumanRateLimiter } from '../domain/rate-limiter';
import type { ChatMessage } from '../domain/types';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import type { SSEBroadcaster } from '../server/sse';
import { mapMessageDeleted, mapMessageEdited, mapReplyCorrectionFlagged, type CatalogEmission, type CatalogSource } from '../domain/event-catalog';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { StatusService } from '../agent/status-service';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { ReflectionWorker } from '../agent/reflection-worker';
import { RetentionScheduler } from '../persistence/retention-sweep';
import { GroupChimeInGate } from '../agent/group-chime-in-gate';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { CtwaAttribution } from '../crm/compliance-guard';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';

/** Values wireInboundPipeline reads from createFableWhatsAppAgent. */
export interface WireInboundPipelineDeps {
  moderatorAgent: ModeratorAgent;
  transportMode: 'baileys' | 'meta-cloud';
  sse: SSEBroadcaster;
  memoryStore: MemoryStore;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  rateLimiter: HumanRateLimiter;
  learningBrandId: string;
  deferredServices: { sendIntents?: SendIntentService; broadcastOrchestrator?: BroadcastOrchestrator; callHandler?: CallHandler; groupAdmin?: GroupAdminService; outboundGate?: OutboundGate; verification?: WhatsAppVerificationService; statusService?: StatusService; labelSync?: LabelSyncService; chatwootBridge?: ChatwootBridge; };
  coordinator: AgentTurnCoordinator;
  reflectionWorker: ReflectionWorker | undefined;
  flywheelStore: FlywheelStore | undefined;
  whatsappClient: WhatsAppSocketClient | undefined;
  metaClient: MetaCloudApi | undefined;
  voiceTransportReady: boolean;
  options: FableWhatsAppAgentOptions;
  ceoSettings?: CeoExecutiveSettingsStore;
  recipientDirectory: ContactIdentityDirectory | undefined;
  dataDir: string;
  dossierReextraction: DossierReextractionService;
  brandId: string | undefined;
  proactiveScheduler: ProactiveEngagementScheduler | undefined;
  approvalReplies?: { onInbound(input: { chatId: string; text: string; now: number }): boolean };
  recordAttribution: (event: { chatId: string; timestampMs: number; attribution?: CtwaAttribution; text?: string; }) => void;
  chatwootBridge: ChatwootBridge;
  diagnostics: DiagnosticsCore;
}

/** Builds the inbound pipeline: burst accumulator, correction side effects, the inbound handler with job recovery, retention and held-draft expiry. */
export function wireInboundPipeline(deps: WireInboundPipelineDeps) {
  const {
    moderatorAgent, transportMode, sse, memoryStore, emitCatalog, rateLimiter, learningBrandId,
    deferredServices, coordinator, reflectionWorker, flywheelStore, options, recipientDirectory, dataDir,
    dossierReextraction, brandId, diagnostics
  } = deps;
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
    mediaHoldMs: mediaBurstHoldMs(process.env),
    onBurst: createBurstReplyHandler({
      transportMode,
      sse,
      memoryStore,
      emitCatalog,
      rateLimiter,
      learningBrandId,
      moderatorAgent,
      deferredServices,
      coordinator,
      newContactChats,
      webhookReplayRef,
      // Assigned later in composition; the handler reads them when a burst arrives.
      get reflectionWorker() { return reflectionWorker; },
      get flywheelStore() { return flywheelStore; },
      get whatsappClient() { return deps.whatsappClient; },
      get metaClient() { return deps.metaClient; },
      get voiceTransportReady() { return deps.voiceTransportReady; },
      onHandoffDraftCreated: (chatId) => {
        try {
          const assignStore = memoryStore.getAssignmentStore();
          if (assignStore.getStrategy() === 'manual') return;
          const roster = deps.ceoSettings?.listRoster(false) ?? [];
          const states = assignStore.getMemberStates();
          const zone = deps.ceoSettings?.getSettings().timeZone;
          const outcome = assignStore.autoAssignConversation(chatId, {
            candidates: roster.map((m) => ({
              id: m.id,
              workStartHour: m.workStartHour,
              workEndHour: m.workEndHour,
              active: m.active,
              optedOut: states.get(m.id)?.optedOut ?? false,
            })),
            timeZone: typeof zone === 'string' && zone.trim() ? zone.trim() : null,
          });
          if (outcome.ok && outcome.assigned) {
            sse.broadcast('chat_updated', { chatId, assignee: outcome.assignee });
          }
        } catch (err) {
          logEvent('warn', 'handoff_auto_assign_failed', { chat: hashChatId(chatId), error: describeError(err) });
        }
      },
    }),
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
          sse.broadcast('new_draft', withDraftHold(draft));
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

  const handleInboundMessage = createInboundMessageHandler({
    transportMode,
    brandId,
    sse,
    memoryStore,
    emitCatalog,
    recipientDirectory,
    moderatorAgent,
    deferredServices,
    newContactChats,
    burstAccumulator,
    shadowIngress,
    groupGate,
    transportHealth,
    correctionSideEffects,
    // Assigned or declared later in composition; the handler reads them per message.
    get proactiveScheduler() { return deps.proactiveScheduler; },
    approvalReplies: deps.approvalReplies,
    get whatsappClient() { return deps.whatsappClient; },
    get inboundOwner() { return inboundOwner; },
    get recordAttribution() { return deps.recordAttribution; },
    get chatwootBridge() { return deps.chatwootBridge; },
  });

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
  return { transportHealth, correctionSideEffects, presenceTracker, handleInboundMessage, burstAccumulator, inboundOwner, webhookReplayRef, customerTyping, retentionScheduler, inboundRecoveryTimer, heldDraftExpiryTimer, shadowIngress };
}
