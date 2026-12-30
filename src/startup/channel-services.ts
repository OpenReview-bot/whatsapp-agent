import type { CapabilityEngine } from '../agent/capabilities-api';
import { ProactiveEngagementScheduler, type ProactiveTemplateIntentCommand } from '../agent/proactive-scheduler';
import type { ProactiveIntelligenceStore } from '../agent/proactive-intelligence-store';
import { createDefaultProactiveEligibility } from '../agent/proactive-detectors';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { SSEBroadcaster } from '../server/sse';
import type { CatalogEmission, CatalogSource } from '../domain/event-catalog';
import { CallHandler } from '../agent/call-handler';
import { GroupAdminService } from '../agent/group-admin-service';
import { CALL_FALLBACK_DEFAULT_COOLDOWN_MINUTES, CALL_FALLBACK_DEFAULT_TEXT } from '../domain/assistant-settings';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { StatusService } from '../agent/status-service';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { RuntimeProfileConfig } from '../runtime-profile';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';

/** Values wireChannelServices reads from createFableWhatsAppAgent. */
export interface WireChannelServicesDeps {
  whatsappClient: WhatsAppSocketClient | undefined;
  deferredServices: { sendIntents?: SendIntentService | undefined; broadcastOrchestrator?: BroadcastOrchestrator | undefined; callHandler?: CallHandler | undefined; groupAdmin?: GroupAdminService | undefined; outboundGate?: OutboundGate | undefined; verification?: WhatsAppVerificationService | undefined; statusService?: StatusService | undefined; labelSync?: LabelSyncService | undefined; chatwootBridge?: ChatwootBridge | undefined; };
  memoryStore: MemoryStore;
  moderatorAgent: ModeratorAgent;
  sendIntents: SendIntentService;
  sse: SSEBroadcaster;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  options: FableWhatsAppAgentOptions;
  learningBrandId: string;
  proactiveIntelligenceStore: ProactiveIntelligenceStore;
  runtimeProfile: RuntimeProfileConfig;
  metaClient: MetaCloudApi | undefined;
  recipientDirectory: ContactIdentityDirectory | undefined;
  brandId: string | undefined;
  proactiveScheduler: ProactiveEngagementScheduler | undefined;
  capabilities: CapabilityEngine;
}

