import type { ProductionParticipantAuthorization } from '../agent/team-coordinator/production-participant-authorization';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import { createMetaEventHandler } from '../agent/meta-event-handler';
import type { BurstAccumulator } from '../domain/burst-accumulator';
import { type MetaInboundProvenance, type MetaReplyContext } from '../domain/inbound-job-ledger';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { WebhookReplayService } from '../domain/webhook-archive';
import { classifyFailure } from '../domain/failure-classification';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import type { ChatMessage } from '../domain/types';
import type { SSEBroadcaster } from '../server/sse';
import type { CatalogEmission, CatalogSource } from '../domain/event-catalog';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import { isWhatsAppServiceChat } from '../transport/service-chats';
import { MetaCloudApi } from '../transport/meta-cloud-api';
import type { StatusService } from '../agent/status-service';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import { logEvent } from '../observability/safe-log';
import { type AttributionStore, bindFunnelRef, captureMetaReferral, captureOrganic } from '../attribution';
import type { CtwaAttribution } from '../crm/compliance-guard';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { MetaCloudApiConfig } from '../transport/meta-cloud-types';
import type { TransportHealthStore } from '../transport/transport-health-store';

/** Values wireMetaTransport reads from createFableWhatsAppAgent. */
export interface WireMetaTransportDeps {
  captureAttribution: boolean;
  funnelCaptureBrandId: string | undefined;
  attributionStore: AttributionStore | undefined;
  brandId: string | undefined;
  metaConfig: MetaCloudApiConfig;
  sse: SSEBroadcaster;
  memoryStore: MemoryStore;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  recipientDirectory: ContactIdentityDirectory | undefined;
  audioTranscriber: AudioTranscriber;
  deferredServices: { sendIntents?: SendIntentService; broadcastOrchestrator?: BroadcastOrchestrator; callHandler?: CallHandler; groupAdmin?: GroupAdminService; outboundGate?: OutboundGate; verification?: WhatsAppVerificationService; statusService?: StatusService; labelSync?: LabelSyncService; chatwootBridge?: ChatwootBridge; };
  TEAM_PROVIDER_COMMAND: RegExp;
  burstAccumulator: BurstAccumulator;
  transportHealth: TransportHealthStore;
  handleInboundMessage: (msg: ChatMessage, delivery?: { historical: boolean; replayed?: boolean; provenance?: MetaInboundProvenance; replyContext?: MetaReplyContext; historySource?: "fetch" | "history"; nameHint?: string; }) => Promise<void>;
  inboundOwner: string;
  participantAuthorization: ProductionParticipantAuthorization | undefined;
  metaReceivingAccount: string | undefined;
  sendIntents: SendIntentService;
  broadcastOrchestrator: BroadcastOrchestrator;
  transportMode: 'baileys' | 'meta-cloud';
  options: FableWhatsAppAgentOptions;
  whatsappClient: WhatsAppSocketClient | undefined;
  diagnostics: DiagnosticsCore;
  webhookReplayRef: { current?: WebhookReplayService; };
}

