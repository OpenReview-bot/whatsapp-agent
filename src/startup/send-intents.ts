import type { TeamDeliveryVerifier } from '../agent/team-coordinator/delivery';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import type { ExecutiveSend } from '../agent/team-coordinator/executive/executive-sender';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import { selectVoiceProfile } from '../ai/voice-synthesizer';
import type { TtsProvider } from '../ai/providers/speech';
import { InboundJobLedger } from '../domain/inbound-job-ledger';
import type { OwnerAgenda } from '../agenda/owner-agenda';
import { verifyAgendaTemplateAuthorization as verifyAgendaOfferTemplateAuthorization } from '../agenda/message-delivery';
import type { MemoryStore } from '../domain/memory-store';
import { SendIntentService, type VerifiedTemplateAuthorization } from '../domain/send-intent-service';
import { quietHoursFromEnv } from '../domain/quiet-hours';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import { prepareMediaForSend, resolveMediaRoots } from '../media/media-store';
import { sharedAudioPrep } from '../media/audio-prep';
import { OutboundGate, outboundPolicyFromPersona } from '../domain/outbound-budget';
import { campaignReplyRatesFor } from '../domain/broadcast-store';
import { createOutboundPauseAlerter } from '../domain/outbound-pause-alert';
import { createWhatsAppVerificationService, type WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { SendIntent } from '../domain/send-ledger';
import { resolveSharePayload } from '../domain/shareable-sources';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import type { SSEBroadcaster } from '../server/sse';
import { mapOutboundBudgetEvent, type CatalogEmission, type CatalogSource } from '../domain/event-catalog';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import { fetchGuardedImage, fetchGuardedStatusVideo } from '../agent/media-bounds';
import { createTransportSendAdapters } from '../agent/transport-send-adapters';
import type { LinkPreviewResolver } from '../agent/link-preview';
import type { StatusService } from '../agent/status-service';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { SuppressionChecker } from '../attribution/suppression';
import type { MetaCloudApiConfig, MetaCloudSendAccepted } from '../transport/meta-cloud-types';

/** Values wireSendIntents reads from createFableWhatsAppAgent. */
export interface WireSendIntentsDeps {
  ceoSettings: CeoExecutiveSettingsStore;
  sendExecutiveText: ExecutiveSend;
  moderatorAgent: ModeratorAgent;
  memoryStore: MemoryStore;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  deferredServices: { sendIntents?: SendIntentService | undefined; broadcastOrchestrator?: BroadcastOrchestrator | undefined; callHandler?: CallHandler | undefined; groupAdmin?: GroupAdminService | undefined; outboundGate?: OutboundGate | undefined; verification?: WhatsAppVerificationService | undefined; statusService?: StatusService | undefined; labelSync?: LabelSyncService | undefined; chatwootBridge?: ChatwootBridge | undefined; };
  whatsappClient: WhatsAppSocketClient | undefined;
  transportMode: 'baileys' | 'meta-cloud';
  recipientDirectory: ContactIdentityDirectory | undefined;
  brandId: string | undefined;
  teamDeliveryVerifier: TeamDeliveryVerifier | undefined;
  teamGovernedChat: (chatId: string) => boolean;
  conversionSuppression: SuppressionChecker;
  diagnostics: DiagnosticsCore;
  customerTyping: (chatId: string) => boolean;
  metaClient: MetaCloudApi | undefined;
  metaConfig: MetaCloudApiConfig;
  verifyAgendaTemplateAuthorization: (intent: SendIntent, now: number) => Promise<VerifiedTemplateAuthorization>;
  agendaRef: { current?: OwnerAgenda | undefined; };
  verifyProactiveTemplateAuthorization: (intent: SendIntent, now: number) => Promise<VerifiedTemplateAuthorization>;
  linkPreviewResolver: LinkPreviewResolver;
  sendChatReaction: ((chatId: string, messageId: string, emoji: string) => Promise<MetaCloudSendAccepted>) | undefined;
  voiceSynthesizer: TtsProvider | undefined;
  voiceTransportReady: boolean;
  dataDir: string;
  lastInboundAtMs: (chatId: string) => number;
  sse: SSEBroadcaster;
}

/** Builds the outbound gate, WhatsApp verification and the send-intent service every outbound path goes through. */
export function wireSendIntents(deps: WireSendIntentsDeps) {
  const {
    ceoSettings, sendExecutiveText, moderatorAgent, memoryStore, emitCatalog, deferredServices,
    whatsappClient, transportMode, recipientDirectory, brandId, teamGovernedChat, conversionSuppression,
    diagnostics, customerTyping, metaClient, metaConfig, verifyAgendaTemplateAuthorization, agendaRef,
    verifyProactiveTemplateAuthorization, linkPreviewResolver, sendChatReaction, voiceSynthesizer,
    voiceTransportReady, dataDir, lastInboundAtMs, sse
  } = deps;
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

  // #211: owner-set quiet hours for automated proactive sends; unset keeps dispatch unchanged.
  const proactiveQuietHours = quietHoursFromEnv();
  const sendIntents = new SendIntentService({
    memoryStore,
    verifyTeamDelivery: (intent, db, at) => deps.teamDeliveryVerifier?.(intent, db, at) === true,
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
    flowTransport: metaClient && recipientDirectory && brandId ? {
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
        return metaClient.sendFlow({ to, payload, lastInboundAtMs: recent?.timestamp ?? 0 });
      }
    } : undefined,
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
    prepareLinkPreview: (text) => linkPreviewResolver.resolve(text),
    sendReaction: sendChatReaction,
    prepareVoice: voiceSynthesizer?.available && voiceTransportReady
      ? async (text, chatId) => {
          const opus = await voiceSynthesizer.synthesizeVoice(text, selectVoiceProfile(moderatorAgent.getPersona(), chatId));
          const enriched = await sharedAudioPrep.enrichOpus(opus, false);
          return { bytes: enriched.bytes, seconds: enriched.seconds, durationSeconds: enriched.durationSeconds, waveform: enriched.waveform, waveformPresent: enriched.waveformPresent };
        }
      : undefined,
    prepareMedia: (media) => prepareMediaForSend(media, resolveMediaRoots(dataDir)),
    // Transport send adapters for both transports (#259, #497, #498, #504, #584).
    ...createTransportSendAdapters({ metaClient, whatsappClient, transportMode, voiceTransportReady, lastInboundAtMs }),
    stageSentMedia: (input) => deferredServices.chatwootBridge?.stageOutboundMedia({ ...input, kind: input.mediaKind }),
    stageSentLocation: (input) => deferredServices.chatwootBridge?.stageOutboundLocation(input),
    stageSentLiveLocation: (input) => deferredServices.chatwootBridge?.stageOwnerLiveLocationUpdate(input),
    publish: (event, data) => sse.broadcast(event, data)
  });
  deferredServices.sendIntents = sendIntents;
  return { sendIntents, verification, outboundGate };
}
