import type { CapabilityEngine } from '../agent/capabilities-api';
import { BroadcastComposer } from '../agent/broadcast-composer';
import { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import { registerBroadcastTools } from '../agent/broadcast-tools';
import { registerStatusTools } from '../agent/status-tools';
import { registerOperationalHarnessTools, registerShareableSourceTools } from '../agent/harness-tools';
import { registerContextHarnessTools } from '../agent/context-harness-tools';
import type { ModeratorAgent } from '../ai/moderator-agent';
import { selectVoiceProfile } from '../ai/voice-synthesizer';
import type { TtsProvider } from '../ai/providers/speech';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { renderContactSummary, renderLocationSummary } from '../domain/location-contact-message';
import { resolveSharePayload, shareSourceMetadata } from '../domain/shareable-sources';
import type { SSEBroadcaster } from '../server/sse';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { LinkPreviewResolver } from '../agent/link-preview';
import type { StatusService } from '../agent/status-service';
import { createDefaultFunnelEngine } from '../funnel/default-engine';
import type { RuntimeProfileConfig } from '../runtime-profile';
import { describeError, logEvent } from '../observability/safe-log';
import type { LlmProvider } from '../ai/providers/llm-provider';

/** Values wireBroadcastAndFunnel reads from createFableWhatsAppAgent. */
export interface WireBroadcastAndFunnelDeps {
  memoryStore: MemoryStore;
  meteredProvider: (agentId: "moderator" | "capabilities" | "reflection" | "flywheel_judge" | "team" | "broadcast") => LlmProvider;
  moderatorAgent: ModeratorAgent;
  capabilities: CapabilityEngine;
  brandId: string | undefined;
  whatsappClient: WhatsAppSocketClient | undefined;
  metaClient: MetaCloudApi | undefined;
  linkPreviewResolver: LinkPreviewResolver;
  verification: WhatsAppVerificationService;
  voiceSynthesizer: TtsProvider | undefined;
  transportMode: 'baileys' | 'meta-cloud';
  outboundGate: OutboundGate;
  sse: SSEBroadcaster;
  deferredServices: { sendIntents?: SendIntentService | undefined; broadcastOrchestrator?: BroadcastOrchestrator | undefined; callHandler?: CallHandler | undefined; groupAdmin?: GroupAdminService | undefined; outboundGate?: OutboundGate | undefined; verification?: WhatsAppVerificationService | undefined; statusService?: StatusService | undefined; labelSync?: LabelSyncService | undefined; chatwootBridge?: ChatwootBridge | undefined; };
  statusService: StatusService;
  runtimeProfile: RuntimeProfileConfig;
  port: number;
  sendIntents: SendIntentService;
}

/** Builds the broadcast orchestrator with its follow-up tick, the funnel engine and the operational harness tools. */
export function wireBroadcastAndFunnel(deps: WireBroadcastAndFunnelDeps) {
  const {
    memoryStore, meteredProvider, moderatorAgent, capabilities, brandId, metaClient, linkPreviewResolver,
    verification, voiceSynthesizer, transportMode, outboundGate, sse, deferredServices, statusService,
    runtimeProfile, port, sendIntents
  } = deps;
  // Initialize Smart Broadcast Orchestrator
  const broadcastStore = memoryStore.getBroadcastStore();
  const broadcastOrchestrator = new BroadcastOrchestrator({
    store: broadcastStore,
    memoryStore,
    composer: new BroadcastComposer({
      provider: meteredProvider('broadcast'),
      brandName: moderatorAgent.getPersona().name,
      brandContext: async (goal) => {
        const result = await capabilities.knowledge.retrieve({brandId: brandId || 'default', question: goal, limit: 5});
        return result.evidence.filter(item => item.authority === 'official').map(item => item.text);
      },
    }),
    whatsappClient: deps.whatsappClient,
    metaClient,
    resolveLinkPreview: (text) => linkPreviewResolver.resolve(text),
    verification,
    templateStore: memoryStore.getMetaTemplateStore(),
    voiceSynthesizer,
    voiceName: (chatId) => selectVoiceProfile(moderatorAgent.getPersona(), chatId),
    defaultTransport: transportMode,
    outboundGate,
    publish: (event, data) => sse.broadcast(event, data),
  });
  deferredServices.broadcastOrchestrator = broadcastOrchestrator;
  registerBroadcastTools(capabilities.registry, brandId || 'default', {
    store: broadcastStore,
    orchestrator: broadcastOrchestrator,
  });
  registerStatusTools(capabilities.registry, brandId || 'default', { service: statusService });
  const broadcastFollowUpTimer = setInterval(() => {
    void broadcastOrchestrator?.tickFollowUps().catch((err) => logEvent('warn', 'broadcast_followup_tick_failed', { error: describeError(err) }));
  }, 60_000);
  broadcastFollowUpTimer.unref();

  // Initialize Scatter-Gather Funnel Engine (WA-023: only when the profile enables it)
  const funnelEngine = runtimeProfile.funnelEnabled ? createDefaultFunnelEngine({ port }) : undefined;
  const stickerClient = transportMode === 'baileys' ? deps.whatsappClient : undefined;
  registerOperationalHarnessTools(capabilities.registry, brandId || 'default', {
    funnelEngine,
    sendSticker: stickerClient ? (chatId, bytes) => stickerClient.sendSticker(chatId, bytes) : undefined,
    // #498: harness location/contact sends go through the send ledger (FL-064).
    sendLocation: async (chatId, payload) => {
      const result = await sendIntents.sendLocation({
        sourceKind: 'mcp', sourceId: `harness-location:${crypto.randomUUID()}`, sourceRevision: 1,
        actionKind: 'location', chatId, text: renderLocationSummary(payload), location: payload, policyRevision: 1,
      });
      if (!['accepted', 'delivered', 'read'].includes(result.intent.state)) {
        throw new Error(`Location send did not complete: ${result.intent.state}`);
      }
      return result;
    },
    sendContact: async (chatId, payload) => {
      const result = await sendIntents.sendContact({
        sourceKind: 'mcp', sourceId: `harness-contact:${crypto.randomUUID()}`, sourceRevision: 1,
        actionKind: 'contact', chatId, text: renderContactSummary(payload), contact: payload, policyRevision: 1,
      });
      if (!['accepted', 'delivered', 'read'].includes(result.intent.state)) {
        throw new Error(`Contact send did not complete: ${result.intent.state}`);
      }
      return result;
    },
  });
  // #622: moderator share tools select configured sources by id only.
  registerShareableSourceTools(capabilities.registry, brandId || 'default', {
    listSources: () => shareSourceMetadata(moderatorAgent.getPersona()),
    sendShare: async (chatId, selection) => {
      const payload = resolveSharePayload(moderatorAgent.getPersona(), selection);
      if (!payload) throw new Error(`Configured share source ${selection.sourceId} is unavailable`);
      const sourceId = `${chatId}:harness:share:${selection.sourceId}:${crypto.randomUUID()}`;
      const result = 'location' in payload
        ? await sendIntents.sendLocation({
          sourceKind: 'mcp', sourceId, sourceRevision: 1, actionKind: 'location', chatId,
          text: renderLocationSummary(payload.location), location: payload.location, policyRevision: 1,
        })
        : await sendIntents.sendContact({
          sourceKind: 'mcp', sourceId, sourceRevision: 1, actionKind: 'contact', chatId,
          text: renderContactSummary(payload.contact), contact: payload.contact, policyRevision: 1,
        });
      if (!['accepted', 'delivered', 'read'].includes(result.intent.state)) {
        throw new Error(`Share send did not complete: ${result.intent.state}`);
      }
      return result;
    },
  });
  registerContextHarnessTools(capabilities.registry, brandId || 'default', {
    memoryStore,
  });
  return { broadcastStore, funnelEngine, broadcastOrchestrator, broadcastFollowUpTimer };
}
