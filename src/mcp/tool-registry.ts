import type { OutboundMetaTierInput } from '../domain/outbound-budget';
import type { AccountRegistry } from '../accounts/account-registry';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type { TtsProvider } from '../ai/providers/speech';
import type { VoiceSampleStore } from '../ai/voice-sample-store';
import type { VoiceDonorVerifierSlot } from '../ai/voice-donor-roster';
import type { VoiceDesignPlan } from '../ai/voice-design-planner';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { StatusService } from '../agent/status-service';
import type { CapabilityEngine } from '../agent/capabilities-api';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import type { DualMemoryManager } from '../domain/learning-memory';
import type { MemoryStore } from '../domain/memory-store';
import type { DossierReextractionService } from '../domain/dossier-reextract';
import type { ReflectionEngine } from '../ai/reflection-engine';
import type { ReflectionWorker } from '../agent/reflection-worker';
import type { FlywheelApplyService } from '../flywheel/apply';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import type { RsiCycleOrchestrator } from '../ai/rsi-loop';
import type { RsiLedger } from '../domain/rsi-ledger';
import type { JepaWorldModel } from '../ai/jepa-world-model';
import type { SendIntentService } from '../domain/send-intent-service';
import type { HistoryBackfillService } from '../domain/history-backfill';
import type { FableFunnelEngine } from '../funnel';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import type { MediaRetrievalService } from '../agent/media-retrieval';
import type { AiTrafficRadar } from '../server/ai-traffic-radar';
import type { SSEBroadcaster } from '../server/sse';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { LabelSyncService } from '../crm/label-sync-service';
import type { OwnerAgenda } from '../agenda/owner-agenda';
import type { McpClientManager } from './client-manager';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import { isRecord } from './records';

export type McpToolTransport = Pick<WhatsAppSocketClient, 'getState' | 'sendMessage' | 'sendReaction'>
  & Partial<Pick<WhatsAppSocketClient, 'canonicalizeJid' | 'start' | 'disconnect' | 'getPairingQrText' | 'sendSticker' | 'sendVoiceNote' | 'sendRichMedia' | 'verifyOnWhatsApp' | 'sendPoll' | 'getGroupMetadata' | 'getGroupInviteCode' | 'revokeGroupInvite' | 'selfJids' | 'createGroup' | 'updateGroupParticipants' | 'updateGroupSubject' | 'updateGroupDescription' | 'updateGroupPicture' | 'setGroupAnnouncement' | 'setGroupLocked' | 'setGroupMemberAddMode' | 'setGroupJoinApprovalMode' | 'setGroupEphemeral' | 'leaveGroup' | 'listGroupJoinRequests' | 'updateGroupJoinRequests' | 'sendLocation' | 'sendContact' | 'sendLiveLocation'>>;

/** #246: what tools see of the transport. Sends go through ctx.getDelivery() and the send ledger. */
export type McpToolConnection = Pick<WhatsAppSocketClient, 'getState'>
  & Partial<Pick<WhatsAppSocketClient, 'canonicalizeJid' | 'start' | 'disconnect' | 'getEgressProxyStatus' | 'getPairingQrText'>>;