/** Builds inbound attribution capture, the Meta Cloud client and its webhook replay service. */
export function wireMetaTransport(deps: WireMetaTransportDeps) {
  const {
    captureAttribution, funnelCaptureBrandId, attributionStore, brandId, metaConfig, sse, memoryStore,
    emitCatalog, recipientDirectory, audioTranscriber, deferredServices, TEAM_PROVIDER_COMMAND,
    burstAccumulator, transportHealth, handleInboundMessage, inboundOwner, transportMode, options,
    whatsappClient, diagnostics, webhookReplayRef
  } = deps;
  /**
   * #463: stamp where the conversation came from, at the moment the inbound arrives.
   * Evidence order: a Meta ctwa referral is platform-attested and records first; a
   * funnel ref token in the message text binds its pending click next (kept as a
   * later touch when the referral already claimed the origin); organic is the
   * default only when neither produced a touch. A capture failure never drops a
   * customer message, but it is logged, not swallowed.
   */
  const recordAttribution = (event: {
    chatId: string; timestampMs: number; attribution?: CtwaAttribution; text?: string;
  }): void => {
    if ((!captureAttribution && !funnelCaptureBrandId) || !attributionStore || !brandId ||
        isWhatsAppServiceChat(event.chatId)) return;
    const now = Date.now();
    if (event.timestampMs > now || now - event.timestampMs > 24 * 60 * 60_000) return;
    try {
      const context = { brandId, chatId: event.chatId, capturedAt: event.timestampMs };
      let captured = false;
      if (event.attribution && captureAttribution) {
        captured = captureMetaReferral(attributionStore, context, event.attribution).captured;
      }
      if (funnelCaptureBrandId && event.text) {
        const bound = bindFunnelRef(attributionStore, {
          brandId, chatId: event.chatId, text: event.text, now,
        });
        captured = captured || bound.bound;
      }
      if (!captured) captureOrganic(attributionStore, context);
    } catch {
      logEvent('warn', 'attribution_capture_failed');
    }
  };

  const handleMetaEvent = createMetaEventHandler({
    brandId,
    metaConfig,
    sse,
    memoryStore,
    emitCatalog,
    recipientDirectory,
    audioTranscriber,
    deferredServices,
    TEAM_PROVIDER_COMMAND,
    burstAccumulator,
    transportHealth,
    handleInboundMessage,
    inboundOwner,
    recordAttribution,
    // Assigned or declared later in composition; the handler reads them per event.
    get participantAuthorization() { return deps.participantAuthorization; },
    get metaReceivingAccount() { return deps.metaReceivingAccount; },
    get metaClient() { return metaClient; },
    get sendIntents() { return deps.sendIntents; },
    get broadcastOrchestrator() { return deps.broadcastOrchestrator; },
  });

  const metaClient = transportMode === 'meta-cloud'
    ? new MetaCloudApi({
      config: metaConfig,
      fetch: options.metaCloud?.fetch,
      now: options.metaCloud?.now,
      onEvent: handleMetaEvent,
      archive: memoryStore.getWebhookArchive()
    })
    : undefined;

  // Replay sweep: re-drives unfinished accepted archive rows through the
  // same parse+dispatch as live traffic; InboundJobLedger job ids and
  // message-id dedupe keep redelivery idempotent across restarts.
  const webhookReplay = new WebhookReplayService({
    store: memoryStore.getWebhookArchive(),
    extraDeadCount: () => memoryStore.getInboundJobLedger().failedCount(),
    processors: {
      'meta-cloud': async (row) => metaClient ? metaClient.replayArchived(row.id) : 'skipped',
      baileys: async (row) => {
        if (!whatsappClient) return 'skipped';
        const archive = memoryStore.getWebhookArchive();
        const now = Date.now();
        archive.noteReplay(row.id, now);
        const outcome = await whatsappClient.replayArchivedMessage(row.rawBody);
        if (outcome.message && !outcome.dropReason) {
          await handleInboundMessage(outcome.message, { historical: row.historical, replayed: true });
          archive.markProcessed(row.id, now);
          return 'processed';
        }
        const reason = outcome.dropReason ?? 'unknown_drop';
        const updated = archive.markAttemptFailed(
          row.id, reason, classifyFailure({ code: reason }), now, reason
        );
        return updated?.status === 'dead' ? 'dead' : 'error';
      }
    },
    onAlert: (kind, summary) => {
      sse.broadcast('inbound_archive_alert', {
        kind, summary, failedInboundJobs: memoryStore.getInboundJobLedger().failedCount()
      });
      if (kind === 'raised') {
        logEvent('warn', 'inbound_dead_letter_alert', {
          deadArchiveRows: summary.dead,
          failedInboundJobs: memoryStore.getInboundJobLedger().failedCount()
        });
        try {
          const traceId = diagnostics.startTrace();
          diagnostics.recordStage({ traceId, stage: 'received', outcome: 'failed' });
        } catch { /* diagnostics must never break intake */ }
      }
    }
  });
  webhookReplayRef.current = webhookReplay;
  return { metaClient, webhookReplay, recordAttribution };
}
