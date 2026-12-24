import { isRecord } from '../domain/sqlite-values';
import type { ProductionParticipantAuthorization } from '../agent/team-coordinator/production-participant-authorization';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MetaInboundProvenance, MetaReplyContext } from '../domain/inbound-job-ledger';
import type { PresenceTracker } from '../domain/presence-tracker';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import { BAILEYS_ACCOUNT_KEY, type OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { classifyFailure } from '../domain/failure-classification';
import type { ChatMessage } from '../domain/types';
import type { SSEBroadcaster } from '../server/sse';
import { mapBaileysPairingState, mapBaileysReceipt, mapHistoryCoverageUpdated, mapMessageReaction, mapMessageSent, type CatalogEmission, type CatalogSource } from '../domain/event-catalog';
import { HistoryBackfillService } from '../domain/history-backfill';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import { WhatsAppSocketClient, type WhatsAppPollVoteEvent, type WhatsAppSocketOptions } from '../transport/whatsapp-socket';
import { BaileysLabelRegistry } from '../transport/label-events';
import { LabelSyncService } from '../crm/label-sync-service';
import { describeEgressProxy, resolveEgressProxyConfig } from '../transport/egress-proxy';
import { MuteWatchdog } from '../transport/mute-watchdog';
import type { LinkPreviewResolver } from '../agent/link-preview';
import type { StatusService } from '../agent/status-service';
import type { RuntimeProfileConfig } from '../runtime-profile';
import { join } from 'node:path';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { TransportHealthStore } from '../transport/transport-health-store';

/** Values wireBaileysTransport reads from createFableWhatsAppAgent. */
export interface WireBaileysTransportDeps {
  runtimeProfile: RuntimeProfileConfig;
  transportMode: 'baileys' | 'meta-cloud';
  dataDir: string;
  audioTranscriber: AudioTranscriber;
  linkPreviewResolver: LinkPreviewResolver;
  transportHealth: TransportHealthStore;
  sse: SSEBroadcaster;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  memoryStore: MemoryStore;
  sendIntents: SendIntentService;
  deferredServices: { sendIntents?: SendIntentService; broadcastOrchestrator?: BroadcastOrchestrator; callHandler?: CallHandler; groupAdmin?: GroupAdminService; outboundGate?: OutboundGate; verification?: WhatsAppVerificationService; statusService?: StatusService; labelSync?: LabelSyncService; chatwootBridge?: ChatwootBridge; };
  broadcastOrchestrator: BroadcastOrchestrator;
  correctionSideEffects: (input: { kind: "edit" | "delete"; chatId: string; messageId: string; message: ChatMessage; historical: boolean; sender?: string; }) => void;
  presenceTracker: PresenceTracker;
  moderatorAgent: ModeratorAgent;
  handlePollVote: (event: WhatsAppPollVoteEvent) => void;
  participantAuthorization: ProductionParticipantAuthorization | undefined;
  handleInboundMessage: (msg: ChatMessage, delivery?: { historical: boolean; replayed?: boolean; provenance?: MetaInboundProvenance | undefined; replyContext?: MetaReplyContext | undefined; historySource?: "history" | "fetch"; nameHint?: string; }) => Promise<void>;
  whatsappClient: WhatsAppSocketClient | undefined;
  options: FableWhatsAppAgentOptions;
  labelSync: LabelSyncService | undefined;
  ceoSettings: CeoExecutiveSettingsStore;
}

/** Builds the Baileys client with its handlers, history backfill and the silent-session watchdog. */
export function wireBaileysTransport(deps: WireBaileysTransportDeps) {
  const {
    runtimeProfile, transportMode, dataDir, audioTranscriber, linkPreviewResolver, transportHealth, sse,
    emitCatalog, memoryStore, deferredServices, correctionSideEffects, presenceTracker, moderatorAgent,
    handlePollVote, handleInboundMessage, options, ceoSettings
  } = deps;
  // WA-023: the Baileys wrapper exists only for the Baileys transport. Meta mode never
  // constructs it, in any profile.
  if (runtimeProfile.baileysWrapperEnabled(transportMode)) {
    // #494: resolve the egress proxy once at composition. An invalid
    // config reaches the client, which refuses to connect (fail-closed)
    // while the dashboard stays up so the owner can see and fix it.
    const egressProxy = resolveEgressProxyConfig(process.env);
    if (egressProxy.kind === 'configured') {
      logEvent('info', 'whatsapp_egress_proxy_configured', { endpoint: describeEgressProxy(egressProxy.config) });
    } else if (egressProxy.kind === 'invalid') {
      logEvent('error', 'whatsapp_egress_proxy_invalid', { error: egressProxy.error });
    }
    let lastCatalogConnectionKey = '';
    let lastCatalogPairingCredential = '';
    // #502: the registry exists before the socket so no label event can land
    // before the sync service is composed; the service adopts it below.
    const labelRegistry = new BaileysLabelRegistry();
    const socketOptions: Omit<WhatsAppSocketOptions,'socketFactory'|'authStateFactory'> = {
    sessionDir: join(dataDir, DATA_DIRECTORIES.session.dir),
    audioTranscriber,
    egressProxy,
    resolveLinkPreview: (text) => linkPreviewResolver.resolve(text),
    onStateChange: (state) => {
      logEvent('info', 'whatsapp_state_changed', { state: state.state, egress: egressProxy.kind === 'configured' ? 'proxy' : 'direct' });
      transportHealth.recordState(state.state, Date.now());
      sse.broadcast('state_change', state);
      // #492: connection lifecycle to catalog subscribers. State changes
      // dedupe on the mapped state; QR rotations dedupe on the credential
      // value locally (the credential itself never leaves the process).
      for (const emission of mapBaileysPairingState(state, egressProxy.kind === 'configured' ? 'proxy' : 'direct')) {
        if (emission.event === 'connection.state_changed') {
          const key = `${String(emission.data.state)}:${String(emission.data.rawState)}`;
          if (key === lastCatalogConnectionKey) continue;
          lastCatalogConnectionKey = key;
        } else {
          const credential = state.qrDataUrl ?? state.pairingCode ?? '';
          if (!credential || credential === lastCatalogPairingCredential) continue;
          lastCatalogPairingCredential = credential;
        }
        emitCatalog(emission, 'baileys');
      }
      if (state.state === 'connected') {
        // #257: pairing/first connection anchors the warm-up age.
        memoryStore.getOutboundBudgetStore().noteAccountSeen(BAILEYS_ACCOUNT_KEY, Date.now());
        void deps.sendIntents?.dispatchDue().catch((error) => logEvent('warn', 'delivery_resume_failed', { error: describeError(error) }));
        // #502: labels have synced through app-state; run the initial pass.
        deferredServices.labelSync?.notifyConnected();
      }
      // #257: unexpected disconnects and terminal transport failures feed
      // the auto-pause rules; a deliberate owner disconnect is not a signal.
      if (state.state === 'disconnected') {
        deferredServices.outboundGate?.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'disconnect' });
      } else if (state.state === 'failed') {
        deferredServices.outboundGate?.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'restriction' });
      }
    },
    onMessageStatus: ({ chatId, messageId, status, receipt }) => {
      if (status !== 'pending') transportHealth.recordReceipt(Date.now());
      if (status !== 'pending') deps.sendIntents?.receipt(chatId, messageId, status);
      if (status === 'delivered' || status === 'read') deps.broadcastOrchestrator?.onMessageReceipt(messageId, status);
      // #493: a delivery receipt proves the number is registered.
      if (status === 'delivered' || status === 'read') deferredServices.verification?.recordReceipt(chatId);
      const persistedStatus = memoryStore.updateMessageStatus(chatId, messageId, status);
      if (persistedStatus) sse.broadcast('message_status', { chatId, messageId, status: persistedStatus });
      // #492: receipts/statuses to catalog subscribers (pending is not a
      // provider-confirmed status and stays internal).
      const kind = receipt ?? (status === 'delivered' || status === 'read' ? status : status === 'sent' ? 'sent' : undefined);
      if (kind) emitCatalog(mapBaileysReceipt({ chatId, messageId, receipt: kind }), 'baileys');
    },
    onReaction: ({ chatId, messageId, emoji, fromMe }) => {
      memoryStore.addReaction(chatId, messageId, emoji);
      sse.broadcast('message_reaction', { chatId, messageId, emoji });
      sse.broadcast('chat_updated', { chatId });
      // #504 final: reactions reach catalog subscribers (the Chatwoot
      // mirror above all). Customer reactions emit message.reaction;
      // owner reactions from the phone emit message.sent as a reaction
      // dispatch. #504 remainder: removals (empty emoji) emit too, as
      // explicit retractions a mirror can surface honestly.
      if (fromMe) {
        emitCatalog(mapMessageSent({
          chatId, text: emoji, status: 'sent', sourceKind: 'ui', sourceId: `phone-reaction:${messageId}`,
          actionKind: 'reaction', reactionEmoji: emoji, reactionTargetMessageId: messageId,
          ...(emoji ? {} : { reactionRemoved: true }),
        }), 'baileys');
      } else {
        emitCatalog(mapMessageReaction({
          chatId, messageId, reactionEmoji: emoji, ...(emoji ? {} : { reactionRemoved: true }),
        }), 'baileys');
      }
    },
    // #495: sender edits correct stored history and replan stale replies.
    onMessageEdit: (event, metadata) => {
      const historical = metadata?.historical === true;
      const result = memoryStore.applyMessageEdit(event.chatId, event.messageId, {
        text: event.text, editedAt: event.editedAt, actor: event.sender, fromMe: event.fromMe,
      });
      if (result.applied && result.message) {
        correctionSideEffects({
          kind: 'edit', chatId: event.chatId, messageId: event.messageId,
          message: result.message, historical, sender: event.sender,
        });
        return;
      }
      // A history-only original: materialize the corrected message so the
      // stored history is complete (the buffered edit applies on save).
      if (result.buffered && historical && event.fallbackMessage) {
        const saved = memoryStore.saveInboundMessageWithJob(event.fallbackMessage, {
          createJob: false, trackLifecycle: false,
        });
        if (saved.message && saved.isNew) {
          sse.broadcast('new_message', saved.message);
          sse.broadcast('chat_updated', { chatId: event.chatId });
        }
      }
    },
    // #495: sender deletes tombstone the message and withdraw stale work.
    onMessageDelete: (event, metadata) => {
      const result = memoryStore.applyMessageDelete(event.chatId, event.messageId, {
        deletedAt: event.deletedAt, actor: event.sender, fromMe: event.fromMe,
      });
      if (result.applied && result.message) {
        correctionSideEffects({
          kind: 'delete', chatId: event.chatId, messageId: event.messageId,
          message: result.message, historical: metadata?.historical === true, sender: event.sender,
        });
      }
    },
    // #501 slice 3: join-request events feed the durable queue; the service
    // is constructed after the client, so route through deferredServices
    // like the group-metadata inbound refresh does.
    onGroupJoinRequest: (event) => {
      void deferredServices.groupAdmin?.ingestJoinRequestEvent(event).catch((error: unknown) => {
        logEvent('warn', 'group_join_request_ingest_failed', {
          chat: hashChatId(event.groupId),
          error: describeError(error),
        });
      });
    },
    onCall: (event) => {
      void deferredServices.callHandler?.handle(event);
    },
    // #496: presence feeds turn taking and the catalog. Events fire on
    // transitions only; the tracker itself is never persisted.
    onPresence: (event) => {
      const changed = presenceTracker.record(event.chatId, event.presence, Date.now());
      if (changed) {
        emitCatalog({
          event: 'presence.updated',
          data: {
            chatId: event.chatId, presence: event.presence,
            ...(event.lastSeenAt !== undefined ? { lastSeenAt: event.lastSeenAt } : {})
          }
        }, 'baileys');
      }
    },
    // #331: read live so a settings change applies without a restart.
    presenceMode: () => moderatorAgent.getPersona().presenceMode ?? 'always_online',
    // #499: per-viewer receipts on our own Status posts.
    onStatusReceipt: (event) => {
      deferredServices.statusService?.onStatusReceipt(event);
    },
    // #497: poll wiring — register creations durably, decrypt votes with
    // the stored secret, and turn applied votes into deterministic intent.
    onPollMessage: (event) => {
      try {
        memoryStore.getPollStore().registerPoll({
          chatId: event.chatId,
          pollMessageId: event.pollMessageId,
          creatorJid: event.creatorJid,
          payload: event.payload,
          ...(event.messageSecret ? { messageSecret: event.messageSecret } : {}),
          source: 'inbound',
          createdAt: event.timestampMs,
        });
      } catch (err) {
        logEvent('warn', 'poll_register_failed', { error: describeError(err) });
      }
    },
    onPollVote: handlePollVote,
    onPollVoteUndecryptable: ({ chatId, pollMessageId }) => {
      try {
        memoryStore.getPollStore().noteUndecryptable(chatId, pollMessageId);
      } catch (err) {
        logEvent('warn', 'poll_undecryptable_note_failed', { error: describeError(err) });
      }
    },
    pollDecryptionContext: async (chatId, pollMessageId) => {
      const context = memoryStore.getPollStore().getPollDecryptionContext(chatId, pollMessageId);
      return context ? { creatorJid: context.creatorJid, secret: context.secret } : null;
    },
    onLabelEvent: (event) => {
      // #502: before the service is composed the registry still records the
      // event, so the initial reconcile plans against everything the phone sent.
      if (deferredServices.labelSync) void deferredServices.labelSync.handleLabelEvent(event);
      else labelRegistry.apply(event);
    },
    onTeamProviderMessage: event => {
      try {
        deps.participantAuthorization?.accept(event);
      } catch (err) {
        logEvent('warn', 'team_provider_message_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    // #504: capture inbound media bytes only while the Chatwoot mirror wants them.
    mediaCaptureEnabled: () => {
      const settings = memoryStore.getChatwootStore().getSettings();
      return settings.enabled && settings.mediaMirror;
    },
    onMessage: handleInboundMessage,
    onDroppedMessage: ({ reason, raw, historical, messageId }) => {
      const archive = memoryStore.getWebhookArchive();
      const now = Date.now();
      try {
        const recorded = archive.record({
          provider: 'baileys',
          rawBody: JSON.stringify(raw),
          headers: {},
          receivedAt: now,
          dedupeKey: messageId ? `baileys:${messageId}` : undefined,
          historical
        });
        if (recorded.created) {
          archive.markAttemptFailed(recorded.row.id, reason, classifyFailure({ code: reason }), now, reason);
        }
        const rawKey = isRecord(raw) && isRecord(raw.key) ? raw.key : undefined;
        archive.linkContacts(recorded.row.id, [rawKey?.remoteJid, rawKey?.participant].filter(
          (jid): jid is string => typeof jid === 'string' && jid.length > 0
        ));
      } catch (error) {
        logEvent('warn', 'inbound_archive_baileys_drop_failed', { error: describeError(error) });
      }
    }
    };
    deps.whatsappClient = new WhatsAppSocketClient(options.baileys ? {...socketOptions,...options.baileys} : socketOptions);
    // #502: two-way label/tag sync. The writer rides the socket client's
    // label methods (honest errors when a port lacks them); every CRM tag
    // write reaches the phone through the store's mutation hook.
    const labelWriterClient = deps.whatsappClient;
    const labelSyncService = new LabelSyncService({
      registry: labelRegistry,
      writer: {
        upsertLabel: (label) => labelWriterClient.upsertWhatsAppLabel(label),
        addChatLabel: (chatId, labelId) => labelWriterClient.addChatLabel(chatId, labelId),
        removeChatLabel: (chatId, labelId) => labelWriterClient.removeChatLabel(chatId, labelId),
      },
      crmStore: memoryStore.getCrmStore(),
      knownChats: () => new Set(memoryStore.listDossiers().map((dossier) => dossier.chatId)),
      emitCatalog,
      publishSse: (event, data) => sse.broadcast(event, data),
      transport: 'baileys',
    });
    deps.labelSync = labelSyncService;
    deferredServices.labelSync = labelSyncService;
    memoryStore.getCrmStore().onTagMutation = (mutation) => { void labelSyncService.handleTagMutation(mutation); };
    labelSyncService.startPeriodic(6 * 60 * 60_000);
    // The CEO and the team can write from a LID chat that carries no phone number; let the
    // transport match those chats to the numbers saved in Settings and the Team tab.
    deps.whatsappClient.setKnownPhonesProvider(() => [
      ceoSettings.getSettings().ceoPhone ?? '',
      ...ceoSettings.listRoster(true).map((member) => member.phone),
    ]);
  }
  const client = deps.whatsappClient;

  // #580: older-history fetch orchestration. Meta mode composes the
  // service without a fetcher so every surface answers unsupported
  // honestly instead of pretending parity.
  const historyBackfill = new HistoryBackfillService({
    store: memoryStore,
    transportMode,
    fetcher: client
      ? (chatId, count, anchor) => client.fetchOlderHistory(chatId, count, anchor)
      : undefined,
    onCoverageUpdated: (coverage) => {
      emitCatalog(mapHistoryCoverageUpdated(coverage, 'fetch'), 'baileys');
      sse.broadcast('chat_updated', { chatId: coverage.chatId });
    },
  });

  // #451: silent-dead session watchdog. Baileys sockets recycle through the
  // client's generation machinery (bounded, durable cap, no credential
  // flush); Meta mode has no socket, so the same signal alerts directly.
  if (transportMode === 'meta-cloud') transportHealth.recordState('meta-cloud', Date.now());
  const muteWatchdog = new MuteWatchdog({
    mode: transportMode,
    store: transportHealth,
    getEvidence: (now) => memoryStore.getSendLedger().getMuteEvidence(now),
    recycle: client ? () => client.recycle() : undefined,
    onAlert: (alert) => sse.broadcast('transport_alert', alert),
    onAlertResolved: () => sse.broadcast('transport_alert_resolved', {}),
  });
  if (options.autoConnect) muteWatchdog.start();
  return { historyBackfill, muteWatchdog };
}
