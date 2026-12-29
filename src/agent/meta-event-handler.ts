/**
 * The Meta Cloud webhook event handler, moved out of createFableWhatsAppAgent in src/index.ts (#270)
 * with no behavior change: one webhook event (message, status, template, account or team traffic)
 * is checked, recorded and routed, and inbound messages go on to the inbound handler. The
 * composition root passes what it needs as deps.
 */
import type { ProductionParticipantAuthorization } from './team-coordinator/production-participant-authorization';
import type { BroadcastOrchestrator } from './broadcast-orchestrator';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { createInboundMessageHandler } from './inbound-message-handler';
import type { BurstAccumulator } from '../domain/burst-accumulator';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { renderContactSummary, renderLocationSummary } from '../domain/location-contact-message';
import type { ChatMessage } from '../domain/types';
import type { SSEBroadcaster } from '../server/sse';
import {
  mapInteractiveSelection, 
  mapMetaStatusEvent, mapMetaTemplateEvent, mapMessageReaction, 
  type CatalogEmission, type CatalogSource,
} from '../domain/event-catalog';
import { isWhatsAppServiceChat } from '../transport/service-chats';
import type { MetaCloudApi, MetaCloudApiConfig, MetaCloudDeliverySource, MetaCloudWebhookEvent } from '../transport/meta-cloud-api';
import { metaInboundMediaMessage } from '../transport/meta-inbound-media';
import { sharedMediaLimiter } from './media-bounds';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import { toNativeChoiceReceipt, type InteractiveSelection } from '../domain/interactive-message';
import { isBookingSelectionId } from '../domain/booking-lane';
import { isMetaFlowsEnabled } from '../domain/meta-flow';
import { ingestMetaFlowSubmission } from '../domain/meta-flow-ingest';
import type { SalesPipelineStore } from '../sales/pipeline-store';
import type { CtwaAttribution } from '../crm/compliance-guard';

import type { TransportHealthStore } from '../transport/transport-health-store';

/** What the Meta event handler needs from the composition root. Late-bound members are read per event. */
export interface MetaEventHandlerDeps {
  readonly brandId: string | undefined;
  readonly metaConfig: MetaCloudApiConfig;
  readonly sse: SSEBroadcaster;
  readonly memoryStore: MemoryStore;
  readonly emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  readonly recipientDirectory: ContactIdentityDirectory | undefined;
  readonly audioTranscriber: AudioTranscriber;
  readonly deferredServices: { readonly verification?: WhatsAppVerificationService };
  readonly TEAM_PROVIDER_COMMAND: RegExp;
  readonly burstAccumulator: BurstAccumulator;
  readonly transportHealth: TransportHealthStore;
  readonly handleInboundMessage: ReturnType<typeof createInboundMessageHandler>;
  readonly inboundOwner: string;
  readonly recordAttribution: (event: {
    chatId: string; timestampMs: number; attribution?: CtwaAttribution; text?: string;
  }) => void;
  readonly participantAuthorization: ProductionParticipantAuthorization | undefined;
  readonly metaReceivingAccount: string | undefined;
  readonly metaClient: MetaCloudApi | undefined;
  readonly sendIntents: SendIntentService;
  readonly broadcastOrchestrator: BroadcastOrchestrator;
  readonly salesPipeline?: SalesPipelineStore;
  readonly flowsEnabled?: () => boolean;
}

