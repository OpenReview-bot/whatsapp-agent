import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import { chatwootEnvConfig } from '../integrations/chatwoot/chatwoot-types';
import { admitMedia, mediaOutboxDir, resolveMediaRoots, writeOutboxFile } from '../media/media-store';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { SSEBroadcaster } from '../server/sse';
import type { CatalogEmission, CatalogSource } from '../domain/event-catalog';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import { StatusService } from '../agent/status-service';
import { supportsFeature, transportCapabilities } from '../transport/capabilities';
import { describeError, logEvent } from '../observability/safe-log';

/** Values wireStatusAndChatwoot reads from createFableWhatsAppAgent. */
export interface WireStatusAndChatwootDeps {
  memoryStore: MemoryStore;
  sendIntents: SendIntentService;
  transportMode: 'baileys' | 'meta-cloud';
  whatsappClient: WhatsAppSocketClient | undefined;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  sse: SSEBroadcaster;
  moderatorAgent: ModeratorAgent;
  deferredServices: { sendIntents?: SendIntentService | undefined; broadcastOrchestrator?: BroadcastOrchestrator | undefined; callHandler?: CallHandler | undefined; groupAdmin?: GroupAdminService | undefined; outboundGate?: OutboundGate | undefined; verification?: WhatsAppVerificationService | undefined; statusService?: StatusService | undefined; labelSync?: LabelSyncService | undefined; chatwootBridge?: ChatwootBridge | undefined; };
  dataDir: string;
}

/** Builds WhatsApp Status posting with its tick and the Chatwoot mirror bridge. */
export function wireStatusAndChatwoot(deps: WireStatusAndChatwootDeps) {
  const {
    memoryStore, sendIntents, transportMode, whatsappClient, emitCatalog, sse, moderatorAgent,
    deferredServices, dataDir
  } = deps;
  // #499: WhatsApp Status posting. Constructed on every transport so the
  // API/MCP surfaces answer honestly; creation is refused where the
  // capability row says unsupported (Meta Cloud has no Status endpoint).
  const statusService = new StatusService({
    store: memoryStore.getStatusStore(),
    broadcastStore: memoryStore.getBroadcastStore(),
    ledger: memoryStore.getSendLedger(),
    delivery: sendIntents,
    deleteStatus: transportMode === 'baileys' && whatsappClient
      ? (nativeMessageId) => whatsappClient.deleteStatusPost(nativeMessageId)
      : undefined,
    statusSupported: () => supportsFeature(transportCapabilities(transportMode), 'status-posting')
      && Boolean(whatsappClient),
    emitCatalog: (emission) => emitCatalog(emission, 'baileys'),
    publish: (event, data) => sse.broadcast(event, data),
    policyRevision: () => moderatorAgent.getPolicy().version,
  });
  deferredServices.statusService = statusService;
  const statusTickTimer = setInterval(() => {
    void statusService.tick().catch((err) => logEvent('warn', 'status_tick_failed', { error: describeError(err) }));
  }, 30_000);
  statusTickTimer.unref();
  // #504: Chatwoot bridge — mirror rides the catalog's durable sink so a
  // mirror row commits atomically with the webhook outbox rows; reply-back
  // sends through the same SendIntentService as every human send. Secrets
  // are env-only; with none configured the bridge stays inert.
  const chatwootEnv = chatwootEnvConfig(process.env);
  const chatwootBridge = new ChatwootBridge({
    store: memoryStore.getChatwootStore(),
    apiToken: chatwootEnv.apiToken,
    webhookSecret: chatwootEnv.webhookSecret,
    // #504 final: group chats name their Chatwoot contact by subject.
    contactName: (chatId) => memoryStore.getDossier(chatId)?.name ?? memoryStore.getChat(chatId)?.name,
    // #504 final: Chatwoot attachment bytes enter the same allowlisted
    // outbox as owner uploads, then re-admit so voice notes carry the
    // voice kind the PTT preparation requires.
    admitReplyMedia: async ({ fileName, bytes, forVoice }) => {
      const outbox = mediaOutboxDir(dataDir);
      if (!outbox) throw new Error('Media outbox is unavailable');
      const written = await writeOutboxFile(outbox, fileName, bytes);
      return forVoice ? admitMedia(written.ref, resolveMediaRoots(dataDir), { forVoice: true }) : written;
    },
    getDelivery: () => sendIntents,
    setChatMode: (chatId, mode) => memoryStore.setChatMode(chatId, mode),
    expireHeldDrafts: (chatId) => {
      const expired = memoryStore.expireHeldDraftsForChat(chatId);
      for (const draftId of expired) sse.broadcast('draft_updated', { draftId, status: 'expired' });
      return expired;
    },
    onMirrorDead: (delivery) => sse.broadcast('chatwoot_mirror_dead', { deliveryId: delivery.id, event: delivery.event }),
    // #504 depth: labels sync rides CRM tags (which #502/#615 keep aligned
    // with WhatsApp labels); assignment/status sync rides the #419
    // lifecycle as the 'helpdesk' actor.
    getContactTags: (chatId) => memoryStore.getCrmStore().getContactTags(chatId).map((tag) => tag.name),
    setContactTags: (chatId, names) => {
      const crmStore = memoryStore.getCrmStore();
      crmStore.setContactTags(chatId, names);
      // The catalog event makes the change visible to every integrator;
      // the bridge recognizes its own sync state and does not echo it.
      void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tags: names });
    },
    assignConversation: (chatId, assignee, actor) => {
      const result = memoryStore.assignConversation(chatId, assignee, actor);
      return result.ok ? { ok: true, changed: result.changed } : { ok: false };
    },
    setConversationStatus: (chatId, status, actor) => {
      const result = memoryStore.setConversationStatus(chatId, status, actor);
      return result.ok ? { ok: true, changed: result.changed } : { ok: false, reason: result.reason };
    },
  });
  deferredServices.chatwootBridge = chatwootBridge;
  memoryStore.getCrmStore().onCatalogEventDurable = (envelope) => chatwootBridge.enqueueCatalogEvent(envelope);
  return { statusService, chatwootBridge, statusTickTimer };
}