export interface McpToolContext {
  memoryStore: MemoryStore;
  whatsappClient: McpToolConnection;
  moderatorAgent: ModeratorAgent;
  getDelivery: () => SendIntentService;
  audioTranscriber?: AudioTranscriber;
  /** #258 slice 3: the TTS capability slot. */
  voiceSynthesizer?: TtsProvider;
  /** #258 slice 14: encrypted voice-sample store for retention/re-clone. */
  voiceSampleStore?: VoiceSampleStore;
  /** ADR-0003: roster check for donor voices linked to a team member. */
  voiceDonorVerifier?: VoiceDonorVerifierSlot;
  voiceDesignPlanner?: (brief: string) => Promise<VoiceDesignPlan>;
  funnelEngine?: Pick<FableFunnelEngine, 'dispatch'> & Partial<Pick<FableFunnelEngine, 'registry' | 'getCircuitBreakerStats' | 'resetCircuitBreaker'>>;
  mcpClientManager?: McpClientManager;
  usageLedger?: AiUsageLedger;
  /** #215: the workspace AI budgets apply to; the same id moderator admission uses. */
  budgetWorkspaceId?: string;
  trafficRadar?: AiTrafficRadar;
  dualMemoryManager?: DualMemoryManager;
  reflectionWorker?: ReflectionWorker;
  /** #458: live flywheel judge state for the Evolution gaps read tool. */
  flywheelStore?: FlywheelStore;
  flywheelBrandId?: string;
  /** #458 slice 2: owner-gated apply service for the flywheel apply/revert tools. */
  flywheelApply?: FlywheelApplyService;
  reflectionEngine?: ReflectionEngine;
  rsiLedger?: RsiLedger;
  rsiOrchestrator?: RsiCycleOrchestrator;
  jepaWorldModel?: JepaWorldModel;
  broadcastOrchestrator?: BroadcastOrchestrator;
  /** #501: group metadata + invite lifecycle; absent on Meta Cloud (no group admin there). */
  groupAdmin?: GroupAdminService;
  statusService?: StatusService;
  ownerAgenda?: OwnerAgenda;
  ceoSettings?: CeoExecutiveSettingsStore;
  capabilities?: CapabilityEngine;
  diagnostics?: DiagnosticsCore;
  /** #579: lazy media retrieval behind whatsapp_download_media. */
  mediaRetrieval?: MediaRetrievalService;
  sse?: Pick<SSEBroadcaster, 'broadcast'>;
  /** #625: shared dossier re-extraction service; tools fall back to a one-shot instance. */
  dossierReextraction?: Pick<DossierReextractionService, 'requestReextraction' | 'flush'>;
  /** #580: composed older-history fetch service; absent in read-only runtimes. */
  historyBackfill?: HistoryBackfillService;
  transportMode?: 'baileys' | 'meta-cloud';
  /** #719: the number whose outbound health the tools report; Baileys when absent. */
  outboundAccount?: () => { accountKey: string; metaTier?: OutboundMetaTierInput };
  /** #217: the shared account registry, when configured. */
  accountRegistry?: AccountRegistry;
  /** #217: the registered account this process runs as, when bound. */
  accountId?: string;
  /** #582: verified identity components for contact retrieval; meta-cloud runtimes only. */
  contactDirectory?: Pick<ContactIdentityDirectory, 'componentAliases' | 'resolve'>;
  brandId?: string;
  /** #502: two-way label/tag sync; absent on transports with no label surface. */
  labelSync?: Pick<LabelSyncService, 'reconcile' | 'status'>;
  runtimeProfile?: string;
  capabilityMatrix?: Array<{ capability: string; enabled: boolean; reason: string }>;
  dataDir?: string;
  readOnly?: boolean;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly?: boolean;
  annotations?: McpToolAnnotations;
  handler: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<unknown>;
}

export function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
}

export function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredString(value, field);
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

export function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`);
  return value;
}

export function optionalRecord(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`${field} must be a JSON object`);
  return value;
}

export function requireService<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`${label} is not configured in this runtime`);
  }
  return value;
}

export function resolveBrandId(value: unknown): string {
  const brandId = optionalString(value, 'brandId')?.trim() || 'default';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(brandId)) {
    throw new Error('brandId must be 1-64 alphanumeric, underscore, or hyphen characters');
  }
  return brandId;
}

export async function canonicalizeChatId(ctx: McpToolContext, chatId: string): Promise<string> {
  if (ctx.whatsappClient.canonicalizeJid) {
    return ctx.whatsappClient.canonicalizeJid(chatId);
  }
  return chatId;
}

export function jsonContent(payload: unknown) {
  return {
    content: [{
      type: 'text' as const,
      text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    }]
  };
}