export function createMetaEventHandler(deps: MetaEventHandlerDeps) {
  return async (event: MetaCloudWebhookEvent, source: MetaCloudDeliverySource): Promise<void> => {
    // A replay proves only that stored work was drained, not that the provider is reachable now.
    if (source === 'live') {
      const receivedAt = Date.now();
      deps.transportHealth.recordInbound(receivedAt);
      if (event.kind === 'receipt') deps.transportHealth.recordReceipt(receivedAt);
    }
    if (event.kind === 'flow_reply') {
      if (!deps.brandId || isWhatsAppServiceChat(event.chatId)) return;
      if (deps.recipientDirectory) {
        const alias = deps.recipientDirectory.resolve({ brandId: deps.brandId, jid: event.chatId });
        if (alias?.kind !== 'direct') return;
      }
      const promptIntent = event.quotedMessageId
        ? deps.memoryStore.getSendLedger().findByNativeMessageId(event.chatId, event.quotedMessageId)
        : undefined;
      const flowId = promptIntent?.flow?.flowId;
      const outcome = ingestMetaFlowSubmission({
        enabled: deps.flowsEnabled?.() ?? isMetaFlowsEnabled(process.env),
        flowStore: deps.memoryStore.getMetaFlowStore(),
        memoryStore: deps.memoryStore,
        salesPipeline: deps.salesPipeline,
        brandId: deps.brandId,
        chatId: event.chatId,
        nativeMessageId: event.nativeMessageId,
        flowId,
        receivedAt: Date.now(),
        submission: event.submission,
      });
      deps.sse.broadcast('meta_flow_submitted', {
        chatId: event.chatId,
        messageId: event.nativeMessageId,
        flowId: outcome.flowId,
        targetRecord: outcome.targetRecord,
        status: outcome.status,
        fieldCount: outcome.fieldCount,
        droppedFields: outcome.droppedFields,
      });
      return;
    }
    if (event.kind === 'interactive_reply') {
      if (!deps.recipientDirectory || !deps.brandId || isWhatsAppServiceChat(event.chatId)) return;
      const alias = deps.recipientDirectory.resolve({ brandId: deps.brandId, jid: event.chatId });
      if (alias?.kind !== 'direct' || deps.memoryStore.getMessage(event.chatId, event.nativeMessageId)) return;
      const recipient = deps.recipientDirectory.bindRecipient({ brandId: deps.brandId, jid: event.chatId });
      let message: ChatMessage | undefined;
      let bookingJob: { id: string } | undefined;
      // #461: a booking tap must reach the moderator to hold/confirm through
      // the agenda, so it persists with an inbound job carrying the
      // selection; every other tap keeps the advisory native-choice record.
      const persistBookingTap = (selection: InteractiveSelection): void => {
        const persisted = deps.memoryStore.saveInboundMessageWithJob({
          id: event.nativeMessageId, chatId: event.chatId, sender: event.chatId, text: selection.selectedTitle,
          timestamp: event.timestampMs, isFromMe: false, type: 'text', replyToId: event.quotedMessageId,
          interactiveSelection: selection,
        }, { createJob: true });
        if (!persisted.isNew || !persisted.message) throw new Error('Interactive selection could not be persisted');
        message = persisted.message;
        bookingJob = persisted.job;
      };
      deps.memoryStore.getSendLedger().consumeInteractiveReply({
        recipient, transportAccountId: deps.metaConfig.phoneNumberId, nativePromptId: event.quotedMessageId,
        providerTimestamp: event.timestampMs, receivedAt: Date.now(), tap: event.tap
      }, (selection) => {
        if (isBookingSelectionId(selection.selectedId)) {
          persistBookingTap(selection);
          return;
        }
        const nativeChoice = toNativeChoiceReceipt(selection);
        if (!nativeChoice) throw new Error('Invalid native choice receipt');
        const persisted = deps.memoryStore.saveInboundMessageWithJob({
          id: event.nativeMessageId, chatId: event.chatId, sender: event.chatId, text: selection.selectedTitle,
          timestamp: event.timestampMs, isFromMe: false, type: 'text', replyToId: event.quotedMessageId, nativeChoice
        }, { createJob: false });
        if (!persisted.isNew || !persisted.message) throw new Error('Interactive selection could not be persisted');
        message = persisted.message;
      }, (selection) => {
        // #492: tap outcomes reach catalog subscribers; rejected taps
        // carry the resolver status and never drive deterministic actions.
        deps.emitCatalog(mapInteractiveSelection(event.chatId, event.nativeMessageId, selection), 'meta-cloud');
        if (selection.status === 'matched') {
          deps.emitCatalog({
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
      if (message) deps.sse.broadcast('new_message', message);
      if (bookingJob && message) {
        const claimed = deps.memoryStore.getInboundJobLedger().claim(bookingJob.id, deps.inboundOwner);
        if (claimed) deps.burstAccumulator.push(message);
      }
      return;
    }
    if (event.kind === 'inbound_reaction') {
      // #504 final: Meta reactions join the same reaction surface as
      // Baileys — stored, broadcast, and catalogued for mirrors. #504
      // remainder: an empty emoji is a removal and catalogues as an
      // explicit retraction, never as silence.
      deps.memoryStore.addReaction(event.chatId, event.targetMessageId, event.emoji);
      deps.sse.broadcast('message_reaction', { chatId: event.chatId, messageId: event.targetMessageId, emoji: event.emoji });
      deps.sse.broadcast('chat_updated', { chatId: event.chatId });
      deps.emitCatalog(mapMessageReaction({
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
      deps.sse.broadcast('unsupported_content', {
        chatId: event.chatId, messageId: event.nativeMessageId, messageType: event.messageType
      });
      return;
    }
    if (event.kind === 'inbound_media') {
      // #259: Meta media joins the Baileys pipeline: voice notes are downloaded and
      // transcribed, other media carries its caption or a label.
      const client = deps.metaClient;
      if (!client) throw new Error('Meta Cloud transport is not initialized');
      deps.recordAttribution({ ...event, text: event.media.caption });
      const { message, audio } = await metaInboundMediaMessage(event, {
        download: (mediaId, capBytes) => client.downloadMedia(mediaId, capBytes),
        transcriber: deps.audioTranscriber,
        limiter: sharedMediaLimiter,
        alreadyStored: !!deps.memoryStore.getMessage(event.chatId, event.nativeMessageId),
        // #504: capture non-audio bytes only while the Chatwoot mirror wants them.
        captureMedia: (() => {
          const settings = deps.memoryStore.getChatwootStore().getSettings();
          return settings.enabled && settings.mediaMirror;
        })()
      });
      if (audio) {
        logEvent(audio === 'transcribed' || audio === 'skipped_duplicate' ? 'info' : 'warn', 'meta_inbound_audio', {
          chat: hashChatId(event.chatId), outcome: audio
        });
      }
      await deps.handleInboundMessage(event.quotedMessageId ? { ...message, replyToId: event.quotedMessageId } : message, {
        historical: false,
        // This callback is reached only after signature, WABA and phone-number checks.
        replyContext: event.replyContext ?? 'standalone',
        provenance: deps.brandId ? {
          provider: 'meta-cloud',
          providerMessageId: event.nativeMessageId,
          transportAccountId: deps.metaConfig.phoneNumberId,
          brandId: deps.brandId
        } : undefined
      });
      return;
    }
    if (event.kind === 'inbound_shareable') {
      // #622: pins and cards join the pipeline as typed messages with the
      // outbound summary text; the payload rides beside it for the cockpit.
      deps.recordAttribution(event);
      const firstCard = event.contacts?.[0];
      await deps.handleInboundMessage({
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
        provenance: deps.brandId ? {
          provider: 'meta-cloud',
          providerMessageId: event.nativeMessageId,
          transportAccountId: deps.metaConfig.phoneNumberId,
          brandId: deps.brandId
        } : undefined
      });
      return;
    }
    if (event.kind === 'inbound_text' && deps.participantAuthorization && deps.TEAM_PROVIDER_COMMAND.test(event.text)) {
      // #260 slice 3: reserved team consent commands never enter the reply path. They reach the
      // participant authority only after the webhook's signature, WABA and phone-number checks.
      if (event.text.length <= 256 && deps.metaReceivingAccount && /^\d{8,15}@s\.whatsapp\.net$/.test(event.chatId)) {
        try {
          deps.participantAuthorization?.accept({ accountJid: deps.metaReceivingAccount, phoneJid: event.chatId, lidJid: null,
            messageId: event.nativeMessageId, observedAt: event.timestampMs, text: event.text });
        } catch (err) {
          logEvent('warn', 'team_provider_message_error', { error: describeError(err) });
        }
      }
      return;
    }
    if (event.kind === 'inbound_text') {
      deps.recordAttribution(event);
      await deps.handleInboundMessage({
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
        provenance: deps.brandId ? {
          provider: 'meta-cloud',
          providerMessageId: event.nativeMessageId,
          transportAccountId: deps.metaConfig.phoneNumberId,
          brandId: deps.brandId
        } : undefined
      });
      return;
    }
    // #417: Meta template lifecycle changes update the synced store that
    // broadcast preflight gates on.
    if (event.kind === 'template_status_update') {
      const updated = deps.memoryStore.getMetaTemplateStore().applyStatusUpdate({
        name: event.templateName, language: event.languageCode,
        providerStatus: event.providerStatus, providerId: event.providerTemplateId,
        reason: event.reason,
      }, Date.now());
      logEvent('info', 'meta_template_status_updated', {
        template: updated.name, language: updated.language, status: updated.status,
      });
      deps.sse.broadcast('template_status_updated', {
        templateName: updated.name, languageCode: updated.language, status: updated.status,
      });
      deps.emitCatalog(mapMetaTemplateEvent(event, updated.status), 'meta-cloud');
      return;
    }
    if (event.kind === 'template_quality_update') {
      deps.memoryStore.getMetaTemplateStore().applyQualityUpdate({
        name: event.templateName, language: event.languageCode, qualityScore: event.qualityScore,
      }, Date.now());
      deps.sse.broadcast('template_quality_updated', {
        templateName: event.templateName, languageCode: event.languageCode, qualityScore: event.qualityScore,
      });
      deps.emitCatalog(mapMetaTemplateEvent(event), 'meta-cloud');
      return;
    }
    if (event.kind === 'receipt') {
      deps.sendIntents.receipt(event.chatId, event.nativeMessageId, event.status);
      if (event.status === 'delivered' || event.status === 'read') {
        deps.broadcastOrchestrator?.onMessageReceipt(event.nativeMessageId, event.status);
        deps.deferredServices.verification?.recordReceipt(event.chatId);
      }
      const persistedStatus = deps.memoryStore.updateMessageStatus(
        event.chatId, event.nativeMessageId, event.status
      );
      if (persistedStatus) {
        deps.sse.broadcast('message_status', {
          chatId: event.chatId,
          messageId: event.nativeMessageId,
          status: persistedStatus
        });
      }
      deps.emitCatalog(mapMetaStatusEvent(event), 'meta-cloud');
      return;
    }
    deps.sendIntents.deliveryFailed(event.chatId, event.nativeMessageId);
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
    deps.emitCatalog(mapMetaStatusEvent(event), 'meta-cloud');
    deps.sse.broadcast('message_delivery_failed', {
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
}
