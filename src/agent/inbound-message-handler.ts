/**
 * The inbound message handler, moved out of createFableWhatsAppAgent in src/index.ts (#270) with no
 * behavior change: one parsed message from either transport is recorded, routed to history, team,
 * shadow or group handling, given its side effects, durably queued and pushed into the burst
 * accumulator. The composition root passes what it needs as deps.
 */
import type { ShadowMetaIngress } from './team-coordinator/shadow-ingress';
import type { ProactiveEngagementScheduler } from './proactive-scheduler';
import type { BroadcastOrchestrator } from './broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { BurstAccumulator } from '../domain/burst-accumulator';
import { InboundJobLedger, type MetaInboundProvenance, type MetaReplyContext } from '../domain/inbound-job-ledger';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { ChatMessage } from '../domain/types';
import type { SSEBroadcaster } from '../server/sse';
import {
  mapHistoryCoverageUpdated, mapInteractiveSelection, 
  type CatalogEmission, type CatalogSource,
} from '../domain/event-catalog';
import type { GroupAdminService } from './group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import { isWhatsAppServiceChat } from '../transport/service-chats';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import { effectiveGroupPolicy, type GroupChimeInGate } from './group-chime-in-gate';
import { evaluateAntiForward, resolveGroupAntiForwardConfig } from '../domain/group-anti-forward';
import { describeError, describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { isBookingSelectionId } from '../domain/booking-lane';
import type { CtwaAttribution } from '../crm/compliance-guard';

import type { LiveLocationUpdate } from '../domain/location-contact-message';
import type { TransportHealthStore } from '../transport/transport-health-store';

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

/** What the inbound handler needs from the composition root. Late-bound members are read per message. */
export interface InboundMessageHandlerDeps {
  readonly transportMode: string;
  readonly brandId: string | undefined;
  readonly sse: SSEBroadcaster;
  readonly memoryStore: MemoryStore;
  readonly emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  readonly recipientDirectory: ContactIdentityDirectory | undefined;
  readonly moderatorAgent: Pick<ModeratorAgent, 'isPersonaConfigured' | 'getPersona'>;
  readonly deferredServices: {
    readonly sendIntents?: SendIntentService;
    readonly broadcastOrchestrator?: BroadcastOrchestrator;
    readonly groupAdmin?: GroupAdminService;
    readonly outboundGate?: OutboundGate;
    readonly verification?: WhatsAppVerificationService;
  };
  readonly newContactChats: Set<string>;
  readonly burstAccumulator: Pick<BurstAccumulator, 'push'>;
  readonly shadowIngress: ShadowMetaIngress | undefined;
  readonly groupGate: GroupChimeInGate;
  readonly transportHealth: TransportHealthStore;
  readonly correctionSideEffects: (input: {
    kind: 'edit' | 'delete'; chatId: string; messageId: string;
    message: ChatMessage; historical: boolean; sender?: string;
  }) => void;
  readonly proactiveScheduler: ProactiveEngagementScheduler | undefined;
  /** #931: reads a client's reply to an owner's approval request or satisfaction question. */
  readonly approvalReplies?: { onInbound(input: { chatId: string; text: string; now: number }): boolean };
  readonly whatsappClient: WhatsAppSocketClient | undefined;
  readonly inboundOwner: string;
  readonly recordAttribution: (event: {
    chatId: string; timestampMs: number; attribution?: CtwaAttribution; text?: string;
  }) => void;
  readonly chatwootBridge: Pick<
    ChatwootBridge, 'stageInboundMedia' | 'stageInboundLocation' | 'stageInboundContactCards' | 'stageLiveLocationUpdate'
  >;
}

/**
 * #504: the Chatwoot mirror is staged after the message and its job are committed. A failed
 * staging write is logged and never skips the catalog emissions or the job that follow it.
 */
function stageMirror(kind: string, chatId: string, stage: () => void): void {
  try {
    stage();
  } catch (error) {
    logEvent('warn', 'chatwoot_inbound_stage_failed', { chat: hashChatId(chatId), kind, error: describeError(error) });
  }
}

export function createInboundMessageHandler(deps: InboundMessageHandlerDeps) {
  return async (
    msg: ChatMessage, delivery?: {
      historical: boolean; replayed?: boolean; provenance?: MetaInboundProvenance; replyContext?: MetaReplyContext;
      /** #580: set for history-sync / older-fetch deliveries; routes to the side-effect-free ingest. */
      historySource?: 'history' | 'fetch'; nameHint?: string;
    }
  ): Promise<void> => {
    if (deps.transportMode === 'baileys' && delivery?.historical !== true && delivery?.replayed !== true) {
      deps.transportHealth.recordInbound(Date.now());
    }
    if (!msg.text?.trim() && msg.type === 'text') return;
    if (msg.text === '[رسالة]') return;

    // A contact first seen under a WhatsApp LID, now known by number: fold the old LID chat
    // into this one so the dashboard shows a single conversation with its full history.
    const lidChatId = deps.whatsappClient?.lidFor?.(msg.chatId);
    if (lidChatId && deps.memoryStore.getChat(lidChatId)) {
      try {
        if (deps.memoryStore.mergeChat(lidChatId, msg.chatId)) {
          logEvent('info', 'lid_chat_merged', { chat: hashChatId(msg.chatId) });
          deps.sse.broadcast('chat_updated', { chatId: msg.chatId, mergedFrom: lidChatId });
        }
      } catch (err) {
        logEvent('warn', 'lid_chat_merge_failed', { error: describeErrorDetail(err) });
      }
    }

    if (delivery?.historical === false && delivery.provenance) {
      const prior = deps.memoryStore.getInboundJobLedger().getJob(InboundJobLedger.jobIdFor(msg.chatId, msg.id));
      if (prior?.provenance?.shadow || deps.shadowIngress?.accept(
        msg, delivery.provenance, delivery.replyContext ?? 'unknown', deps.inboundOwner, Date.now()
      )) return;
    }

    // #504 live location: updates fold into the sender's anchor pin.
    // Only a share start is a conversational message (persist, job,
    // catalog below); an update moves the pin, stages the bounded
    // mirror update, and never spawns a moderator turn per GPS tick.
    if (msg.type === 'live-location' && msg.liveLocation) {
      const folded = deps.memoryStore.applyLiveLocationUpdate(msg);
      if (folded.outcome !== 'start') {
        const live = liveUpdateOf(msg);
        if (live && !msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true) {
          stageMirror('live_location_update', msg.chatId, () => deps.chatwootBridge.stageLiveLocationUpdate({
            chatId: msg.chatId, waMessageId: msg.id, senderId: msg.sender,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
            live, updatedAt: msg.timestamp,
          }));
        }
        if (folded.message && delivery?.historical !== true) {
          deps.sse.broadcast('message_updated', folded.message);
          deps.sse.broadcast('chat_updated', { chatId: msg.chatId });
        }
        return;
      }
    }

    // WhatsApp's own service account (welcome and security notices) is stored so the owner
    // sees it, but it is not a customer: no reply job, broadcast tracking or follow-up.
    const fromWhatsAppService = isWhatsAppServiceChat(msg.chatId);

    if (!msg.isFromMe && !delivery?.historical && !fromWhatsAppService) {
      deps.deferredServices.broadcastOrchestrator?.onInboundMessage(msg.chatId, msg.text ?? '');
      // #493: a live inbound message proves the number is registered.
      deps.deferredServices.verification?.recordInbound(msg.chatId);
      if (msg.text) {
        try {
          deps.approvalReplies?.onInbound({ chatId: msg.chatId, text: msg.text, now: Number.isFinite(msg.timestamp) && msg.timestamp > 0 ? msg.timestamp : Date.now() });
        } catch (error) {
          // The message itself still goes through; a missed reading is logged, never hidden.
          logEvent('error', 'approval_reply_not_read', { error: error instanceof Error ? error.name : 'unknown' });
        }
      }
    }

    if (!msg.isFromMe && !fromWhatsAppService && deps.recipientDirectory && deps.brandId) {
      const identity = deps.recipientDirectory.observeAlias({ brandId: deps.brandId, jid: msg.chatId });
      deps.proactiveScheduler?.onCustomerMessage({
        brandId: deps.brandId, contactId: identity.contactId, text: msg.text, historical: delivery?.historical === true,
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
    if (eligible && deps.transportMode === 'baileys') {
      const ownPhone = deps.whatsappClient?.getState().connectedUser?.phone;
      if (ownPhone && msg.chatId.startsWith(ownPhone)) eligible = false;
    }
    const trackLifecycle = eligible && delivery?.replayed !== true && !msg.chatId.endsWith('@g.us');
    // #292: in a group, decide whether the assistant may speak before any job or model call.
    const storedChat = deps.memoryStore.getChat(msg.chatId);
    if (msg.chatId.endsWith('@g.us')) {
      const policy = effectiveGroupPolicy(storedChat);
      // Only `assist` reads recent activity. The first look in this process, as after a restart,
      // starts from the stored messages; under any other policy the gate keeps nothing.
      if (policy !== 'assist') deps.groupGate.forget(msg.chatId);
      else if (!deps.groupGate.knows(msg.chatId)) {
        for (const stored of deps.memoryStore.getMessages(msg.chatId, 20)) deps.groupGate.observe(stored);
      }
      if (eligible) {
        const decision = deps.groupGate.decide(msg, {
          policy,
          assistantName: deps.moderatorAgent.isPersonaConfigured() ? deps.moderatorAgent.getPersona().name : '',
          now: msg.timestamp,
        });
        logEvent('info', 'group_chime_in', { chat: hashChatId(msg.chatId), decision: decision.action, reason: decision.reason });
        if (decision.action === 'wait') eligible = false;
      }
      // WhatsApp echoes the assistant's own replies back as history; those start the cooldown too.
      if (policy === 'assist' && (!delivery?.historical || msg.isFromMe)) deps.groupGate.observe(msg);
    }

    // S01/WA-005: only a FIRST live delivery creates work. A replay of an
    // already-stored message (history re-sync, duplicate webhook) never
    // spawns a job; recovery of an interrupted job is the sweep's role.
    const alreadyKnown = !!deps.memoryStore.getMessage(msg.chatId, msg.id);
    const wasNewContact = eligible && !alreadyKnown && !storedChat && !deps.memoryStore.getDossier(msg.chatId);
    const persisted = deps.memoryStore.saveInboundMessageWithJob(msg, {
      createJob: eligible && !alreadyKnown, trackLifecycle, provenance: delivery?.provenance,
      // #580: history-sync and older-fetch deliveries persist side-effect-free.
      ...(delivery?.historySource ? { historical: delivery.historySource, nameHint: delivery.nameHint } : {})
    });
    if (!persisted.message) return;
    // #580: backfilled messages refresh the cockpit list and the coverage
    // catalog, but never fire live-message effects (new_message toasts,
    // message.received, held-draft expiry, jobs).
    if (delivery?.historySource) {
      if (persisted.isNew) deps.sse.broadcast('chat_updated', { chatId: msg.chatId });
      if (persisted.coverageChanged && persisted.coverage) {
        deps.emitCatalog(mapHistoryCoverageUpdated(persisted.coverage, delivery.historySource), 'baileys');
      }
      return;
    }
    if (wasNewContact && persisted.isNew) {
      deps.newContactChats.add(msg.chatId);
    }
    if (persisted.isNew) {
      deps.sse.broadcast('new_message', persisted.message);
      deps.sse.broadcast('chat_updated', { chatId: msg.chatId });
      // #492: live inbound traffic reaches catalog subscribers; history
      // syncs and replays never re-fire integrator events.
      if (!msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true) {
        // #257: live inbound replies feed the low-reply-rate auto-pause rule.
        deps.deferredServices.outboundGate?.recordInboundReply(msg.chatId, msg.timestamp);
        const catalogSource: CatalogSource = deps.transportMode === 'meta-cloud' ? 'meta-cloud' : 'baileys';
        // #504: stage captured media bytes for the Chatwoot mirror before
        // the catalog emission enqueues its instruction (bytes never ride
        // the catalog itself — only the descriptor does).
        // #504 inbound pins: stage the validated payload before the
        // emission, same order as media bytes — coordinates never ride
        // the catalog, only the hasLocation fact does.
        if (msg.location) {
          const location = msg.location;
          stageMirror('location', msg.chatId, () => deps.chatwootBridge.stageInboundLocation({
            chatId: msg.chatId, waMessageId: msg.id, location,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
          }));
        }
        // #504 inbound cards + live starts: same staging order — the
        // validated payloads enqueue before the emission, whose
        // metadata-only facts dedupe against them.
        if (msg.contact || msg.sharedContacts) {
          stageMirror('contact_cards', msg.chatId, () => deps.chatwootBridge.stageInboundContactCards({
            chatId: msg.chatId, waMessageId: msg.id,
            contacts: msg.sharedContacts ?? (msg.contact ? [msg.contact] : []),
            ...(msg.droppedContactCards ? { droppedCount: msg.droppedContactCards } : {}),
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
          }));
        }
        const liveStart = liveUpdateOf(msg);
        if (liveStart) {
          stageMirror('live_location_start', msg.chatId, () => deps.chatwootBridge.stageLiveLocationUpdate({
            chatId: msg.chatId, waMessageId: msg.id, senderId: msg.sender,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
            live: liveStart, updatedAt: msg.timestamp,
          }));
        }
        const mediaKind = msg.mediaKind ?? (msg.type && msg.type !== 'text' ? msg.type : undefined);
        if (mediaKind && msg.mediaBuffer && msg.mediaBuffer.byteLength > 0) {
          const bytes = msg.mediaBuffer;
          stageMirror('media', msg.chatId, () => deps.chatwootBridge.stageInboundMedia({
            chatId: msg.chatId, waMessageId: msg.id, kind: mediaKind,
            mimeType: msg.mediaMimeType ?? 'application/octet-stream',
            fileName: msg.mediaFileName ?? mediaKind,
            bytes,
          }));
        }
        deps.emitCatalog({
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
          deps.emitCatalog({ event: 'contact.created', data: { chatId: msg.chatId } }, catalogSource);
        }
        // #961: group anti-forward guard, flag-only. A forwarded-newsletter
        // post in an opted-in group records one deduped owner-review flag
        // (metadata only) and broadcasts it; the message, the sender, and
        // the reply flow are untouched. A flag-store failure never breaks
        // inbound handling.
        if (msg.chatId.endsWith('@g.us') && msg.forwardedNewsletter) {
          try {
            const config = resolveGroupAntiForwardConfig(
              deps.moderatorAgent.isPersonaConfigured() ? deps.moderatorAgent.getPersona() : {},
            );
            const verdict = evaluateAntiForward({
              config,
              chatId: msg.chatId,
              sender: msg.sender,
              isFromMe: msg.isFromMe,
              provenance: msg.forwardedNewsletter,
              text: msg.text ?? '',
            });
            if (verdict.action === 'flag' && verdict.mode &&
                (verdict.reason === 'forwarded_newsletter' || verdict.reason === 'sales_signals')) {
              const { flag, created } = deps.memoryStore.getGroupAntiForwardStore().createFlag({
                chatId: msg.chatId,
                messageId: msg.id,
                sender: msg.sender,
                mode: verdict.mode,
                reason: verdict.reason,
                signals: verdict.signals,
                provenance: msg.forwardedNewsletter,
                now: msg.timestamp,
              });
              if (created) {
                logEvent('info', 'group_anti_forward_flagged', {
                  chat: hashChatId(msg.chatId), mode: verdict.mode,
                  reason: verdict.reason, signals: verdict.signals.join(','),
                });
                deps.sse.broadcast('group_anti_forward_flag', { flag });
              }
            }
          } catch (error) {
            logEvent('warn', 'group_anti_forward_failed', {
              chat: hashChatId(msg.chatId), error: describeError(error),
            });
          }
        }
        // #501: live group traffic keeps the durable group snapshot fresh;
        // the service TTL-gates the fetch, so this is one store read while
        // the snapshot is current and a drift check once it ages out.
        if (msg.chatId.endsWith('@g.us')) {
          void deps.deferredServices.groupAdmin?.getMetadata(msg.chatId).catch((error: unknown) => {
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
          deps.emitCatalog(mapInteractiveSelection(msg.chatId, msg.id, msg.interactiveSelection), 'baileys');
        }
      }
      // #463 slice b: Baileys inbound carries no ctwa referral, so the funnel ref
      // token in the message text is the click evidence. Meta Cloud events record
      // attribution in handleMetaEvent before reaching here; history and replays
      // never bind (a re-synced first message must not spend a token late).
      if (!msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true &&
          deps.transportMode !== 'meta-cloud') {
        deps.recordAttribution({ chatId: msg.chatId, timestampMs: msg.timestamp, text: msg.text });
      }
      // #415: a genuinely new owner-sent message (e.g. from the phone) answers the
      // chat, so held stand-down drafts for it are stale. Ledger sends are already
      // stored, so their echoes never reach this branch.
      if (msg.isFromMe && delivery?.historical !== true && delivery?.replayed !== true) {
        const expired = deps.memoryStore.expireHeldDraftsForChat(msg.chatId, undefined, msg.timestamp);
        if (expired.length > 0) {
          logEvent('info', 'held_drafts_superseded', { chat: hashChatId(msg.chatId), count: expired.length, by: 'owner_message' });
          for (const draftId of expired) deps.sse.broadcast('draft_updated', { draftId, status: 'expired' });
        }
        // #508: the owner answered by hand, so a reply still waiting out its
        // sampled delay (or queued behind one) must never double-send.
        const cancelled = deps.deferredServices.sendIntents?.cancelPendingAutopilot(msg.chatId, 'owner_manual_send');
        if (cancelled && cancelled.length > 0) {
          logEvent('info', 'pending_replies_cancelled', { chat: hashChatId(msg.chatId), count: cancelled.length, by: 'owner_message' });
        }
      }
    }
    // #495: an edit/delete that arrived before this original applied on
    // save; emit its events now. The fresh job's turn refreshes the focal
    // text from the store, so no separate replan is needed here.
    if (persisted.correction) {
      deps.correctionSideEffects({
        kind: persisted.correction.kind, chatId: msg.chatId, messageId: msg.id,
        message: persisted.correction.message,
        historical: delivery?.historical === true || delivery?.replayed === true,
      });
    }
    // The reopen and webhook are committed; notify the live cockpit.
    if (persisted.reopened) {
      deps.sse.broadcast('chat_updated', { chatId: msg.chatId, conversationStatus: 'open', reopened: true });
    }

    if (!eligible || !persisted.created || !persisted.job) return;
    // Claim before pushing: if the process dies while the message sits in the
    // RAM burst buffer, the lease expires and the recovery sweep re-drives it.
    const claimed = deps.memoryStore.getInboundJobLedger().claim(persisted.job.id, deps.inboundOwner);
    if (claimed) deps.burstAccumulator.push(msg);
    // A rejected push (intake stopped) is safe: the durable job's lease
    // expires and recovery re-drives the work on this or the next process.
  };
}