/** Builds call handling, group administration and the proactive engagement scheduler. */
export function wireChannelServices(deps: WireChannelServicesDeps) {
  const {
    deferredServices, memoryStore, moderatorAgent, sendIntents, sse, emitCatalog, options, learningBrandId,
    proactiveIntelligenceStore, runtimeProfile, metaClient, recipientDirectory, brandId, capabilities
  } = deps;
  // #500: call handling composes the call log, the send ledger, and the
  // transport's reject. Baileys-only: Meta Cloud exposes no call events
  // (see the call-handling capability row), so no handler exists there.
  if (deps.whatsappClient) {
    const client = deps.whatsappClient;
    deferredServices.callHandler = new CallHandler({
      callLog: memoryStore.getCallLogStore(),
      settings: () => {
        const persona = moderatorAgent.getPersona();
        return {
          autoReject: persona.callAutoReject === true,
          fallbackText: persona.callFallbackText ?? CALL_FALLBACK_DEFAULT_TEXT,
          fallbackCooldownMinutes: persona.callFallbackCooldownMinutes ?? CALL_FALLBACK_DEFAULT_COOLDOWN_MINUTES,
          fallbackMode: persona.callFallbackMode ?? 'text',
          fallbackVoiceText: persona.callFallbackVoiceText ?? '',
        };
      },
      policyRevision: () => moderatorAgent.getPolicy().version,
      rejectCall: (callId, callFrom) => client.rejectCall(callId, callFrom),
      sendFallbackText: (input) => sendIntents.sendText(input),
      // #1057: the voice-note fallback rides the same ledger; an unprepared note is withdrawn for the text.
      sendFallbackVoice: (input) => sendIntents.sendVoice(input),
      withdrawFallbackVoice: (intentId) => memoryStore.getSendLedger().supersede(intentId, 'call_voice_fallback_text') !== undefined,
      sendFailureReason: (intentId) => memoryStore.getSendLedger().getEvents(intentId).at(-1)?.reason,
      timeline: {
        save: (message) => memoryStore.addCallTimelineMessage(message),
        updateText: (chatId, messageId, text) => memoryStore.updateCallTimelineText(chatId, messageId, text),
      },
      publish: (event, data) => sse.broadcast(event, data),
      // #492: call.received rides the catalog — one emission fans out to
      // webhook endpoints and SSE parity under the catalog name.
      onCallReceived: (record) => emitCatalog({
        event: 'call.received',
        data: { chatId: record.chatId, callId: record.callId, isVideo: record.isVideo, status: record.status },
      }, 'baileys'),
    });
  }

  // #501 slice 1: group metadata + invite lifecycle. Baileys-only like call
  // handling — Meta Cloud has no group administration (group-admin capability
  // row), so no service exists there and the surfaces say so honestly.
  const groupAdmin = deps.whatsappClient
    ? new GroupAdminService({
        transport: deps.whatsappClient,
        store: memoryStore.getGroupStore(),
        sendInviteText: (input) => sendIntents.sendText(input),
        isOptedOut: (chatId) => memoryStore.getBroadcastStore().isOptedOut(chatId),
        policyRevision: () => moderatorAgent.getPolicy().version,
        emitCatalog: (emission) => emitCatalog(emission, 'baileys'),
      })
    : undefined;
  deferredServices.groupAdmin = groupAdmin;

  const resolvedProactiveEligibility = options.proactiveEligibility ?? (
    process.env.AGENT_PROACTIVE_AUTOPILOT_ENABLED === '1'
      ? createDefaultProactiveEligibility({
          brandId: learningBrandId,
          intelligenceStore: proactiveIntelligenceStore,
          getContactMeta: (contactId) => {
            const chat = memoryStore.getChat(contactId);
            if (!chat) return null;
            return {
              contactJid: chat.id,
              optedInAtMs: chat.lastTimestamp ?? undefined,
              templateApproved: false,
            };
          },
        })
      : undefined
  );

  // Proactive delivery is opt-in at runtime: a trusted source must provide live
  // consent, template approval and workflow relevance for every actual send.
  if (runtimeProfile.proactiveEnabled && metaClient && recipientDirectory && brandId && resolvedProactiveEligibility) {
    deps.proactiveScheduler = new ProactiveEngagementScheduler({
      store: capabilities.followups,
      eligibility: resolvedProactiveEligibility,
      sender: {
        submit: async (command: ProactiveTemplateIntentCommand) => {
          const trigger = capabilities.followups.get(command.triggerId);
          const alias = recipientDirectory.resolve({ brandId, jid: command.contactJid });
          if (!trigger || trigger.status !== 'attempting' ||
              command.brandId !== brandId || trigger.brandId !== brandId ||
              trigger.contactId !== command.contactId ||
              trigger.sourceWorkflowId !== command.sourceWorkflowId ||
              trigger.consentRef !== command.consentRef ||
              trigger.templateRef !== command.templateRef ||
              !alias || alias.kind !== 'direct' || alias.contactId !== trigger.contactId ||
              command.sourceId !== `a08:${trigger.triggerId}` ||
              command.template.name !== trigger.templateRef) {
            throw new Error('Proactive trigger or recipient does not match trusted identity');
          }
          const result = await sendIntents.sendTemplate({
            sourceKind: 'autopilot',
            sourceId: command.sourceId,
            sourceRevision: command.sourceRevision,
            actionKind: 'template',
            chatId: alias.jid,
            text: '',
            policyRevision: moderatorAgent.getPolicy().version,
            expiresAt: command.expiresAtMs,
            template: command.template,
            templateEligibility: {
              consentRef: command.consentRef,
              optedInAtMs: command.optedInAtMs,
              sourceWorkflowId: command.sourceWorkflowId,
              relevanceVerifiedAtMs: command.relevanceVerifiedAtMs,
              quietHours: command.quietHours
            }
          });
          return {
            intentId: result.intent.id,
            state: result.intent.state,
            providerMessageId: result.intent.nativeMessageId
          };
        },
        lookup: async (identity) => {
          if (identity.brandId !== brandId) return undefined;
          const saved = memoryStore.getSendLedger().getBySource({
            sourceKind: identity.sourceKind,
            sourceId: identity.sourceId,
            sourceRevision: identity.sourceRevision,
            actionKind: 'template'
          });
          return saved ? {
            intentId: saved.id,
            state: saved.state,
            providerMessageId: saved.nativeMessageId
          } : undefined;
        }
      }
    });
  }
  return { groupAdmin };
}
