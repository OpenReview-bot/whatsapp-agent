import { OwnerAgenda } from '../agenda/owner-agenda';
import { isRecord } from './sqlite-values';
import { isInteractiveSelection, isNativeChoiceReceipt } from './interactive-message';
import { validateContactCardPayload, validateLiveLocationPayload, validateLocationPayload } from './location-contact-message';
import { parseShareSelection } from './shareable-sources';
import { EXECUTIVE_DRAFT_PURPOSES, type ClaimBackfillRunRecord, type ClaimGateTrace } from './types';
import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addColumnIfMissing, readSchemaVersions, runMigrations, type SchemaVersion } from '../persistence/sqlite/migrations';
import { TransportHealthStore } from '../transport/transport-health-store';
import { SendLedger } from './send-ledger';
import { OutboundBudgetStore } from './outbound-budget';
import { FastDecisionStore } from '../ai/fast-decision/observation-store';
import { DecisionEnvelopeStore } from '../ai/decision-envelope';
import { AiUsageLedger } from '../ai/usage-ledger';
import { BudgetPolicyStore } from '../ai/budget-policy-store';
import { WebhookArchiveStore } from './webhook-archive';
import { FoldRepository } from './fold-repository';
import { EntityGraphStore } from './entity-graph';
import { PredictiveScoreStore } from '../sales/predictive-scorer';
import { IntegrationDraftStore } from '../integrations/manifest-drafts';
import { IntegrationLifecycleStore } from '../integrations/integration-lifecycle';
import { EnterpriseMemoryStore } from './enterprise-memory';
import { AspectMemoryStore } from './aspect-memory';
import { ExperienceEvolutionLedger } from './experience-ledger';
import { MetadataChangeLogBus } from '../agent/mcl-pipeline';
import { InboundJobLedger, type InboundJob, type InboundMessageOptions } from './inbound-job-ledger';
import { BroadcastStore } from './broadcast-store';
import { StatusStore } from './status-store';
import { MetaTemplateStore } from './meta-template-lifecycle';
import { CrmStore } from '../crm/crm-store';
import { ChatwootStore } from '../integrations/chatwoot/chatwoot-store';
import { IdempotencyReceiptStore } from './idempotency-receipts';
import { CallLogStore } from './call-log-store';
import { GroupStore } from './group-store';
import { DraftOutcomeStore, ensureDraftOutcomesSchema } from './draft-outcomes';
import { MediaCache } from './media-cache';
import { MEDIA_CAPS, mediaAffordance, type MediaDescriptor } from './media-descriptor';
import { MediaDescriptorStore, createMediaDescriptorTable } from './media-descriptor-store';
import { WhatsAppVerificationStore } from './whatsapp-verification-store';
import { PollStore } from './poll-store';
import { toPollSnapshot, validatePollPayload } from './poll-message';
import { scrubCredentials } from './learning-memory';
import {
  buildFtsMatch,
  clampContextCount,
  decodeSearchCursor,
  encodeSearchCursor,
  MessageSearchError,
  messageSearchBody,
  normalizeSearchFilters,
  resolveMessageAnchor,
  shapeMessageHit,
  type MessageContextResult,
  type MessageSearchFilters,
  type MessageSearchPage,
  type ResolvedMessageRow,
} from './message-search';
import { validateReadOnlySql } from './sql-guardrail';
import {
  buildChatExcerpt,
  buildChatSearchText,
  chatNameSortKey,
  chatSearchPattern,
  decodeChatListCursor,
  encodeChatListCursor,
  resolveChatListLimit,
} from './chat-list-query';
import type {
  AgentDraft,
  ExecutiveDraftOrigin,
  AgentMode,
  ChatListFilter,
  ChatListItem,
  ChatListPage,
  ChatMessage,
  ChatSummary,
  ContactDossier,
  ContactStage,
  DossierFactProvenance,
  DossierFactRecord,
  ConversationLifecycleEvent,
  ConversationLifecycleEventKind,
  ConversationMetrics,
  ConversationStatus,
  GroupPolicy,
  SenderChatActivity,
  SenderNameEvidence,
  HistoryCoverage,
  HistoryCoverageRollup,
  MessageIngestProvenance
, DecisionRuleTrace, PromptStamp } from './types';
import { GROUP_POLICIES } from './types';
import {
  aggregateDurations,
  canTransitionConversation,
  isValidAssignee,
  mostAttentiveStatus,
  parseConversationStatus
} from './conversation-lifecycle';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { openDatabase } from '../persistence/sqlite/datastore';
import { DATA_DIRECTORIES, dataFilePath } from '../persistence/sqlite/data-files';
import type { ResolvedRetentionPolicy } from '../persistence/retention-policy';
import {
  collectStorageSizes,
  runRetentionSweep as runRetentionSweepOnDb,
  type RetentionSweepOptions,
  type RetentionSweepReport,
  type StorageSizes,
} from '../persistence/retention-sweep';

/** #504: owner live-share control state; the anchor message carries the pin. */
export interface LiveShareSession {
  id: string;
  chatId: string;
  anchorMessageId?: string;
  state: 'active' | 'ended';
  caption?: string;
  durationSeconds: number;
  startedAt: number;
  expiresAt: number;
  endedAt?: number;
  endReason?: 'owner' | 'expired' | 'inactive' | 'superseded';
  /** Last wire sequence sent (or consumed by an uncertain send). */
  lastSequence: number;
  /** Last accepted client sequence: replays at or below it drop as stale. */
  lastClientSequence: number;
  lastLatitude: number;
  lastLongitude: number;
  /** Position of the last wire send: the moved-enough baseline. */
  lastSentLatitude: number;
  lastSentLongitude: number;
  lastSentAt: number;
  /** Last client update time, sent or coalesced: the inactivity clock. */
  lastUpdateAt: number;
  sourceKind: 'ui' | 'mcp';
  sourceId: string;
  createdAt: number;
  updatedAt: number;
}

function createLiveShareSessionsTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS live_share_sessions (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      anchor_message_id TEXT,
      state TEXT NOT NULL,
      caption TEXT,
      duration_seconds INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_reason TEXT,
      last_sequence INTEGER NOT NULL,
      last_client_sequence INTEGER NOT NULL,
      last_latitude REAL NOT NULL,
      last_longitude REAL NOT NULL,
      last_sent_latitude REAL NOT NULL,
      last_sent_longitude REAL NOT NULL,
      last_sent_at INTEGER NOT NULL,
      last_update_at INTEGER NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_live_share_sessions_chat ON live_share_sessions(chat_id, state);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_live_share_sessions_due ON live_share_sessions(state, expires_at);`);
}

const STATUS_RANK: Record<NonNullable<ChatMessage['status']>, number> = {
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3
};

function advancedStatus(current: ChatMessage['status'], next: ChatMessage['status']): ChatMessage['status'] {
  if (!current) return next;
  if (!next) return current;
  return STATUS_RANK[current] >= STATUS_RANK[next] ? current : next;
}



function sqliteRow(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  throw new TypeError('Invalid SQLite row');
}

const invalidColumn = (column: string): never => {
  throw new TypeError(`Invalid SQLite column: ${column}`);
};

function textColumn(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  return typeof value === 'string' ? value : invalidColumn(column);
}

const numberColumn = (row: Record<string, unknown>, column: string): number => {
  const value = row[column];
  return typeof value === 'number' && Number.isFinite(value) ? value : invalidColumn(column);
};

function optionalText(row: Record<string, unknown>, column: string): string | undefined {
  return row[column] === null ? undefined : textColumn(row, column);
}

function optionalNumber(row: Record<string, unknown>, column: string): number | undefined {
  return row[column] === null ? undefined : numberColumn(row, column);
}

function enumColumn<T extends string>(row: Record<string, unknown>, column: string, ...allowed: T[]): T {
  return allowed.find((value) => value === row[column]) ?? invalidColumn(column);
}

function parseJson(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item: unknown): item is string => typeof item === 'string')
    ? value
    : undefined;
}

function isQuotedMessage(value: unknown): value is NonNullable<ChatMessage['quotedMessage']> {
  if (!isRecord(value)) return false;
  const { id, sender, senderName, text, type } = value;
  return typeof id === 'string' && typeof sender === 'string' && typeof text === 'string'
    && (senderName === undefined || typeof senderName === 'string')
    && (type === undefined || typeof type === 'string');
}

function isPendingToolCall(value: unknown): value is NonNullable<AgentDraft['toolCall']> {
  if (!isRecord(value)) return false;
  const { namespacedName, serverName, toolName, args, risk, reason, proposedFollowUp, plannerBrandId, plannerWorkflowId, plannerScope } = value;
  return typeof namespacedName === 'string' && typeof serverName === 'string' && typeof toolName === 'string'
    && isRecord(args) && (risk === 'readOnly' || risk === 'mutating')
    && (reason === undefined || typeof reason === 'string')
    && (proposedFollowUp === undefined || typeof proposedFollowUp === 'string')
    && (plannerBrandId === undefined || typeof plannerBrandId === 'string')
    && (plannerWorkflowId === undefined || typeof plannerWorkflowId === 'string')
    && (plannerScope === undefined || typeof plannerScope === 'string');
}

const PHONE_JID_SERVERS = new Set(['s.whatsapp.net', 'c.us']);

/** `+<digits>` for a phone-number chat id. A @lid, group or other id holds no phone number. */
function phoneFromChatId(chatId: string): string | undefined {
  const [user, server] = chatId.split('@');
  return server && PHONE_JID_SERVERS.has(server) && user && /^\d+$/.test(user) ? `+${user}` : undefined;
}

/**
 * The stored phone of a chat, without the internal number of a @lid or group id that
 * earlier versions saved as the phone. A real number learned for such a chat is kept.
 */
function chatPhone(chatId: string, stored: string | undefined): string | undefined {
  if (!stored) return undefined;
  const [user, server] = chatId.split('@');
  if (server && !PHONE_JID_SERVERS.has(server) && user && stored.replace(/\D/g, '') === user.replace(/\D/g, '')) return undefined;
  return stored;
}

function decodeLegacyChat(value: unknown): ChatSummary | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim() || typeof value.name !== 'string') return undefined;
  const { unreadCount, lastTimestamp, isGroup, agentMode, phoneNumber, lastMessage, avatarUrl } = value;
  if (unreadCount !== null && unreadCount !== undefined && (typeof unreadCount !== 'number' || !Number.isSafeInteger(unreadCount) || unreadCount < 0)) return undefined;
  if (lastTimestamp !== null && lastTimestamp !== undefined && (typeof lastTimestamp !== 'number' || !Number.isFinite(lastTimestamp))) return undefined;
  if (isGroup !== null && isGroup !== undefined && typeof isGroup !== 'boolean') return undefined;
  if (agentMode !== null && agentMode !== undefined && agentMode !== 'autopilot' && agentMode !== 'copilot' && agentMode !== 'human') return undefined;
  if (phoneNumber !== null && phoneNumber !== undefined && typeof phoneNumber !== 'string') return undefined;
  if (lastMessage !== null && lastMessage !== undefined && typeof lastMessage !== 'string') return undefined;
  if (avatarUrl !== null && avatarUrl !== undefined && typeof avatarUrl !== 'string') return undefined;
  return {
    id: value.id,
    name: value.name,
    unreadCount: unreadCount ?? 0,
    lastTimestamp: lastTimestamp ?? undefined,
    isGroup: isGroup ?? false,
    agentMode: agentMode ?? 'autopilot',
    phoneNumber: chatPhone(value.id, phoneNumber ?? undefined),
    lastMessage: lastMessage ?? undefined,
    avatarUrl: avatarUrl ?? undefined
  };
}

function decodeChat(value: unknown): ChatSummary {
  const row = sqliteRow(value);
  return {
    id: textColumn(row, 'id'),
    name: textColumn(row, 'name'),
    phoneNumber: chatPhone(textColumn(row, 'id'), optionalText(row, 'phone_number')),
    unreadCount: optionalNumber(row, 'unread_count') ?? 0,
    lastMessage: optionalText(row, 'last_message'),
    lastTimestamp: optionalNumber(row, 'last_timestamp'),
    isGroup: Boolean(optionalNumber(row, 'is_group')),
    agentMode: row.agent_mode === null ? 'autopilot' : enumColumn(row, 'agent_mode', 'autopilot', 'copilot', 'human'),
    avatarUrl: optionalText(row, 'avatar_url'),
    // An unreadable stored value falls back to the quietest default rather than to every message.
    groupPolicy: row.group_policy === null || row.group_policy === undefined
      ? undefined
      : GROUP_POLICIES.find((policy) => policy === row.group_policy) ?? 'mentions_only',
    // #419: an unreadable stored status falls back to open so the conversation stays visible
    // as needing attention instead of silently disappearing from the cockpit filters.
    conversationStatus: parseConversationStatus(row.conversation_status) ?? 'open',
    assignee: optionalText(row, 'assignee'),
    statusChangedAt: optionalNumber(row, 'status_changed_at'),
    resolvedAt: optionalNumber(row, 'resolved_at'),
    reopenedAt: optionalNumber(row, 'reopened_at'),
    reopenCount: optionalNumber(row, 'reopen_count') ?? 0,
    lifecycleVersion: optionalNumber(row, 'lifecycle_version') ?? 0,
    firstInboundAt: optionalNumber(row, 'first_inbound_at'),
    firstResponseAt: optionalNumber(row, 'first_response_at'),
    firstResponseKind: row.first_response_kind === 'human' || row.first_response_kind === 'agent' || row.first_response_kind === 'unknown'
      ? row.first_response_kind
      : undefined,
    firstHumanResponseAt: optionalNumber(row, 'first_human_response_at')
  };
}

function decodeLifecycleEvent(value: unknown): ConversationLifecycleEvent {
  const row = sqliteRow(value);
  const actor = row.actor;
  return {
    id: textColumn(row, 'id'),
    chatId: textColumn(row, 'chat_id'),
    kind: enumColumn(row, 'kind', 'status_changed', 'reopened', 'assigned', 'unassigned', 'first_inbound', 'first_response', 'first_human_response'),
    fromStatus: parseConversationStatus(row.from_status),
    toStatus: parseConversationStatus(row.to_status),
    assignee: optionalText(row, 'assignee'),
    actor: actor === 'owner' || actor === 'inbound' || actor === 'agent' || actor === 'helpdesk' ? actor : 'system',
    createdAt: numberColumn(row, 'created_at')
  };
}

function minDefined(...values: Array<number | undefined>): number | null {
  const defined = values.filter((v): v is number => v !== undefined);
  return defined.length > 0 ? Math.min(...defined) : null;
}

function maxDefined(...values: Array<number | undefined>): number | null {
  const defined = values.filter((v): v is number => v !== undefined);
  return defined.length > 0 ? Math.max(...defined) : null;
}

export type SetConversationStatusResult =
  | { ok: true; chat: ChatSummary; changed: boolean; reopened: boolean }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'invalid_transition'; from: ConversationStatus; to: ConversationStatus };

export type AssignConversationResult =
  | { ok: true; chat: ChatSummary; changed: boolean }
  | { ok: false; reason: 'not_found' | 'invalid_assignee' };

/** #495: one audit row per applied edit/delete; prior text lives here only, never in model context. */
export interface MessageEditRecord {
  id: string;
  chatId: string;
  messageId: string;
  kind: 'edit' | 'delete';
  previousText: string;
  newText?: string;
  actor?: string;
  editedAt: number;
  createdAt: number;
}

export interface MessageCorrectionResult {
  applied: boolean;
  /** True when the original is unknown yet and the correction waits in the bounded buffer. */
  buffered?: boolean;
  message?: ChatMessage;
  previousText?: string;
}

interface PendingCorrection {
  kind: 'edit' | 'delete';
  text?: string;
  at: number;
  actor?: string;
  fromMe?: boolean;
}

/** Chat-list preview for a tombstoned latest message; carries no retracted content. */
export const DELETED_MESSAGE_PREVIEW = '🚫 [رسالة محذوفة]';

function supportsNativeChoice(message: Pick<ChatMessage, 'chatId' | 'sender' | 'isFromMe' | 'type' | 'replyToId'>): boolean {
  return !message.isFromMe && message.type === 'text' && Boolean(message.replyToId)
    && message.chatId === message.sender && /^\d{5,20}@s\.whatsapp\.net$/.test(message.chatId);
}

function decodeLiveShareSession(value: unknown): LiveShareSession {
  const row = sqliteRow(value);
  const state = textColumn(row, 'state');
  const endReason = optionalText(row, 'end_reason');
  const sourceKind = textColumn(row, 'source_kind');
  if (state !== 'active' && state !== 'ended') throw new Error('Invalid live share session state');
  if (endReason !== undefined && endReason !== 'owner' && endReason !== 'expired' && endReason !== 'inactive' && endReason !== 'superseded') {
    throw new Error('Invalid live share end reason');
  }
  if (sourceKind !== 'ui' && sourceKind !== 'mcp') throw new Error('Invalid live share source kind');
  const endedAt = row.ended_at === null ? undefined : numberColumn(row, 'ended_at');
  return {
    id: textColumn(row, 'id'),
    chatId: textColumn(row, 'chat_id'),
    ...(optionalText(row, 'anchor_message_id') ? { anchorMessageId: optionalText(row, 'anchor_message_id') } : {}),
    state,
    ...(optionalText(row, 'caption') ? { caption: optionalText(row, 'caption') } : {}),
    durationSeconds: numberColumn(row, 'duration_seconds'),
    startedAt: numberColumn(row, 'started_at'),
    expiresAt: numberColumn(row, 'expires_at'),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(endReason ? { endReason } : {}),
    lastSequence: numberColumn(row, 'last_sequence'),
    lastClientSequence: numberColumn(row, 'last_client_sequence'),
    lastLatitude: numberColumn(row, 'last_latitude'),
    lastLongitude: numberColumn(row, 'last_longitude'),
    lastSentLatitude: numberColumn(row, 'last_sent_latitude'),
    lastSentLongitude: numberColumn(row, 'last_sent_longitude'),
    lastSentAt: numberColumn(row, 'last_sent_at'),
    lastUpdateAt: numberColumn(row, 'last_update_at'),
    sourceKind,
    sourceId: textColumn(row, 'source_id'),
    createdAt: numberColumn(row, 'created_at'),
    updatedAt: numberColumn(row, 'updated_at'),
  };
}

function decodeMessage(value: unknown): ChatMessage {
  const row = sqliteRow(value);
  const quote = parseJson(optionalText(row, 'quoted_json'));
  const choice = parseJson(optionalText(row, 'native_choice_json'));
  const message: ChatMessage = {
    id: textColumn(row, 'id'),
    chatId: textColumn(row, 'chat_id'),
    sender: textColumn(row, 'sender'),
    senderName: optionalText(row, 'sender_name'),
    text: textColumn(row, 'text'),
    timestamp: numberColumn(row, 'timestamp'),
    isFromMe: Boolean(numberColumn(row, 'is_from_me')),
    type: row.type === null ? 'text' : enumColumn(row, 'type', 'text', 'audio', 'image', 'video', 'document', 'sticker', 'other', 'call', 'poll', 'location', 'contact', 'live-location'),
    replyToId: optionalText(row, 'reply_to_id'),
    quotedMessage: isQuotedMessage(quote) ? quote : undefined,
    reactions: stringArray(parseJson(optionalText(row, 'reactions_json'))),
    transcription: optionalText(row, 'transcription'),
    mediaKind: row.media_kind === 'voice' || row.media_kind === 'audio' || row.media_kind === 'image' || row.media_kind === 'document'
      || row.media_kind === 'video' || row.media_kind === 'sticker'
      ? row.media_kind : undefined,
    mediaMimetype: optionalText(row, 'media_mimetype'),
    mediaFileName: optionalText(row, 'media_file_name'),
    mediaSizeBytes: typeof row.media_size_bytes === 'number' ? row.media_size_bytes : undefined,
    durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : undefined,
    waveformPresent: typeof row.waveform_present === 'number' ? row.waveform_present === 1 : undefined,
    status: row.status === null ? undefined : enumColumn(row, 'status', 'pending', 'sent', 'delivered', 'read'),
    // #495 (#627): correction state; absent on rows read before that migration ran.
    editedAt: row.edited_at === undefined || row.edited_at === null ? undefined : numberColumn(row, 'edited_at'),
    editCount: row.edit_count === undefined || row.edit_count === null ? undefined : numberColumn(row, 'edit_count'),
    deletedAt: row.deleted_at === undefined || row.deleted_at === null ? undefined : numberColumn(row, 'deleted_at')
  };
  if (isNativeChoiceReceipt(choice) && supportsNativeChoice(message)) message.nativeChoice = choice;
  const provenance = row.provenance;
  if (provenance === 'live' || provenance === 'history' || provenance === 'fetch') {
    message.ingestProvenance = provenance;
  }
  // #622: typed shareable payloads ride beside the summary text; a stored
  // payload that no longer validates is dropped, never surfaced.
  const location = validateLocationPayload(parseJson(optionalText(row, 'location_json')));
  if (location.ok) message.location = location.value;
  const live = validateLiveLocationPayload(parseJson(optionalText(row, 'live_location_json')));
  if (live.ok) message.liveLocation = live.value;
  const storedCards = parseJson(optionalText(row, 'contact_json'));
  if (Array.isArray(storedCards)) {
    const cards = storedCards.flatMap((entry) => {
      const validated = validateContactCardPayload(entry);
      return validated.ok ? [validated.value] : [];
    });
    if (cards.length > 0) {
      message.contact = cards[0];
      if (cards.length > 1) message.sharedContacts = cards;
    }
  }
  return message;
}

function decodeDraftHold(value: unknown): AgentDraft['hold'] {
  if (!isRecord(value) || typeof value.heldAt !== 'number' || typeof value.handoffNote !== 'string') return undefined;
  if (value.kind === 'reply_cap') {
    if ((value.reason !== 'autopilot_reply_cap' && value.reason !== 'autopilot_reply_cap_unavailable') ||
        typeof value.cap !== 'number' || !Number.isInteger(value.cap) || value.cap <= 0 || value.cap > 100 ||
        (value.used !== null && (typeof value.used !== 'number' || !Number.isInteger(value.used) || value.used < value.cap)) ||
        ((value.used === null) !== (value.reason === 'autopilot_reply_cap_unavailable'))) return undefined;
    return { kind: 'reply_cap', reason: value.reason, used: value.used, cap: value.cap, heldAt: value.heldAt, handoffNote: value.handoffNote };
  }
  if (value.kind !== 'automation_standdown') return undefined;
  if (value.reason !== 'automation_already_replied' && value.reason !== 'automation_dispatch_unknown') return undefined;
  if (value.disposition !== 'dispatched' && value.disposition !== 'unknown') return undefined;
  const ruleIds = Array.isArray(value.ruleIds) ? value.ruleIds.filter((id): id is string => typeof id === 'string') : [];
  return { kind: 'automation_standdown', reason: value.reason, disposition: value.disposition, ruleIds, heldAt: value.heldAt, handoffNote: value.handoffNote };
}

function decodeDraft(value: unknown): AgentDraft {
  const row = sqliteRow(value);
  const toolCall = parseJson(optionalText(row, 'tool_call'));
  return {
    id: textColumn(row, 'id'),
    chatId: textColumn(row, 'chat_id'),
    incomingMessageId: textColumn(row, 'incoming_message_id'),
    incomingText: textColumn(row, 'incoming_text'),
    proposedReply: textColumn(row, 'proposed_reply'),
    reasoning: textColumn(row, 'reasoning'),
    confidence: numberColumn(row, 'confidence'),
    status: enumColumn(row, 'status', 'pending', 'approved', 'rejected', 'sent', 'expired'),
    createdAt: numberColumn(row, 'created_at'),
    expiresAt: optionalNumber(row, 'expires_at') ?? undefined,
    hold: decodeDraftHold(parseJson(optionalText(row, 'hold'))),
    toolCall: isPendingToolCall(toolCall) ? toolCall : undefined,
    executive: decodeExecutiveOrigin(parseJson(optionalText(row, 'executive'))),
    claimGate: decodeClaimGate(parseJson(optionalText(row, 'claim_gate'))),
    ruleTrace: decodeRuleTrace(parseJson(optionalText(row, 'rule_trace'))),
    promptStamp: decodePromptStamp(parseJson(optionalText(row, 'prompt_stamp'))),
    intent: optionalText(row, 'intent') ?? undefined,
    gate: decodeDraftGate(parseJson(optionalText(row, 'gate_json'))),
    poll: (() => {
      const validated = validatePollPayload(parseJson(optionalText(row, 'poll_json')));
      return validated.ok ? validated.value : undefined;
    })(),
    shareSelection: parseShareSelection(parseJson(optionalText(row, 'share_selection')))
  };
}

/** #297: a stored gate trace, read back strictly; anything malformed reads as no trace. */
function decodeDraftGate(value: unknown): AgentDraft['gate'] {
  if (!isRecord(value) || typeof value.action !== 'string' || typeof value.reason !== 'string') return undefined;
  const features = isRecord(value.features) ? value.features : undefined;
  const bool = (key: string): boolean | undefined => (features && typeof features[key] === 'boolean' ? features[key] : undefined);
  const num = (key: string): number | undefined => (features && typeof features[key] === 'number' ? features[key] : undefined);
  const str = (key: string): string | undefined => (features && typeof features[key] === 'string' ? features[key] : undefined);
  return {
    action: value.action,
    reason: value.reason,
    matchedRuleId: typeof value.matchedRuleId === 'string' ? value.matchedRuleId : null,
    minConfidence: typeof value.minConfidence === 'number' ? value.minConfidence : undefined,
    agentMode: typeof value.agentMode === 'string' ? value.agentMode : undefined,
    features: features ? {
      model: str('model'),
      claimGateHeld: bool('claimGateHeld'),
      claimGateUnverified: num('claimGateUnverified'),
      checksHeld: bool('checksHeld'),
      groupIntervention: str('groupIntervention'),
      customerStatePresent: bool('customerStatePresent'),
      worldGateDowngraded: bool('worldGateDowngraded'),
      toolDraft: bool('toolDraft'),
      deterministic: bool('deterministic'),
      interactive: bool('interactive'),
      replyChars: num('replyChars')
    } : undefined
  };
}

/** #459: a stored prompt stamp decodes only when every field is well-formed; anything else is no stamp. */
function decodePromptStamp(value: unknown): PromptStamp | undefined {
  if (!isRecord(value) || typeof value.hash !== 'string' || !/^[0-9a-f]{64}$/.test(value.hash)) return undefined;
  if (!Array.isArray(value.layers)) return undefined;
  const layers: PromptStamp['layers'] = [];
  for (const entry of value.layers) {
    if (!isRecord(entry)) return undefined;
    if (entry.layer !== 'platform' && entry.layer !== 'tenant' && entry.layer !== 'campaign') return undefined;
    if (typeof entry.versionId !== 'string' || !entry.versionId) return undefined;
    if (typeof entry.version !== 'number' || !Number.isInteger(entry.version) || entry.version < 1) return undefined;
    layers.push({ layer: entry.layer, versionId: entry.versionId, version: entry.version });
  }
  const degraded = Array.isArray(value.degraded)
    ? value.degraded.filter((layer): layer is PromptStamp['layers'][number]['layer'] =>
      layer === 'platform' || layer === 'tenant' || layer === 'campaign')
    : [];
  return { hash: value.hash, layers, ...(degraded.length > 0 ? { degraded } : {}) };
}

// --- #625 dossier fact provenance -------------------------------------------

export type DossierRecordKind = 'fact' | 'commitment';

export interface DossierCorrectionOutcome {
  changed: boolean;
  staled: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  retracted: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  surviving: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
}

export interface DossierReextractionOutcome {
  reactivated: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  retracted: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  added: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
}

export interface DossierFactAuditEntry {
  id: string;
  chatId: string;
  recordId: string;
  kind: DossierRecordKind;
  action: string;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface DossierExtractInput {
  text: string;
  sourceMessageIds?: string[];
}

const DOSSIER_STATUSES: ReadonlySet<string> = new Set(['active', 'stale', 'retracted', 'superseded']);
const DOSSIER_PROVENANCES: ReadonlySet<string> = new Set(['extraction', 'operator', 'unknown']);
const DOSSIER_RETRACT_REASONS: ReadonlySet<string> = new Set([
  'source_edited', 'source_deleted', 'support_vanished', 'operator',
]);

/** Fact identity for re-extraction matching: whitespace/case-insensitive, never fuzzy. */
export function normalizeDossierFactText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function isDossierFactRecord(value: unknown): value is DossierFactRecord {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && typeof value.text === 'string'
    && Array.isArray(value.sourceMessageIds)
    && value.sourceMessageIds.every((id: unknown) => typeof id === 'string')
    && typeof value.provenance === 'string' && DOSSIER_PROVENANCES.has(value.provenance)
    && typeof value.status === 'string' && DOSSIER_STATUSES.has(value.status)
    && typeof value.createdAt === 'number' && typeof value.updatedAt === 'number'
    && (value.retractReason === undefined
      || (typeof value.retractReason === 'string' && DOSSIER_RETRACT_REASONS.has(value.retractReason)));
}

/** Records from a meta column; legacy rows without meta synthesize unknown-provenance records. */
function decodeDossierRecords(metaRaw: string | undefined, legacyTexts: string[], updatedAt: number): DossierFactRecord[] {
  const parsed = parseJson(metaRaw);
  if (Array.isArray(parsed)) {
    const records = parsed.filter(isDossierFactRecord);
    if (records.length > 0 || legacyTexts.length === 0) return records;
  }
  // Pre-#625 rows (or a meta column lost to an older writer): the texts are
  // real but their sources are not determinable — honest `unknown`, which
  // stales on the next correction in the chat instead of asserting forever.
  return legacyTexts.map((text, index) => ({
    id: `legacy:${index}:${normalizeDossierFactText(text).slice(0, 64)}`,
    text,
    sourceMessageIds: [],
    provenance: 'unknown' as const,
    status: 'active' as const,
    createdAt: updatedAt,
    updatedAt,
  }));
}

function activeDossierTexts(records: DossierFactRecord[]): string[] {
  return records.filter((record) => record.status === 'active').map((record) => record.text);
}

function newDossierRecord(
  text: string, provenance: DossierFactProvenance, sourceMessageIds: string[], now: number,
): DossierFactRecord {
  return {
    id: crypto.randomUUID(), text, sourceMessageIds: [...new Set(sourceMessageIds)],
    provenance, status: 'active', createdAt: now, updatedAt: now,
  };
}

/**
 * Reconcile an operator-supplied text list (PUT dossier, MCP replace) with
 * stored records: kept texts keep their records, removed texts retract as
 * operator edits, new texts become operator records. Tombstones survive.
 */
function reconcileDossierRecords(
  existing: DossierFactRecord[], texts: string[], now: number,
): { records: DossierFactRecord[]; retracted: DossierFactRecord[] } {
  const wanted = new Map<string, string>();
  for (const text of texts) {
    const trimmed = text.trim();
    if (trimmed) wanted.set(normalizeDossierFactText(trimmed), trimmed);
  }
  const retracted: DossierFactRecord[] = [];
  const records = existing.map((record) => {
    if (record.status !== 'active' && record.status !== 'stale') return record;
    if (wanted.has(normalizeDossierFactText(record.text))) return record;
    const tombstone: DossierFactRecord = {
      ...record, status: 'retracted', retractedAt: now, retractReason: 'operator', updatedAt: now,
    };
    retracted.push(tombstone);
    return tombstone;
  });
  const live = new Set(records
    .filter((record) => record.status === 'active' || record.status === 'stale')
    .map((record) => normalizeDossierFactText(record.text)));
  for (const [key, text] of wanted) {
    if (!live.has(key)) records.push(newDossierRecord(text, 'operator', [], now));
  }
  return { records, retracted };
}

/** The id prefixes executive drafts were saved under before #308 recorded their origin. */
const LEGACY_EXECUTIVE_DRAFT_IDS: ReadonlyArray<[string, ExecutiveDraftOrigin['purpose']]> = [
  ['ceo_draft_', 'command'], ['autopilot_nudge_', 'nudge'], ['autopilot_check_in_', 'check_in'], ['conflict_auto:', 'mediation'],
];

function stringList(field: unknown): string[] | undefined {
  return Array.isArray(field) && field.every((entry) => typeof entry === 'string') ? field : undefined;
}

export function decodeClaimGate(value: unknown): ClaimGateTrace | undefined {
  if (!isRecord(value)) return undefined;
  const claims = stringList(value.claims);
  const unverified = stringList(value.unverified);
  const evidence = stringList(value.evidence);
  if (!claims || !unverified || !evidence) return undefined;
  // #320: per-claim records read back strictly; a malformed record drops the records, never
  // the whole trace, so an older stored gate still renders its claims and evidence.
  const records: NonNullable<ClaimGateTrace['records']> = [];
  if (Array.isArray(value.records)) {
    for (const entry of value.records.slice(0, 64)) {
      if (!isRecord(entry) || typeof entry.claim !== 'string') { records.length = 0; break; }
      if (entry.kind !== 'amount' && entry.kind !== 'percent' && entry.kind !== 'commitment' && entry.kind !== 'words') { records.length = 0; break; }
      if (entry.verdict !== 'verified' && entry.verdict !== 'unverified') { records.length = 0; break; }
      records.push({
        claim: entry.claim,
        kind: entry.kind,
        ...(typeof entry.value === 'number' && Number.isFinite(entry.value) ? { value: entry.value } : {}),
        ...(typeof entry.currency === 'string' ? { currency: entry.currency } : {}),
        verdict: entry.verdict,
        ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
      });
    }
  }
  return { claims, unverified, evidence, ...(records.length > 0 ? { records } : {}) };
}

/** #320 backfill: a stored run record, read back strictly; anything malformed reads as absent. */
export function decodeClaimBackfillRun(value: unknown): ClaimBackfillRunRecord | undefined {
  const row = sqliteRow(value);
  const counts = parseJson(optionalText(row, 'counts_json'));
  if (!isRecord(counts)) return undefined;
  const count = (key: string): number | undefined => {
    const entry = counts[key];
    return typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 ? entry : undefined;
  };
  const chatsScanned = count('chatsScanned');
  const candidates = count('candidates');
  const paired = count('paired');
  const written = count('written');
  const alreadyPresent = count('alreadyPresent');
  const ambiguous = count('ambiguous');
  const unpaired = count('unpaired');
  const ineligible = count('ineligible');
  if (chatsScanned === undefined || candidates === undefined || paired === undefined || written === undefined
    || alreadyPresent === undefined || ambiguous === undefined || unpaired === undefined || ineligible === undefined) {
    return undefined;
  }
  const cursor = optionalText(row, 'cursor');
  const nextCursor = optionalText(row, 'next_cursor');
  return {
    id: textColumn(row, 'id'),
    actor: textColumn(row, 'actor'),
    dryRun: numberColumn(row, 'dry_run') === 1,
    startedAt: numberColumn(row, 'started_at'),
    finishedAt: numberColumn(row, 'finished_at'),
    batchSize: numberColumn(row, 'batch_size'),
    ...(cursor ? { cursor } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    done: numberColumn(row, 'done') === 1,
    counts: { chatsScanned, candidates, paired, written, alreadyPresent, ambiguous, unpaired, ineligible },
  };
}

/** #321: a stored rule trace, read back strictly; anything malformed reads as no trace. */
export function decodeRuleTrace(value: unknown): DecisionRuleTrace | undefined {
  if (!isRecord(value)) return undefined;
  const rulesConsidered = stringList(value.rulesConsidered);
  const rulesInjected = stringList(value.rulesInjected);
  if (!rulesConsidered || !rulesInjected || !Array.isArray(value.matches) || !Array.isArray(value.misses)) return undefined;
  const matches: DecisionRuleTrace['matches'] = [];
  for (const entry of value.matches.slice(0, 64)) {
    if (!isRecord(entry) || typeof entry.ruleId !== 'string' || typeof entry.action !== 'string') return undefined;
    if (entry.via !== 'always' && entry.via !== 'intent' && entry.via !== 'keyword' && entry.via !== 'continuous') return undefined;
    const allowedValues: NonNullable<DecisionRuleTrace['matches'][number]['allowedValues']> = [];
    if (Array.isArray(entry.allowedValues)) {
      for (const item of entry.allowedValues.slice(0, 12)) {
        if (!isRecord(item) || typeof item.value !== 'number' || !Number.isFinite(item.value)) continue;
        if (item.kind === 'percent') allowedValues.push({ kind: 'percent', value: item.value });
        else if (item.kind === 'amount') allowedValues.push({ kind: 'amount', value: item.value, ...(typeof item.currency === 'string' ? { currency: item.currency } : {}) });
      }
    }
    const commitments: NonNullable<DecisionRuleTrace['matches'][number]['commitments']> = [];
    if (Array.isArray(entry.commitments)) {
      for (const item of entry.commitments.slice(0, 4)) {
        if (item === 'free' || item === 'guarantee' || item === 'refund' || item === 'same_day') commitments.push(item);
      }
    }
    matches.push({
      ruleId: entry.ruleId,
      via: entry.via,
      ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
      ...(entry.intentSource === 'previous_turn' || entry.intentSource === 'classified' ? { intentSource: entry.intentSource } : {}),
      action: entry.action,
      ...(entry.template === true ? { template: true } : {}),
      ...(allowedValues.length > 0 ? { allowedValues } : {}),
      ...(entry.late === true ? { late: true } : {}),
      ...(entry.carried === true ? { carried: true as const } : {}),
      ...(typeof entry.turnsRemaining === 'number' && Number.isInteger(entry.turnsRemaining) && entry.turnsRemaining > 0
        ? { turnsRemaining: entry.turnsRemaining } : {}),
      ...(typeof entry.continuousTurns === 'number' && Number.isInteger(entry.continuousTurns) && entry.continuousTurns > 1
        ? { continuousTurns: entry.continuousTurns } : {}),
      ...(commitments.length > 0 ? { commitments } : {})
    });
  }
  const misses: DecisionRuleTrace['misses'] = [];
  for (const entry of value.misses.slice(0, 64)) {
    if (!isRecord(entry) || typeof entry.ruleId !== 'string') return undefined;
    if (entry.reason !== 'intent_unknown' && entry.reason !== 'intent_mismatch' && entry.reason !== 'keyword_miss' && entry.reason !== 'cap_overflow') return undefined;
    misses.push({ ruleId: entry.ruleId, reason: entry.reason, ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}) });
  }
  const continuousWindows: NonNullable<DecisionRuleTrace['continuousWindows']> = [];
  if (Array.isArray(value.continuousWindows)) {
    for (const entry of value.continuousWindows.slice(0, 64)) {
      if (!isRecord(entry) || typeof entry.ruleId !== 'string') continue;
      if (typeof entry.turnsRemaining !== 'number' || !Number.isInteger(entry.turnsRemaining) || entry.turnsRemaining <= 0) continue;
      if (typeof entry.continuousTurns !== 'number' || !Number.isInteger(entry.continuousTurns) || entry.continuousTurns <= 1) continue;
      continuousWindows.push({ ruleId: entry.ruleId, turnsRemaining: entry.turnsRemaining, continuousTurns: entry.continuousTurns });
    }
  }
  return {
    rulesConsidered,
    rulesInjected,
    matches,
    misses,
    ...(typeof value.intent === 'string' ? { intent: value.intent } : {}),
    ...(value.intentSource === 'previous_turn' || value.intentSource === 'classified' ? { intentSource: value.intentSource } : {}),
    ...(continuousWindows.length > 0 ? { continuousWindows } : {})
  };
}

function decodeExecutiveOrigin(value: unknown): ExecutiveDraftOrigin | undefined {
  if (!isRecord(value) || typeof value.employeeChatId !== 'string') return undefined;
  const purpose = EXECUTIVE_DRAFT_PURPOSES.find((candidate) => candidate === value.purpose);
  const requiredBriefing = Object.hasOwn(value, 'requiredBriefing')
    ? (typeof value.requiredBriefing === 'string' ? value.requiredBriefing : '') : undefined;
  return purpose ? { purpose, employeeChatId: value.employeeChatId,
    ...(requiredBriefing !== undefined ? { requiredBriefing } : {}) } : undefined;
}

function decodeReflection(value: unknown) {
  const row = sqliteRow(value);
  return {
    id: textColumn(row, 'id'),
    brand_id: textColumn(row, 'brand_id'),
    chat_id: textColumn(row, 'chat_id'),
    trigger_reason: textColumn(row, 'trigger_reason'),
    input_message_count: numberColumn(row, 'input_message_count'),
    self_corrections_count: optionalNumber(row, 'self_corrections_count') ?? 0,
    rules_added: optionalNumber(row, 'rules_added') ?? 0,
    facts_added: optionalNumber(row, 'facts_added') ?? 0,
    summary: optionalText(row, 'summary') ?? null,
    created_at: numberColumn(row, 'created_at')
  };
}

export interface SqliteStoreOptions {
  dbPath?: string;
  legacyDataDir?: string;
  brandId?: string;
}

export class ConversationWorkPendingError extends Error {
  constructor() {
    super('A conversation reply is pending; try clearing after it finishes.');
    this.name = 'ConversationWorkPendingError';
  }
}

export class SqliteStore {
  private db: Database;
  private dbPath: string;
  private sendLedger: SendLedger;
  private webhookArchive: WebhookArchiveStore;
  private inboundJobLedger: InboundJobLedger;
  private transportHealth: TransportHealthStore;
  private foldRepository: FoldRepository;
  private enterpriseMemory: EnterpriseMemoryStore;
  private entityGraph: EntityGraphStore;
  private predictiveScores: PredictiveScoreStore;
  private integrationDrafts: IntegrationDraftStore;
  private integrationLifecycle: IntegrationLifecycleStore;
  private mclBus: MetadataChangeLogBus;
  private aspectMemory: AspectMemoryStore;
  private experienceLedger: ExperienceEvolutionLedger;
  private broadcastStore: BroadcastStore;
  private statusStore: StatusStore;
  private metaTemplateStore: MetaTemplateStore;
  private crmStore: CrmStore;
  private chatwootStore: ChatwootStore;
  private fastDecisionStore: FastDecisionStore;
  private decisionEnvelopeStore: DecisionEnvelopeStore;
  private usageLedger: AiUsageLedger;
  private budgetPolicyStore: BudgetPolicyStore;
  private idempotencyReceipts: IdempotencyReceiptStore;
  private callLogStore: CallLogStore;
  private groupStore: GroupStore;
  private draftOutcomeStore: DraftOutcomeStore;
  private brandId: string;
  private mediaDescriptors: MediaDescriptorStore;
  private mediaCache?: MediaCache;
  private outboundBudgetStore: OutboundBudgetStore;
  private whatsappVerificationStore: WhatsAppVerificationStore;
  private pollStore: PollStore;
  private pendingStatuses = new Map<string, NonNullable<ChatMessage['status']>>();
  /** #495: edits/deletes that arrived before their original message (bounded like pendingStatuses). */
  private pendingCorrections = new Map<string, PendingCorrection>();

  constructor(options: SqliteStoreOptions = {}) {
    this.dbPath = options.dbPath ?? dataFilePath('main');
    if (this.dbPath !== ':memory:') {
      const dir = dirname(this.dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    this.db = openDatabase(this.dbPath);
    try {
      this.init();
      this.sendLedger = new SendLedger(this.db);
      this.webhookArchive = new WebhookArchiveStore(this.db);
      this.inboundJobLedger = new InboundJobLedger(this.db);
      this.transportHealth = new TransportHealthStore(this.db);
      this.foldRepository = new FoldRepository(this.db);
      this.enterpriseMemory = new EnterpriseMemoryStore(this.db);
      this.entityGraph = new EntityGraphStore(this.db);
      this.predictiveScores = new PredictiveScoreStore(this.db);
      this.integrationDrafts = new IntegrationDraftStore(this.db);
      this.integrationLifecycle = new IntegrationLifecycleStore(this.db, this.integrationDrafts);
      this.mclBus = new MetadataChangeLogBus();
      this.aspectMemory = new AspectMemoryStore(this.db, { mclBus: this.mclBus });
      this.experienceLedger = new ExperienceEvolutionLedger(this.db);
      this.broadcastStore = new BroadcastStore(this.db, options.brandId);
      this.statusStore = new StatusStore(this.db);
      this.metaTemplateStore = new MetaTemplateStore(this.db);
      this.crmStore = new CrmStore(this.db, options.brandId);
      this.chatwootStore = new ChatwootStore(this.db, options.brandId);
      this.fastDecisionStore = new FastDecisionStore(this.db);
      this.decisionEnvelopeStore = new DecisionEnvelopeStore(this.db);
      this.usageLedger = new AiUsageLedger(undefined, { db: this.db });
      this.budgetPolicyStore = new BudgetPolicyStore({ db: this.db });
      this.idempotencyReceipts = new IdempotencyReceiptStore(this.db);
      this.callLogStore = new CallLogStore(this.db);
      this.groupStore = new GroupStore(this.db);
      this.draftOutcomeStore = new DraftOutcomeStore(this.db);
      this.brandId = options.brandId ?? 'default';
      this.mediaDescriptors = new MediaDescriptorStore(this.db);
      // #579: cached media bytes live beside the database; an in-memory
      // store keeps no byte cache (descriptors still persist in SQLite).
      if (this.dbPath !== ':memory:') {
        this.mediaCache = new MediaCache(join(dirname(this.dbPath), DATA_DIRECTORIES.mediaCache.dir));
      }
      this.outboundBudgetStore = new OutboundBudgetStore(this.db);
      this.whatsappVerificationStore = new WhatsAppVerificationStore(this.db);
      this.pollStore = new PollStore(this.db);
    } catch (error) {
      // A refused or failed schema upgrade must not keep the data file open.
      this.db.close();
      throw error;
    }

    if (options.legacyDataDir) {
      this.importLegacyJson(options.legacyDataDir);
    }
  }

  private init() {
    this.db.run('PRAGMA journal_mode = WAL;');
    this.db.run('PRAGMA synchronous = NORMAL;');
    this.db.run('PRAGMA busy_timeout = 5000;');
    this.db.run('PRAGMA temp_store = MEMORY;');
    this.db.run('PRAGMA cache_size = -16000;');
    runMigrations(this.db, 'memory.core', [
      { version: 1, name: 'baseline', up: () => this.createBaselineSchema() },
      // #308: an executive draft names its purpose and employee, so its edits teach the executive assistant.
      { version: 2, name: 'draft_executive_origin', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'executive', 'executive TEXT');
        // Executive drafts saved before the column existed are known by their ids.
        for (const [prefix, purpose] of LEGACY_EXECUTIVE_DRAFT_IDS) {
          db.query(`UPDATE drafts SET executive = json_object('purpose', ?, 'employeeChatId', chat_id)
            WHERE executive IS NULL AND substr(id, 1, ?) = ?`).run(purpose, prefix.length, prefix);
        }
      } },
      // #415: held stand-down drafts carry why they are held and when they expire.
      { version: 3, name: 'draft_hold_expiry', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'expires_at', 'expires_at INTEGER');
        addColumnIfMissing(db, 'drafts', 'hold', 'hold TEXT');
      } },
      // #419: conversation lifecycle (status + assignment + first-response measurement),
      // Existing chats start open/unassigned. Historical messages do not say
      // whether the inbound was live or the outbound was a delivered reply.
      { version: 4, name: 'conversation_lifecycle', up: (db) => {
        addColumnIfMissing(db, 'chats', 'conversation_status', "conversation_status TEXT NOT NULL DEFAULT 'open'");
        addColumnIfMissing(db, 'chats', 'assignee', 'assignee TEXT');
        addColumnIfMissing(db, 'chats', 'status_changed_at', 'status_changed_at INTEGER');
        addColumnIfMissing(db, 'chats', 'resolved_at', 'resolved_at INTEGER');
        addColumnIfMissing(db, 'chats', 'reopened_at', 'reopened_at INTEGER');
        addColumnIfMissing(db, 'chats', 'reopen_count', 'reopen_count INTEGER NOT NULL DEFAULT 0');
        addColumnIfMissing(db, 'chats', 'lifecycle_version', 'lifecycle_version INTEGER NOT NULL DEFAULT 0');
        addColumnIfMissing(db, 'chats', 'first_inbound_at', 'first_inbound_at INTEGER');
        addColumnIfMissing(db, 'chats', 'first_response_at', 'first_response_at INTEGER');
        addColumnIfMissing(db, 'chats', 'first_response_kind', 'first_response_kind TEXT');
        addColumnIfMissing(db, 'chats', 'first_human_response_at', 'first_human_response_at INTEGER');
        db.run(`
          CREATE TABLE IF NOT EXISTS conversation_lifecycle_events (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            from_status TEXT,
            to_status TEXT,
            assignee TEXT,
            actor TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_chats_conversation_status ON chats(conversation_status, COALESCE(last_timestamp, 0) DESC);`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_chats_assignee ON chats(assignee);`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_lifecycle_events_chat ON conversation_lifecycle_events(chat_id, created_at DESC);`);
      } },
      // #320: a database whose baseline already ran keeps its drafts table, so the claim gate column
      // has to arrive as its own step or every draft read and write fails on an upgraded install.
      { version: 5, name: 'draft_claim_gate', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'claim_gate', 'claim_gate TEXT');
      } },
      { version: 6, name: 'native_choice_receipt', up: (db) => {
        addColumnIfMissing(db, 'messages', 'native_choice_json', 'native_choice_json TEXT');
      } },
      // #321: the per-turn rule trace the dashboard renders beside each reply and draft. Drafts
      // carry their own copy; sent replies read theirs from rule_traces by inbound message id.
      { version: 7, name: 'rule_traces', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'rule_trace', 'rule_trace TEXT');
        db.run(`
          CREATE TABLE IF NOT EXISTS rule_traces (
            inbound_message_id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            trace_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_rule_traces_chat ON rule_traces(chat_id, created_at DESC);`);
      } },
      // #459: the prompt versions that produced a draft, so an approved send keeps its audit trail.
      { version: 8, name: 'draft_prompt_stamp', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'prompt_stamp', 'prompt_stamp TEXT');
      } },
      // #495: message edit/delete awareness. The live row carries the
      // corrected text (or a tombstone); every superseded text is retained
      // in message_edits for audit and as-of reconstruction, never for the
      // model. Mirrors PostgreSQL migration 009.
      { version: 9, name: 'message_edit_delete', up: (db) => {
        addColumnIfMissing(db, 'messages', 'edited_at', 'edited_at INTEGER');
        addColumnIfMissing(db, 'messages', 'edit_count', 'edit_count INTEGER NOT NULL DEFAULT 0');
        addColumnIfMissing(db, 'messages', 'deleted_at', 'deleted_at INTEGER');
        db.run(`
          CREATE TABLE IF NOT EXISTS message_edits (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            previous_text TEXT NOT NULL,
            new_text TEXT,
            actor TEXT,
            edited_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_message_edits_message ON message_edits(chat_id, message_id, edited_at);`);
      } },
      // #585: chat-list discovery. name_sort is the normalized (Arabic+Latin
      // folded) name key for the name sort and its keyset cursor; search_text
      // is the normalized discovery blob (chat name, CRM contact name, phone
      // digits, JID) matched by substring. Backfilled here, maintained by
      // saveChat/saveDossier afterwards.
      { version: 10, name: 'chat_list_discovery', up: (db) => {
        addColumnIfMissing(db, 'chats', 'name_sort', "name_sort TEXT NOT NULL DEFAULT ''");
        addColumnIfMissing(db, 'chats', 'search_text', "search_text TEXT NOT NULL DEFAULT ''");
        const rows = db.query<Record<string, unknown>, []>(
          `SELECT c.id, c.name, c.phone_number, d.name AS contact_name, d.phone AS contact_phone
           FROM chats c LEFT JOIN contact_dossiers d ON d.chat_id = c.id;`,
        ).all();
        for (const row of rows) {
          const id = textColumn(row, 'id');
          const name = textColumn(row, 'name');
          db.run('UPDATE chats SET name_sort = ?, search_text = ? WHERE id = ?;', [
            chatNameSortKey(name),
            buildChatSearchText({
              id,
              name,
              contactName: optionalText(row, 'contact_name'),
              phoneNumber: optionalText(row, 'phone_number'),
              contactPhone: optionalText(row, 'contact_phone'),
            }),
            id,
          ]);
        }
        db.run(`CREATE INDEX IF NOT EXISTS idx_chats_name_sort ON chats(name_sort, id);`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_chats_unread_activity ON chats(unread_count DESC, COALESCE(last_timestamp, 0) DESC, id);`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_chats_group_activity ON chats(is_group, COALESCE(last_timestamp, 0) DESC, id);`);
      } },
      // #584: voice/file media metadata on message records (bytes stay out).
      // Renumbered 11 behind main's v10 chat_list_discovery (was 9 pre-rebase).
      { version: 11, name: 'message_media_metadata', up: (db) => {
        addColumnIfMissing(db, 'messages', 'media_kind', 'media_kind TEXT');
        addColumnIfMissing(db, 'messages', 'media_mimetype', 'media_mimetype TEXT');
        addColumnIfMissing(db, 'messages', 'media_file_name', 'media_file_name TEXT');
        addColumnIfMissing(db, 'messages', 'media_size_bytes', 'media_size_bytes INTEGER');
        addColumnIfMissing(db, 'messages', 'duration_seconds', 'duration_seconds REAL');
        addColumnIfMissing(db, 'messages', 'waveform_present', 'waveform_present INTEGER');
      } },
      // #297: drafts carry the intent and gate verdict that produced them, and every
      // decision's outcome lands in the append-only draft_outcomes store so the
      // autopilot gate can be calibrated from the owner's own decisions.
      // Renumbered 12 behind #584's v11 message_media_metadata at integration.
      { version: 12, name: 'draft_outcomes', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'intent', 'intent TEXT');
        addColumnIfMissing(db, 'drafts', 'gate_json', 'gate_json TEXT');
        ensureDraftOutcomesSchema(db);
      } },
      // #321: the open continuous-rule windows of a chat, so a rule matched before a restart
      // still governs the turns after it. One row per (chat, rule); a window that expires or
      // whose rule is edited away is deleted, never left to fire again.
      // Renumbered 13 behind v11 message_media_metadata and v12 draft_outcomes at integration.
      { version: 13, name: 'rule_windows', up: (db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS rule_windows (
            chat_id TEXT NOT NULL,
            rule_id TEXT NOT NULL,
            turns_remaining INTEGER NOT NULL,
            continuous_turns INTEGER NOT NULL,
            last_fired_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (chat_id, rule_id)
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_rule_windows_chat ON rule_windows(chat_id);`);
      } },
      // #320: the claim-gate verdict of each turn, keyed like rule traces by the inbound
      // message, so a sent reply renders its gate evidence beside the message itself and a
      // held draft the owner later sends still shows why it held.
      // Renumbered 14 behind v11-v13 (#584, #297, #321) at integration.
      { version: 14, name: 'claim_gate_traces', up: (db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS claim_gate_traces (
            inbound_message_id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            trace_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_claim_gate_traces_chat ON claim_gate_traces(chat_id, created_at DESC);`);
      } },
      // #320 backfill: the audit ledger of historical claim-trace backfill runs (counts only).
      // Renumbered 15 at integration.
      { version: 15, name: 'claim_backfill_runs', up: (db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS claim_backfill_runs (
            id TEXT PRIMARY KEY,
            actor TEXT NOT NULL,
            dry_run INTEGER NOT NULL,
            started_at INTEGER NOT NULL,
            finished_at INTEGER NOT NULL,
            batch_size INTEGER NOT NULL,
            cursor TEXT,
            next_cursor TEXT,
            done INTEGER NOT NULL,
            counts_json TEXT NOT NULL
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_claim_backfill_runs_started ON claim_backfill_runs(started_at DESC);`);

      } },
      // #578/#582/#579/#625/#580 renumbered 16-20 behind v11-v15 at integration.
      // #578: cross-chat message search. The FTS5 index holds Arabic-normalized
      // surface tokens plus stems (messageSearchBody), keyed by messages.rowid;
      // chat_id rides along unindexed so data-subject erasure can address rows
      // by contact. The delete trigger keeps the index in step with every
      // message deletion path (clear, delete chat, erasure, reset).
      { version: 16, name: 'message_search_index', up: (db) => {
        db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(body, chat_id UNINDEXED, tokenize='unicode61');`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_messages_time_id ON messages(timestamp DESC, id DESC);`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender, timestamp DESC, id DESC);`);
        db.run(`
          CREATE TRIGGER IF NOT EXISTS messages_search_fts_ad AFTER DELETE ON messages BEGIN
            DELETE FROM message_search_fts WHERE rowid = old.rowid;
          END;
        `);
        // Clear first so a replayed migration (schema_migrations rolled back
        // with the index table left behind) refills instead of colliding on
        // FTS rowids. db.run, not prepare: an unfinalized prepared statement
        // keeps the file locked past close() in bun:sqlite (FL-092).
        db.run('DELETE FROM message_search_fts;');
        const rows = db.query<{ rowid: number; chat_id: string; text: string; transcription: string | null }, []>(
          'SELECT rowid, chat_id, text, transcription FROM messages;',
        ).all();
        for (const row of rows) {
          db.run('INSERT INTO message_search_fts(rowid, body, chat_id) VALUES (?, ?, ?);', [
            row.rowid, messageSearchBody(row.text, row.transcription ?? undefined), row.chat_id,
          ]);
        }
      } },
      // #582: contact-centric retrieval reads messages by sender (group
      // participation, last interaction); the chat-time index cannot serve it.
      // The index itself already exists from v10 (#578 created it for search
      // sender filters); IF NOT EXISTS keeps this a no-op there.
      { version: 17, name: 'sender_index', up: (db) => {
        db.run(`CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender, timestamp DESC, id DESC);`);
      } },
      // #579: durable media descriptors for lazy retrieval by message reference.
      // Bytes live in the content-hash cache beside the database, never in SQLite.
      { version: 18, name: 'media_descriptors', up: (db) => {
        createMediaDescriptorTable(db);
      } },
      // #625: dossier fact provenance. Facts/commitments gain per-record
      // source messages and a stale/retracted lifecycle so a fact extracted
      // from a message the customer later edits or deletes (#495) stops
      // asserting retracted content. `facts_json`/`commitments_json` stay
      // the active-only projection every existing reader already consumes;
      // the full records (incl. tombstones) live in the meta columns, and
      // every transition lands in dossier_fact_audit (ids/reasons only —
      // never fact text). Mirrors PostgreSQL migration 022.
      { version: 19, name: 'dossier_fact_provenance', up: (db) => {
        addColumnIfMissing(db, 'contact_dossiers', 'facts_meta_json', 'facts_meta_json TEXT');
        addColumnIfMissing(db, 'contact_dossiers', 'commitments_meta_json', 'commitments_meta_json TEXT');
        db.run(`
          CREATE TABLE IF NOT EXISTS dossier_fact_audit (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            record_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            action TEXT NOT NULL,
            detail_json TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_dossier_fact_audit_chat ON dossier_fact_audit(chat_id, created_at);`);
      } },
      // #580: per-chat history coverage watermark + message ingest provenance.
      // Existing rows keep NULL provenance (stored before tracking) and their
      // coverage starts `unknown`: local history exists, but no sync has yet
      // proven how far back it reaches. Mirrors PostgreSQL migration 023.
      { version: 20, name: 'history_coverage', up: (db) => {
        addColumnIfMissing(db, 'messages', 'provenance', 'provenance TEXT');
        db.run(`
          CREATE TABLE IF NOT EXISTS history_coverage (
            chat_id TEXT PRIMARY KEY,
            oldest_message_id TEXT,
            oldest_message_at INTEGER,
            newest_message_at INTEGER,
            message_count INTEGER NOT NULL DEFAULT 0,
            state TEXT NOT NULL DEFAULT 'unknown',
            last_sync_at INTEGER,
            last_source TEXT,
            backfill_status TEXT NOT NULL DEFAULT 'idle',
            backfill_anchor_id TEXT,
            backfill_anchor_at INTEGER,
            backfill_batches INTEGER NOT NULL DEFAULT 0,
            backfill_fetched INTEGER NOT NULL DEFAULT 0,
            backfill_updated_at INTEGER,
            backfill_error TEXT
          );
        `);
        db.run(`CREATE INDEX IF NOT EXISTS idx_history_coverage_state ON history_coverage(state);`);
        db.run(`
          INSERT OR IGNORE INTO history_coverage (chat_id, oldest_message_id, oldest_message_at, newest_message_at, message_count, state)
          SELECT chat_id,
            (SELECT id FROM messages m2 WHERE m2.chat_id = m.chat_id ORDER BY timestamp ASC, id ASC LIMIT 1),
            MIN(timestamp), MAX(timestamp), COUNT(*), 'unknown'
          FROM messages m GROUP BY chat_id;
        `);
      } },
      // #497: a held poll draft keeps its poll; approval sends the poll, not its question as text.
      // Renumbered 21 behind #580's v20 history_coverage at integration (was 11).
      { version: 21, name: 'draft_poll', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'poll_json', 'poll_json TEXT');
      } },
      // #622 (renumbered 22-24 behind #497's v21 draft_poll at integration; was 12-14):
      // share drafts carry their configured source id across restarts,
      // and inbound pins/cards keep their typed payloads beside the summary.
      { version: 22, name: 'shareable_sources', up: (db) => {
        addColumnIfMissing(db, 'drafts', 'share_selection', 'share_selection TEXT');
        addColumnIfMissing(db, 'messages', 'location_json', 'location_json TEXT');
        addColumnIfMissing(db, 'messages', 'contact_json', 'contact_json TEXT');
      } },
      // #504: live-location shares keep their sequenced session state on
      // the anchor message, beside the static pin payload.
      { version: 23, name: 'live_location', up: (db) => {
        addColumnIfMissing(db, 'messages', 'live_location_json', 'live_location_json TEXT');
      } },
      // #504 remainder: owner live-share sessions — the control state
      // (sequence discipline, send bound, expiry) behind the anchor pin.
      { version: 24, name: 'live_share_sessions', up: (db) => {
        createLiveShareSessionsTable(db);
      } },
    ]);
    this.repairMessageSearchIndex();
  }

  /** Indexes one stored message row for cross-chat search (#578). */
  private indexMessageSearchRow(rowid: number, chatId: string, text: string, transcription?: string) {
    this.db.run('DELETE FROM message_search_fts WHERE rowid = ?;', [rowid]);
    this.db.run('INSERT INTO message_search_fts(rowid, body, chat_id) VALUES (?, ?, ?);', [
      rowid, messageSearchBody(text, transcription), chatId,
    ]);
  }

  /**
   * #495 × #578: a correction rewrites the stored text in place, so the FTS
   * row must follow it in the same transaction — otherwise search keeps
   * matching superseded (or deleted) text the live row no longer carries.
   */
  private reindexMessageSearchRow(chatId: string, messageId: string) {
    const stored = this.db.query<{ rowid: number; text: string; transcription: string | null }, [string, string]>(
      'SELECT rowid, text, transcription FROM messages WHERE chat_id = ? AND id = ?;',
    ).get(chatId, messageId);
    if (stored) this.indexMessageSearchRow(stored.rowid, chatId, stored.text, stored.transcription ?? undefined);
  }

  /**
   * A repair, so it runs on every open (the knowledge_fts pattern): messages
   * written by a release without the search index — or one rolled back to —
   * are indexed without touching the messages themselves. Bounded per open so
   * startup stays fast on a large store; the next open continues the repair.
   */
  private repairMessageSearchIndex() {
    const batchSize = 2000;
    const cap = 20000;
    let repaired = 0;
    while (repaired < cap) {
      const rows = this.db.query<{ rowid: number; chat_id: string; text: string; transcription: string | null }, [number]>(`
        SELECT m.rowid AS rowid, m.chat_id AS chat_id, m.text AS text, m.transcription AS transcription
        FROM messages m LEFT JOIN message_search_fts f ON f.rowid = m.rowid
        WHERE f.rowid IS NULL LIMIT ?;
      `).all(batchSize);
      if (rows.length === 0) return;
      for (const row of rows) {
        this.indexMessageSearchRow(row.rowid, row.chat_id, row.text, row.transcription ?? undefined);
      }
      repaired += rows.length;
      if (rows.length < batchSize) return;
    }
    logEvent('warn', 'message_search_index_repair_capped', { repaired });
  }

  /** Rebuilds the whole search index from stored messages; returns rows indexed. */
  rebuildMessageSearchIndex(): number {
    let indexed = 0;
    const rebuild = this.db.transaction(() => {
      this.db.run('DELETE FROM message_search_fts;');
      const rows = this.db.query<{ rowid: number; chat_id: string; text: string; transcription: string | null }, []>(
        'SELECT rowid, chat_id, text, transcription FROM messages;',
      ).all();
      for (const row of rows) {
        this.db.run('INSERT INTO message_search_fts(rowid, body, chat_id) VALUES (?, ?, ?);', [
          row.rowid, messageSearchBody(row.text, row.transcription ?? undefined), row.chat_id,
        ]);
        indexed += 1;
      }
    });
    rebuild();
    return indexed;
  }

  /** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
  private createBaselineSchema() {

    this.db.run(`
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        phone_number TEXT,
        unread_count INTEGER DEFAULT 0,
        last_message TEXT,
        last_timestamp INTEGER,
        is_group INTEGER DEFAULT 0,
        agent_mode TEXT DEFAULT 'autopilot',
        avatar_url TEXT
      );
    `);
    addColumnIfMissing(this.db, 'chats', 'group_policy', 'group_policy TEXT');
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_chats_last_timestamp ON chats(last_timestamp DESC);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_chats_last_timestamp_coalesce ON chats(COALESCE(last_timestamp, 0) DESC);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        sender_name TEXT,
        text TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        is_from_me INTEGER NOT NULL,
        type TEXT DEFAULT 'text',
        reply_to_id TEXT,
        quoted_json TEXT,
        reactions_json TEXT,
        transcription TEXT,
        status TEXT DEFAULT 'sent'
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_id, timestamp);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender, timestamp DESC, id DESC);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS contact_dossiers (
        chat_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        stage TEXT DEFAULT 'lead',
        facts_json TEXT DEFAULT '[]',
        commitments_json TEXT DEFAULT '[]',
        preferred_tone TEXT,
        notes TEXT,
        updated_at INTEGER NOT NULL
      );
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        incoming_message_id TEXT NOT NULL,
        incoming_text TEXT NOT NULL,
        proposed_reply TEXT NOT NULL,
        reasoning TEXT NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        tool_call TEXT
      );
    `);
    addColumnIfMissing(this.db, 'drafts', 'tool_call', 'tool_call TEXT');
    addColumnIfMissing(this.db, 'drafts', 'claim_gate', 'claim_gate TEXT');
    addColumnIfMissing(this.db, 'drafts', 'rule_trace', 'rule_trace TEXT');
    addColumnIfMissing(this.db, 'drafts', 'prompt_stamp', 'prompt_stamp TEXT');
    addColumnIfMissing(this.db, 'drafts', 'intent', 'intent TEXT');
    addColumnIfMissing(this.db, 'drafts', 'gate_json', 'gate_json TEXT');
    addColumnIfMissing(this.db, 'drafts', 'poll_json', 'poll_json TEXT');
    addColumnIfMissing(this.db, 'drafts', 'share_selection', 'share_selection TEXT');
    addColumnIfMissing(this.db, 'messages', 'location_json', 'location_json TEXT');
    addColumnIfMissing(this.db, 'messages', 'contact_json', 'contact_json TEXT');
    addColumnIfMissing(this.db, 'messages', 'live_location_json', 'live_location_json TEXT');
    createLiveShareSessionsTable(this.db);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS rule_traces (
        inbound_message_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_rule_traces_chat ON rule_traces(chat_id, created_at DESC);`);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS claim_gate_traces (
        inbound_message_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_claim_gate_traces_chat ON claim_gate_traces(chat_id, created_at DESC);`);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS claim_backfill_runs (
        id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        dry_run INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        batch_size INTEGER NOT NULL,
        cursor TEXT,
        next_cursor TEXT,
        done INTEGER NOT NULL,
        counts_json TEXT NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_claim_backfill_runs_started ON claim_backfill_runs(started_at DESC);`);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS rule_windows (
        chat_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        turns_remaining INTEGER NOT NULL,
        continuous_turns INTEGER NOT NULL,
        last_fired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, rule_id)
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_rule_windows_chat ON rule_windows(chat_id);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_drafts_pending ON drafts(status, created_at DESC);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_drafts_chat_status ON drafts(chat_id, status, created_at DESC);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS contact_memories (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        jid TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_contact_memories_jid ON contact_memories(brand_id, jid);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS learning_states (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        state_type TEXT NOT NULL,
        content TEXT NOT NULL,
        version INTEGER DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_learning_states_brand ON learning_states(brand_id, state_type);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS learning_reflections (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        trigger_reason TEXT NOT NULL,
        input_message_count INTEGER NOT NULL,
        self_corrections_count INTEGER DEFAULT 0,
        rules_added INTEGER DEFAULT 0,
        facts_added INTEGER DEFAULT 0,
        summary TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_learning_reflections_chat ON learning_reflections(chat_id, created_at);`);
  }

  private countRows(sql: string): number {
    const row = this.db.query(sql).get();
    return row === null ? 0 : numberColumn(sqliteRow(row), 'c');
  }

  /**
   * Imports legacy JSON files if they exist and DB is empty
   */
  private importLegacyJson(dir: string) {
    try {
      const chatsCount = this.countRows('SELECT COUNT(*) AS c FROM chats;');
      if (chatsCount === 0) {
        try {
          const raw: unknown = JSON.parse(readFileSync(`${dir}/chats.json`, 'utf-8'));
          if (Array.isArray(raw)) {
            for (const item of raw) {
              const chat = decodeLegacyChat(item);
              if (chat) this.saveChat(chat);
              else logEvent('warn', 'sqlite_legacy_chat_skipped');
            }
          }
        } catch {
          // File missing or unparseable
        }
      }

      const msgsCount = this.countRows('SELECT COUNT(*) AS c FROM messages;');
      if (msgsCount === 0) {
        try {
          const raw = JSON.parse(readFileSync(`${dir}/messages.json`, 'utf-8'));
          if (typeof raw === 'object' && raw !== null) {
            for (const msgs of Object.values(raw)) {
              if (Array.isArray(msgs)) {
                for (const m of msgs) {
                  this.saveMessage(m);
                }
              }
            }
          }
        } catch {
          // File missing or unparseable
        }
      }
    } catch {
      // Non-fatal legacy migration
    }
  }

  // --- Chats ---
  saveChat(chat: ChatSummary) {
    // On update, lifecycle state belongs to the dedicated transition methods.
    // A summary may carry an outdated snapshot of that state.
    // #585: discovery keys ride along with every chat write; the CRM contact
    // name/phone join the search blob so dossier renames stay findable.
    const dossier = this.getDossier(chat.id);
    const stmt = this.db.prepare(`
      INSERT INTO chats (id, name, phone_number, unread_count, last_message, last_timestamp, is_group, agent_mode, avatar_url, group_policy,
        conversation_status, assignee, status_changed_at, resolved_at, reopened_at, reopen_count, lifecycle_version,
        first_inbound_at, first_response_at, first_response_kind, first_human_response_at, name_sort, search_text)
      VALUES ($id, $name, $phone_number, $unread_count, $last_message, $last_timestamp, $is_group, $agent_mode, $avatar_url,
        COALESCE($group_policy, CASE WHEN $is_group = 1 THEN 'mentions_only' END),
        COALESCE($conversation_status, 'open'), $assignee, $status_changed_at, $resolved_at, $reopened_at,
        COALESCE($reopen_count, 0), COALESCE($lifecycle_version, 0),
        $first_inbound_at, $first_response_at, $first_response_kind, $first_human_response_at, $name_sort, $search_text)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        phone_number = COALESCE(excluded.phone_number, chats.phone_number),
        unread_count = excluded.unread_count,
        last_message = excluded.last_message,
        last_timestamp = excluded.last_timestamp,
        is_group = excluded.is_group,
        agent_mode = excluded.agent_mode,
        avatar_url = excluded.avatar_url,
        name_sort = excluded.name_sort,
        search_text = excluded.search_text,
        group_policy = COALESCE($group_policy, chats.group_policy);
    `);

    stmt.run({
      $id: chat.id,
      $name: chat.name,
      $phone_number: chat.phoneNumber ?? null,
      $unread_count: chat.unreadCount ?? 0,
      $last_message: chat.lastMessage ?? null,
      $last_timestamp: chat.lastTimestamp ?? null,
      $is_group: chat.isGroup ? 1 : 0,
      $agent_mode: chat.agentMode ?? 'autopilot',
      $avatar_url: chat.avatarUrl ?? null,
      $group_policy: chat.groupPolicy ?? null,
      $conversation_status: chat.conversationStatus ?? null,
      $assignee: chat.assignee ?? null,
      $status_changed_at: chat.statusChangedAt ?? null,
      $resolved_at: chat.resolvedAt ?? null,
      $reopened_at: chat.reopenedAt ?? null,
      $reopen_count: chat.reopenCount ?? null,
      $lifecycle_version: chat.lifecycleVersion ?? null,
      $first_inbound_at: chat.firstInboundAt ?? null,
      $first_response_at: chat.firstResponseAt ?? null,
      $first_response_kind: chat.firstResponseKind ?? null,
      $first_human_response_at: chat.firstHumanResponseAt ?? null,
      $name_sort: chatNameSortKey(chat.name),
      $search_text: buildChatSearchText({
        id: chat.id,
        name: chat.name,
        contactName: dossier?.name,
        phoneNumber: chat.phoneNumber,
        contactPhone: dossier?.phone,
      })
    });
  }

  /** #585: recompute one chat's discovery blob after its CRM dossier changes. */
  private refreshChatSearchText(chatId: string): void {
    const chat = this.getChat(chatId);
    if (!chat) return;
    const dossier = this.getDossier(chatId);
    this.db.run('UPDATE chats SET search_text = ? WHERE id = ?;', [
      buildChatSearchText({
        id: chat.id,
        name: chat.name,
        contactName: dossier?.name,
        phoneNumber: chat.phoneNumber,
        contactPhone: dossier?.phone,
      }),
      chatId,
    ]);
  }

  setGroupPolicy(id: string, policy: GroupPolicy) {
    this.db.run('UPDATE chats SET group_policy = ? WHERE id = ?;', [policy, id]);
  }

  getChat(id: string): ChatSummary | undefined {
    const row = this.db.query('SELECT * FROM chats WHERE id = ? LIMIT 1;').get(id);
    return row === null ? undefined : decodeChat(row);
  }

  /** #585: shared WHERE builder so every list surface filters identically. */
  private chatListWhere(filter: ChatListFilter): { where: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status) {
      clauses.push('c.conversation_status = ?');
      params.push(filter.status);
    }
    if (filter.needsAttention) clauses.push("c.conversation_status IN ('open', 'pending')");
    if (filter.assignee) {
      clauses.push('c.assignee = ?');
      params.push(filter.assignee);
    }
    if (filter.unassigned) clauses.push('c.assignee IS NULL');
    if (filter.isGroup !== undefined) {
      clauses.push('c.is_group = ?');
      params.push(filter.isGroup ? 1 : 0);
    }
    if (filter.unreadOnly) clauses.push('c.unread_count > 0');
    if (filter.query !== undefined) {
      const pattern = chatSearchPattern(filter.query);
      if (pattern !== undefined) {
        clauses.push("c.search_text LIKE ? ESCAPE '\\'");
        params.push(pattern);
      } else if (filter.query.trim().length > 0) {
        // A query that normalizes to nothing matches nothing, never everything.
        clauses.push('1 = 0');
      }
    }
    if (filter.tag !== undefined && filter.tag.trim().length > 0) {
      clauses.push(
        `EXISTS (SELECT 1 FROM crm_contact_tags ct
           JOIN crm_tags t ON t.id = ct.tag_id AND t.brand_id = ct.brand_id
           WHERE ct.chat_id = c.id AND ct.brand_id = 'default' AND lower(t.name) = lower(?))`,
      );
      params.push(filter.tag.trim());
    }
    if (filter.stage !== undefined) {
      clauses.push('EXISTS (SELECT 1 FROM contact_dossiers d WHERE d.chat_id = c.id AND d.stage = ?)');
      params.push(filter.stage);
    }
    return { where: clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '', params };
  }

  listChats(filter: ChatListFilter = {}): ChatSummary[] {
    const { where, params } = this.chatListWhere(filter);
    return this.db
      .query(`SELECT c.* FROM chats c${where} ORDER BY COALESCE(c.last_timestamp, 0) DESC, c.id ASC;`)
      .all(...params)
      .map(decodeChat);
  }

  /**
   * #585: one page of chat-list discovery. Keyset cursors keep pages stable
   * under concurrent activity for the name sort; last_active/unread cursors
   * are best-effort under reordering (documented on the MCP/REST surfaces).
   * Fetches limit+1 rows so hasMore/nextCursor are exact, never guessed.
   */
  listChatsPage(filter: ChatListFilter = {}): ChatListPage {
    const sortBy = filter.sortBy ?? 'last_active';
    const limit = resolveChatListLimit(filter.limit);
    const { where, params } = this.chatListWhere(filter);
    const clauses: string[] = [];
    if (filter.cursor !== undefined) {
      const keys = decodeChatListCursor(filter.cursor, sortBy);
      if (sortBy === 'name') {
        clauses.push('(c.name_sort > ? OR (c.name_sort = ? AND c.id > ?))');
        params.push(keys.nameSort ?? '', keys.nameSort ?? '', keys.id);
      } else if (sortBy === 'unread') {
        clauses.push(
          '(c.unread_count < ? OR (c.unread_count = ? AND (COALESCE(c.last_timestamp, 0) < ? OR (COALESCE(c.last_timestamp, 0) = ? AND c.id > ?))))',
        );
        params.push(keys.unreadCount ?? 0, keys.unreadCount ?? 0, keys.lastTimestamp ?? 0, keys.lastTimestamp ?? 0, keys.id);
      } else {
        clauses.push('(COALESCE(c.last_timestamp, 0) < ? OR (COALESCE(c.last_timestamp, 0) = ? AND c.id > ?))');
        params.push(keys.lastTimestamp ?? 0, keys.lastTimestamp ?? 0, keys.id);
      }
    }
    const orderBy = sortBy === 'name'
      ? 'c.name_sort ASC, c.id ASC'
      : sortBy === 'unread'
        ? 'c.unread_count DESC, COALESCE(c.last_timestamp, 0) DESC, c.id ASC'
        : 'COALESCE(c.last_timestamp, 0) DESC, c.id ASC';
    const cursorWhere = clauses.length > 0 ? `${where.length > 0 ? ' AND' : ' WHERE'} ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .query(`SELECT c.* FROM chats c${where}${cursorWhere} ORDER BY ${orderBy} LIMIT ?;`)
      .all(...params, limit + 1)
      .map((row) => sqliteRow(row));
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && last !== undefined
      ? encodeChatListCursor(sortBy, {
          id: textColumn(last, 'id'),
          nameSort: optionalText(last, 'name_sort') ?? '',
          lastTimestamp: optionalNumber(last, 'last_timestamp') ?? 0,
          unreadCount: optionalNumber(last, 'unread_count') ?? 0,
        })
      : undefined;
    return {
      chats: this.enrichChatListItems(pageRows.map(decodeChat), filter.includeLastMessage !== false),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      hasMore,
      sortBy,
    };
  }

  /** #585: attach CRM contact summaries, framed excerpts, and group sender counts to one page. */
  private enrichChatListItems(chats: ChatSummary[], includeLastMessage: boolean): ChatListItem[] {
    if (chats.length === 0) return [];
    const ids = chats.map((chat) => chat.id);
    const placeholders = ids.map(() => '?').join(', ');
    const dossiers = new Map<string, ContactDossier>();
    for (const row of this.db.query(`SELECT * FROM contact_dossiers WHERE chat_id IN (${placeholders});`).all(...ids)) {
      const dossier = this.decodeDossierRow(sqliteRow(row));
      dossiers.set(dossier.chatId, dossier);
    }
    const tagsByChat = this.crmStore.listContactTagNamesForChats(ids);
    const groupIds = chats.filter((chat) => chat.isGroup).map((chat) => chat.id);
    const participants = new Map<string, number>();
    if (groupIds.length > 0) {
      const groupPlaceholders = groupIds.map(() => '?').join(', ');
      const rows = this.db
        .query(`SELECT chat_id, COUNT(DISTINCT sender) AS n FROM messages WHERE chat_id IN (${groupPlaceholders}) GROUP BY chat_id;`)
        .all(...groupIds);
      for (const row of rows) {
        const record = sqliteRow(row);
        participants.set(textColumn(record, 'chat_id'), optionalNumber(record, 'n') ?? 0);
      }
    }
    return chats.map((chat) => {
      const item: ChatListItem = { ...chat };
      const dossier = dossiers.get(chat.id);
      if (dossier) {
        item.contact = { name: dossier.name, stage: dossier.stage, tags: tagsByChat.get(chat.id) ?? [] };
      }
      if (includeLastMessage) {
        const excerpt = buildChatExcerpt(chat.lastMessage);
        if (excerpt !== undefined) {
          item.lastMessageExcerpt = excerpt.excerpt;
          item.excerptTruncated = excerpt.truncated;
          item.excerptProvenance = 'untrusted';
        }
      } else {
        delete item.lastMessage;
      }
      if (chat.isGroup) item.observedParticipantCount = participants.get(chat.id) ?? 0;
      return item;
    });
  }

  // --- Conversation lifecycle (#419) ---

  /** Runs fn atomically, joining the caller's transaction when one is already open. */
  private withLifecycleTxn(fn: () => void): void {
    if (this.db.inTransaction) {
      fn();
      return;
    }
    this.db.transaction(fn).immediate();
  }

  private recordLifecycleEvent(event: {
    chatId: string;
    kind: ConversationLifecycleEventKind;
    fromStatus?: ConversationStatus;
    toStatus?: ConversationStatus;
    assignee?: string;
    actor: ConversationLifecycleEvent['actor'];
    createdAt: number;
  }): void {
    this.db.run(
      `INSERT INTO conversation_lifecycle_events (id, chat_id, kind, from_status, to_status, assignee, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
      [crypto.randomUUID(), event.chatId, event.kind, event.fromStatus ?? null, event.toStatus ?? null,
        event.assignee ?? null, event.actor, event.createdAt],
    );
  }

  /**
   * Validated status transition. Same-status writes are idempotent no-ops (no event, no
   * version bump). Resolving stamps resolved_at; reopening a resolved chat stamps
   * reopened_at and counts the reopen. Mode is never touched.
   */
  setConversationStatus(
    chatId: string,
    status: ConversationStatus,
    actor: ConversationLifecycleEvent['actor'] = 'owner',
    now = Date.now(),
  ): SetConversationStatusResult {
    let result: SetConversationStatusResult | undefined;
    this.withLifecycleTxn(() => {
      const chat = this.getChat(chatId);
      if (!chat) {
        result = { ok: false, reason: 'not_found' };
        return;
      }
      const from = chat.conversationStatus ?? 'open';
      if (from === status) {
        result = { ok: true, chat, changed: false, reopened: false };
        return;
      }
      if (!canTransitionConversation(from, status)) {
        result = { ok: false, reason: 'invalid_transition', from, to: status };
        return;
      }
      const reopened = from === 'resolved' && status === 'open';
      this.db.run(
        `UPDATE chats SET conversation_status = ?, status_changed_at = ?, lifecycle_version = lifecycle_version + 1,
           resolved_at = CASE WHEN ? = 'resolved' THEN ? ELSE resolved_at END,
           reopened_at = CASE WHEN ? THEN ? ELSE reopened_at END,
           reopen_count = reopen_count + CASE WHEN ? THEN 1 ELSE 0 END
         WHERE id = ?;`,
        [status, now, status, now, reopened ? 1 : 0, now, reopened ? 1 : 0, chatId],
      );
      this.recordLifecycleEvent({
        chatId, kind: reopened ? 'reopened' : 'status_changed', fromStatus: from, toStatus: status, actor, createdAt: now,
      });
      this.crmStore.enqueueWebhookEvent('conversation.status_changed', { chatId, status });
      if (reopened) this.crmStore.enqueueWebhookEvent('conversation.reopened', { chatId, status });
      result = { ok: true, chat: this.getChat(chatId) ?? chat, changed: true, reopened };
    });
    if (result === undefined) throw new Error('Lifecycle status transaction did not run');
    return result;
  }

  /** Validated assignment: 'owner', a roster-shaped member id, or null to unassign. */
  assignConversation(
    chatId: string,
    assignee: string | null,
    actor: ConversationLifecycleEvent['actor'] = 'owner',
    now = Date.now(),
  ): AssignConversationResult {
    if (assignee !== null && !isValidAssignee(assignee)) return { ok: false, reason: 'invalid_assignee' };
    let result: AssignConversationResult | undefined;
    this.withLifecycleTxn(() => {
      const chat = this.getChat(chatId);
      if (!chat) {
        result = { ok: false, reason: 'not_found' };
        return;
      }
      if ((chat.assignee ?? null) === assignee) {
        result = { ok: true, chat, changed: false };
        return;
      }
      this.db.run(
        'UPDATE chats SET assignee = ?, lifecycle_version = lifecycle_version + 1 WHERE id = ?;',
        [assignee, chatId],
      );
      this.recordLifecycleEvent({
        chatId, kind: assignee === null ? 'unassigned' : 'assigned', assignee: assignee ?? undefined, actor, createdAt: now,
      });
      this.crmStore.enqueueWebhookEvent('conversation.assigned', { chatId, assignee });
      result = { ok: true, chat: this.getChat(chatId) ?? chat, changed: true };
    });
    if (result === undefined) throw new Error('Lifecycle assignment transaction did not run');
    return result;
  }

  /**
   * Guarded reopen for inbound traffic on a resolved chat. The UPDATE re-checks the
   * resolved status and the lifecycle version observed by the caller, so a concurrent
   * re-close (which bumps the version) deterministically wins over a stale reopen.
   */
  reopenResolvedConversation(chatId: string, now: number, expectedVersion?: number, messageId?: string): boolean {
    const chat = this.getChat(chatId);
    if (!chat || chat.conversationStatus !== 'resolved') return false;
    const guardVersion = expectedVersion ?? chat.lifecycleVersion ?? 0;
    let reopened = false;
    this.withLifecycleTxn(() => {
      const res = this.db.run(
        `UPDATE chats SET conversation_status = 'open', status_changed_at = ?, reopened_at = ?,
           reopen_count = reopen_count + 1, lifecycle_version = lifecycle_version + 1
         WHERE id = ? AND conversation_status = 'resolved' AND lifecycle_version = ?
           AND (resolved_at IS NULL OR resolved_at <= ?);`,
        [now, now, chatId, guardVersion, now],
      );
      reopened = res.changes > 0;
      if (reopened) {
        this.recordLifecycleEvent({
          chatId, kind: 'reopened', fromStatus: 'resolved', toStatus: 'open', actor: 'inbound', createdAt: now,
        });
        this.crmStore.enqueueWebhookEvent('conversation.reopened', { chatId, messageId });
      }
    });
    return reopened;
  }

  /**
   * Atomically records the first observed live inbound. History and later arrivals
   * do not rewrite the metric's baseline or its audit event.
   */
  claimFirstInbound(chatId: string, timestamp: number): boolean {
    let claimed = false;
    this.withLifecycleTxn(() => {
      const res = this.db.run(
        'UPDATE chats SET first_inbound_at = ? WHERE id = ? AND first_inbound_at IS NULL;',
        [timestamp, chatId],
      );
      claimed = res.changes > 0;
      if (claimed) {
        this.recordLifecycleEvent({ chatId, kind: 'first_inbound', actor: 'inbound', createdAt: timestamp });
      }
    });
    return claimed;
  }

  /**
   * Claims the first conversational response to the first inbound. A response counts when
   * an outbound text/voice message is delivered through the send-intent funnel at or after
   * first_inbound_at: 'human' for owner sends (manual UI send or approved draft), 'agent'
   * for autopilot/automation sends. Broadcasts, templates and reactions never claim.
   * The first human response is claimed separately so human response time stays measurable
   * even when the agent answered first.
   */
  recordFirstResponse(chatId: string, timestamp: number, kind: 'human' | 'agent'): { firstResponse: boolean; firstHumanResponse: boolean } {
    let firstResponse = false;
    let firstHumanResponse = false;
    this.withLifecycleTxn(() => {
      const res = this.db.run(
        `UPDATE chats SET first_response_at = ?, first_response_kind = ?
         WHERE id = ? AND first_response_at IS NULL AND first_inbound_at IS NOT NULL AND first_inbound_at <= ?;`,
        [timestamp, kind, chatId, timestamp],
      );
      firstResponse = res.changes > 0;
      if (firstResponse) {
        this.recordLifecycleEvent({ chatId, kind: 'first_response', actor: kind === 'human' ? 'owner' : 'agent', createdAt: timestamp });
      }
      if (kind === 'human') {
        const human = this.db.run(
          `UPDATE chats SET first_human_response_at = ?
           WHERE id = ? AND first_human_response_at IS NULL AND first_inbound_at IS NOT NULL AND first_inbound_at <= ?;`,
          [timestamp, chatId, timestamp],
        );
        firstHumanResponse = human.changes > 0;
        if (firstHumanResponse) {
          this.recordLifecycleEvent({ chatId, kind: 'first_human_response', actor: 'owner', createdAt: timestamp });
        }
      }
    });
    return { firstResponse, firstHumanResponse };
  }

  listLifecycleEvents(chatId: string, limit = 50): ConversationLifecycleEvent[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    return this.db.query(
      'SELECT * FROM conversation_lifecycle_events WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?;',
    ).all(chatId, bounded).map(decodeLifecycleEvent);
  }

  getConversationMetrics(): ConversationMetrics {
    const statusCounts: Record<ConversationStatus, number> = { open: 0, pending: 0, resolved: 0 };
    const rows = this.db.query<{ conversation_status: string; c: number }, []>(
      'SELECT conversation_status, COUNT(*) AS c FROM chats GROUP BY conversation_status;',
    ).all();
    for (const row of rows) {
      const status = parseConversationStatus(row.conversation_status) ?? 'open';
      statusCounts[status] += row.c;
    }
    const scalar = (sql: string): number => {
      const row = this.db.query<{ c: number }, []>(sql).get();
      return row?.c ?? 0;
    };
    const durations = (column: 'first_response_at' | 'first_human_response_at'): number[] =>
      this.db.query<{ d: number }, []>(
        `SELECT (${column} - first_inbound_at) AS d FROM chats
         WHERE ${column} IS NOT NULL AND first_inbound_at IS NOT NULL AND ${column} >= first_inbound_at;`,
      ).all().map((row) => row.d);
    return {
      totalChats: statusCounts.open + statusCounts.pending + statusCounts.resolved,
      statusCounts,
      needsAttention: statusCounts.open + statusCounts.pending,
      unassignedNeedsAttention: scalar("SELECT COUNT(*) AS c FROM chats WHERE conversation_status IN ('open', 'pending') AND assignee IS NULL;"),
      reopenedConversations: scalar('SELECT COUNT(*) AS c FROM chats WHERE reopen_count > 0;'),
      totalReopens: scalar('SELECT COALESCE(SUM(reopen_count), 0) AS c FROM chats;'),
      awaitingFirstResponse: scalar(
        "SELECT COUNT(*) AS c FROM chats WHERE first_inbound_at IS NOT NULL AND first_response_at IS NULL AND conversation_status != 'resolved';",
      ),
      firstResponse: aggregateDurations(durations('first_response_at')),
      firstHumanResponse: aggregateDurations(durations('first_human_response_at')),
    };
  }

  setChatMode(id: string, mode: AgentMode) {
    this.db.run(`
      INSERT INTO chats (id, name, unread_count, is_group, agent_mode, group_policy)
      VALUES (?, ?, 0, 0, ?, CASE WHEN ?1 LIKE '%@g.us' THEN 'mentions_only' END)
      ON CONFLICT(id) DO UPDATE SET agent_mode = excluded.agent_mode;
    `, [id, id.split('@')[0] ?? id, mode]);
  }

  markChatRead(id: string) {
    this.db.run('UPDATE chats SET unread_count = 0 WHERE id = ?;', [id]);
  }

  // --- Messages ---
  saveMessage(
    msg: ChatMessage,
    trackLifecycle = false,
    provenance: MessageIngestProvenance = 'live'
  ): {
    reopened: boolean; firstInboundClaimed: boolean;
    /** #495: a buffered edit/delete that landed on this save, for event emission. */
    correction?: { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string };
  } {
    if (!msg.text?.trim() && msg.type === 'text') return { reopened: false, firstInboundClaimed: false };
    if (msg.text === '[رسالة]') return { reopened: false, firstInboundClaimed: false };

    if (msg.nativeChoice !== undefined && (!isNativeChoiceReceipt(msg.nativeChoice) || !supportsNativeChoice(msg))) {
      throw new TypeError('Invalid native choice receipt');
    }
    const pendingKey = `${msg.chatId}::${msg.id}`;
    const previous = msg.isFromMe ? this.getMessage(msg.chatId, msg.id)?.status : undefined;
    const buffered = this.pendingStatuses.get(pendingKey);
    const messageStatus = msg.isFromMe
      ? advancedStatus(advancedStatus(previous, msg.status ?? 'sent'), buffered)
      : (msg.status ?? 'delivered');
    this.pendingStatuses.delete(pendingKey);

    const stmt = this.db.prepare(`
      INSERT INTO messages (
        id, chat_id, sender, sender_name, text, timestamp, is_from_me,
        type, reply_to_id, quoted_json, reactions_json, transcription, status, native_choice_json,
        media_kind, media_mimetype, media_file_name, media_size_bytes, duration_seconds, waveform_present, provenance,
        location_json, contact_json, live_location_json
      ) VALUES (
        $id, $chat_id, $sender, $sender_name, $text, $timestamp, $is_from_me,
        $type, $reply_to_id, $quoted_json, $reactions_json, $transcription, $status, $native_choice_json,
        $media_kind, $media_mimetype, $media_file_name, $media_size_bytes, $duration_seconds, $waveform_present, $provenance,
        $location_json, $contact_json, $live_location_json
      )
      ON CONFLICT(id) DO UPDATE SET
        reactions_json = excluded.reactions_json,
        status = excluded.status,
        transcription = COALESCE(excluded.transcription, messages.transcription),
        media_kind = COALESCE(excluded.media_kind, messages.media_kind),
        media_mimetype = COALESCE(excluded.media_mimetype, messages.media_mimetype),
        media_file_name = COALESCE(excluded.media_file_name, messages.media_file_name),
        media_size_bytes = COALESCE(excluded.media_size_bytes, messages.media_size_bytes),
        duration_seconds = COALESCE(excluded.duration_seconds, messages.duration_seconds),
        waveform_present = COALESCE(excluded.waveform_present, messages.waveform_present),
        location_json = COALESCE(excluded.location_json, messages.location_json),
        contact_json = COALESCE(excluded.contact_json, messages.contact_json),
        live_location_json = COALESCE(excluded.live_location_json, messages.live_location_json),
        sender_name = COALESCE(messages.sender_name, excluded.sender_name),
        provenance = CASE
          WHEN messages.provenance = 'live' OR excluded.provenance = 'live' THEN 'live'
          WHEN messages.provenance = 'fetch' OR excluded.provenance = 'fetch' THEN 'fetch'
          ELSE COALESCE(excluded.provenance, messages.provenance)
        END;
    `);

    stmt.run({
      $id: msg.id,
      $chat_id: msg.chatId,
      $sender: msg.sender,
      $sender_name: msg.senderName ?? null,
      $text: msg.text,
      $timestamp: msg.timestamp,
      $is_from_me: msg.isFromMe ? 1 : 0,
      $type: msg.type ?? 'text',
      $reply_to_id: msg.replyToId ?? null,
      $quoted_json: msg.quotedMessage ? JSON.stringify(msg.quotedMessage) : null,
      $reactions_json: msg.reactions && msg.reactions.length > 0 ? JSON.stringify(msg.reactions) : null,
      $transcription: msg.transcription ?? null,
      $status: messageStatus ?? null,
      $native_choice_json: msg.nativeChoice ? JSON.stringify(msg.nativeChoice) : null,
      $media_kind: msg.mediaKind ?? null,
      $media_mimetype: msg.mediaMimetype ?? null,
      $media_file_name: msg.mediaFileName ?? null,
      $media_size_bytes: msg.mediaSizeBytes ?? null,
      $duration_seconds: msg.durationSeconds ?? null,
      $waveform_present: msg.waveformPresent === undefined ? null : msg.waveformPresent ? 1 : 0,
      $provenance: provenance,
      $location_json: msg.location && validateLocationPayload(msg.location).ok ? JSON.stringify(msg.location) : null,
      $contact_json: (() => {
        const cards = (msg.sharedContacts ?? (msg.contact ? [msg.contact] : []))
          .filter((card) => validateContactCardPayload(card).ok);
        return cards.length > 0 ? JSON.stringify(cards) : null;
      })(),
      $live_location_json: msg.liveLocation && validateLiveLocationPayload(msg.liveLocation).ok
        ? JSON.stringify(msg.liveLocation) : null,
    });

    // #495: an edit/delete that beat its original here applies now, so the
    // stored row, the chat preview, and every later read start corrected.
    const correction = this.applyBufferedCorrection(msg);

    // #578: keep the search index in step with the stored row, including a
    // transcription merged in by the conflict update above and any correction
    // just applied (the re-read sees the corrected text).
    const stored = this.db.query<{ rowid: number; text: string; transcription: string | null }, [string]>(
      'SELECT rowid, text, transcription FROM messages WHERE id = ?;',
    ).get(msg.id);
    if (stored) this.indexMessageSearchRow(stored.rowid, msg.chatId, stored.text, stored.transcription ?? undefined);

    // #579: persist the durable media descriptor beside its message. Bytes the
    // transport already downloaded eagerly (voice notes) seed the cache so a
    // later lazy fetch is a hit; a descriptor whose eager download failed
    // stays `available` for on-demand retrieval.
    if (msg.media) {
      try {
        this.mediaDescriptors.upsert(msg.chatId, msg.id, msg.media, msg.timestamp);
        if (msg.media.thumbnail && msg.media.thumbnail.length > 0 && this.mediaCache) {
          const thumb = this.mediaCache.putSync(msg.media.thumbnail);
          this.mediaDescriptors.setThumbnail(msg.chatId, msg.id, thumb.sha256, msg.timestamp);
        }
        if (msg.mediaBuffer && msg.mediaBuffer.length > 0 && this.mediaCache) {
          const bytes = Buffer.isBuffer(msg.mediaBuffer) ? msg.mediaBuffer : Buffer.from(msg.mediaBuffer);
          if (bytes.length <= MEDIA_CAPS[msg.media.kind]) {
            const cached = this.mediaCache.putSync(bytes);
            if (!msg.media.sha256 || msg.media.sha256.toLowerCase() === cached.sha256) {
              this.mediaDescriptors.markCached(msg.chatId, msg.id, cached.sha256, cached.bytes, msg.timestamp);
            } else if (!this.mediaDescriptors.isReferenced(cached.sha256)) {
              this.mediaCache.remove(cached.sha256);
            }
          }
        }
      } catch (error) {
        // Descriptor persistence must never lose the message itself.
        logEvent('warn', 'media_descriptor_persist_failed', { error: describeErrorDetail(error) });
      }
    }

    // Automatically update or create chat summary
    const formattedPhone = phoneFromChatId(msg.chatId);
    const existing = this.getChat(msg.chatId);

    const chatName = (!msg.isFromMe && msg.senderName)
      ? msg.senderName
      : (existing?.name || formattedPhone || msg.chatId);

    const unread = (!msg.isFromMe ? (existing?.unreadCount ?? 0) + 1 : 0);
    const storedText = correction?.message.text ?? msg.text;

    // #580: a late-arriving older message must not move the chat list
    // backwards; the preview follows only the newest stored message.
    const isNewest = !existing || existing.lastTimestamp === undefined || msg.timestamp >= existing.lastTimestamp;
    this.saveChat({
      id: msg.chatId,
      name: chatName,
      phoneNumber: formattedPhone || existing?.phoneNumber,
      unreadCount: unread,
      isGroup: msg.chatId.endsWith('@g.us'),
      agentMode: existing?.agentMode ?? 'autopilot',
      lastMessage: isNewest
        ? (correction?.message.deletedAt !== undefined
          ? DELETED_MESSAGE_PREVIEW
          : storedText || (msg.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${msg.type}]`))
        : existing?.lastMessage,
      lastTimestamp: isNewest ? msg.timestamp : existing?.lastTimestamp
    });
    this.refreshHistoryCoverage(msg.chatId, provenance, Date.now());

    if (!trackLifecycle || msg.isFromMe) return { reopened: false, firstInboundClaimed: false, correction };
    // The live inbound wrapper commits the message, lifecycle audit, webhook and job together.
    const firstInboundClaimed = this.claimFirstInbound(msg.chatId, msg.timestamp);
    const reopened = this.reopenResolvedConversation(msg.chatId, msg.timestamp, undefined, msg.id);
    return { reopened, firstInboundClaimed, correction };
  }

  /** #495: only the original sender (or the owner's own phone) may correct a message. */
  private correctionActorMatches(existing: ChatMessage, actor?: string, fromMe?: boolean): boolean {
    if (existing.isFromMe) return fromMe === true;
    if (fromMe === true) return false;
    return actor === undefined || actor === existing.sender;
  }

  private bufferCorrection(chatId: string, messageId: string, correction: PendingCorrection): void {
    const key = `${chatId}::${messageId}`;
    const held = this.pendingCorrections.get(key);
    // A delete outranks an earlier edit; a later correction outranks an earlier one.
    if (!held || correction.at >= held.at || (correction.kind === 'delete' && held.kind === 'edit')) {
      this.pendingCorrections.set(key, correction);
    }
    if (this.pendingCorrections.size > 256) {
      const oldest = this.pendingCorrections.keys().next().value;
      if (oldest) this.pendingCorrections.delete(oldest);
    }
  }

  private applyBufferedCorrection(msg: ChatMessage): { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string } | undefined {
    const key = `${msg.chatId}::${msg.id}`;
    const held = this.pendingCorrections.get(key);
    if (!held) return undefined;
    this.pendingCorrections.delete(key);
    if (!this.correctionActorMatches(msg, held.actor, held.fromMe)) {
      logEvent('warn', 'message_correction_actor_mismatch', { chat: hashChatId(msg.chatId), kind: held.kind });
      return undefined;
    }
    const result = held.kind === 'edit'
      ? this.applyMessageEdit(msg.chatId, msg.id, { text: held.text ?? '', editedAt: held.at, actor: held.actor, fromMe: held.fromMe })
      : this.applyMessageDelete(msg.chatId, msg.id, { deletedAt: held.at, actor: held.actor, fromMe: held.fromMe });
    return result.applied && result.message
      ? { kind: held.kind, message: result.message, previousText: result.previousText }
      : undefined;
  }

  private refreshChatPreview(chatId: string): void {
    const row = this.db.query(
      'SELECT * FROM messages WHERE chat_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1;'
    ).get(chatId);
    if (row === null) return;
    const latest = decodeMessage(row);
    const preview = latest.deletedAt !== undefined
      ? DELETED_MESSAGE_PREVIEW
      : latest.text || (latest.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${latest.type}]`);
    this.db.run('UPDATE chats SET last_message = ?, last_timestamp = ? WHERE id = ?;', [preview, latest.timestamp, chatId]);
  }

  private recordMessageEdit(record: Omit<MessageEditRecord, 'id' | 'createdAt'>): void {
    this.db.run(
      `INSERT INTO message_edits (id, chat_id, message_id, kind, previous_text, new_text, actor, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [crypto.randomUUID(), record.chatId, record.messageId, record.kind, record.previousText,
        record.newText ?? null, record.actor ?? null, record.editedAt, Date.now()],
    );
  }

  /**
   * #495: apply a sender edit. The corrected text replaces the live row;
   * the superseded text is retained in the audit trail only. Unknown ids
   * buffer (bounded) until the original lands; a deleted message can
   * never be edited back to life.
   */
  applyMessageEdit(
    chatId: string, messageId: string,
    input: { text: string; editedAt: number; actor?: string; fromMe?: boolean },
  ): MessageCorrectionResult {
    let result: MessageCorrectionResult = { applied: false };
    this.withLifecycleTxn(() => {
      const existing = this.getMessage(chatId, messageId);
      if (!existing) {
        this.bufferCorrection(chatId, messageId, { kind: 'edit', text: input.text, at: input.editedAt, actor: input.actor, fromMe: input.fromMe });
        result = { applied: false, buffered: true };
        return;
      }
      if (existing.deletedAt !== undefined) return;
      if (!this.correctionActorMatches(existing, input.actor, input.fromMe)) {
        logEvent('warn', 'message_correction_actor_mismatch', { chat: hashChatId(chatId), kind: 'edit' });
        return;
      }
      if (existing.text === input.text && existing.editedAt !== undefined) return;
      const previousText = existing.transcription ?? existing.text;
      this.recordMessageEdit({
        chatId, messageId, kind: 'edit', previousText, newText: input.text,
        actor: input.fromMe ? 'me' : input.actor, editedAt: input.editedAt,
      });
      this.db.run(
        'UPDATE messages SET text = ?, edited_at = ?, edit_count = edit_count + 1 WHERE chat_id = ? AND id = ?;',
        [input.text, input.editedAt, chatId, messageId],
      );
      this.reindexMessageSearchRow(chatId, messageId);
      this.refreshChatPreview(chatId);
      result = { applied: true, message: this.getMessage(chatId, messageId), previousText };
    });
    return result;
  }

  /**
   * #495: apply a sender delete ("delete for everyone"). The live row
   * becomes a tombstone with no content; the original text is retained
   * in the audit trail only.
   */
  applyMessageDelete(
    chatId: string, messageId: string,
    input: { deletedAt: number; actor?: string; fromMe?: boolean },
  ): MessageCorrectionResult {
    let result: MessageCorrectionResult = { applied: false };
    this.withLifecycleTxn(() => {
      const existing = this.getMessage(chatId, messageId);
      if (!existing) {
        this.bufferCorrection(chatId, messageId, { kind: 'delete', at: input.deletedAt, actor: input.actor, fromMe: input.fromMe });
        result = { applied: false, buffered: true };
        return;
      }
      if (existing.deletedAt !== undefined) return;
      if (!this.correctionActorMatches(existing, input.actor, input.fromMe)) {
        logEvent('warn', 'message_correction_actor_mismatch', { chat: hashChatId(chatId), kind: 'delete' });
        return;
      }
      const previousText = existing.transcription ?? existing.text;
      this.recordMessageEdit({
        chatId, messageId, kind: 'delete', previousText,
        actor: input.fromMe ? 'me' : input.actor, editedAt: input.deletedAt,
      });
      this.db.run(
        'UPDATE messages SET text = ?, transcription = NULL, deleted_at = ? WHERE chat_id = ? AND id = ?;',
        ['', input.deletedAt, chatId, messageId],
      );
      this.reindexMessageSearchRow(chatId, messageId);
      this.refreshChatPreview(chatId);
      result = { applied: true, message: this.getMessage(chatId, messageId), previousText };
    });
    return result;
  }

  /** #495: the audit trail for one message, oldest first. Owner/audit surface only. */
  getMessageEditHistory(chatId: string, messageId: string): MessageEditRecord[] {
    const rows = this.db.query(
      'SELECT * FROM message_edits WHERE chat_id = ? AND message_id = ? ORDER BY edited_at ASC, created_at ASC, rowid ASC;'
    ).all(chatId, messageId);
    return rows.map((value) => {
      const row = sqliteRow(value);
      return {
        id: textColumn(row, 'id'),
        chatId: textColumn(row, 'chat_id'),
        messageId: textColumn(row, 'message_id'),
        kind: enumColumn(row, 'kind', 'edit', 'delete'),
        previousText: textColumn(row, 'previous_text'),
        newText: optionalText(row, 'new_text'),
        actor: optionalText(row, 'actor'),
        editedAt: numberColumn(row, 'edited_at'),
        createdAt: numberColumn(row, 'created_at'),
      };
    });
  }

  /**
   * #495: expire pending drafts whose answered message was corrected —
   * drafts answering it directly and drafts answering a message that
   * quotes it (their context carried the stale text).
   */
  expireDraftsForAnsweredMessage(chatId: string, messageId: string): string[] {
    const rows = this.db.query(`
      UPDATE drafts SET status = 'expired'
      WHERE status = 'pending' AND chat_id = ?
        AND (incoming_message_id = ?
          OR incoming_message_id IN (SELECT id FROM messages WHERE chat_id = ? AND reply_to_id = ?))
      RETURNING id;
    `).all(chatId, messageId, chatId, messageId);
    return rows.map((row) => textColumn(sqliteRow(row), 'id'));
  }

  // --- #580 history coverage ---

  /**
   * Recompute the watermark aggregates from the messages table (the truth)
   * and upsert the coverage row in the same write. State only moves toward
   * proven: live ingest never claims completeness, a history/fetch sync
   * proves `partial`, and only an exhausted fetch proves `complete`.
   */
  private refreshHistoryCoverage(chatId: string, source: MessageIngestProvenance, now: number): HistoryCoverage {
    const aggregate = this.db.query(`
      SELECT COUNT(*) AS c, MIN(timestamp) AS oldest_at, MAX(timestamp) AS newest_at,
        (SELECT id FROM messages WHERE chat_id = ? ORDER BY timestamp ASC, id ASC LIMIT 1) AS oldest_id
      FROM messages WHERE chat_id = ?;
    `).get(chatId, chatId);
    const row = aggregate === null ? undefined : sqliteRow(aggregate);
    const count = row ? numberColumn(row, 'c') : 0;
    this.db.prepare(`
      INSERT INTO history_coverage (chat_id, oldest_message_id, oldest_message_at, newest_message_at, message_count, state, last_sync_at, last_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        oldest_message_id = excluded.oldest_message_id,
        oldest_message_at = excluded.oldest_message_at,
        newest_message_at = excluded.newest_message_at,
        message_count = excluded.message_count,
        state = CASE
          WHEN history_coverage.state = 'complete' THEN 'complete'
          WHEN excluded.last_source IN ('history', 'fetch') THEN 'partial'
          ELSE history_coverage.state
        END,
        last_sync_at = excluded.last_sync_at,
        last_source = excluded.last_source;
    `).run(
      chatId,
      row ? optionalText(row, 'oldest_id') ?? null : null,
      row ? optionalNumber(row, 'oldest_at') ?? null : null,
      row ? optionalNumber(row, 'newest_at') ?? null : null,
      count,
      source === 'live' ? 'unknown' : 'partial',
      now,
      source
    );
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after refresh');
    return coverage;
  }

  private decodeHistoryCoverage(value: unknown): HistoryCoverage {
    const row = sqliteRow(value);
    const state = row.state;
    const status = row.backfill_status;
    const source = row.last_source;
    return {
      chatId: textColumn(row, 'chat_id'),
      oldestMessageId: optionalText(row, 'oldest_message_id'),
      oldestMessageAt: optionalNumber(row, 'oldest_message_at'),
      newestMessageAt: optionalNumber(row, 'newest_message_at'),
      messageCount: optionalNumber(row, 'message_count') ?? 0,
      state: state === 'complete' || state === 'partial' || state === 'unknown' ? state : 'unknown',
      lastSyncAt: optionalNumber(row, 'last_sync_at'),
      lastSource: source === 'live' || source === 'history' || source === 'fetch' ? source : undefined,
      backfill: {
        status: status === 'running' || status === 'interrupted' || status === 'complete' || status === 'failed' || status === 'idle'
          ? status : 'idle',
        anchorMessageId: optionalText(row, 'backfill_anchor_id'),
        anchorAt: optionalNumber(row, 'backfill_anchor_at'),
        batchesCompleted: optionalNumber(row, 'backfill_batches') ?? 0,
        messagesFetched: optionalNumber(row, 'backfill_fetched') ?? 0,
        updatedAt: optionalNumber(row, 'backfill_updated_at'),
        lastError: optionalText(row, 'backfill_error'),
      },
    };
  }

  /** Coverage for one chat; undefined only when the chat itself is unknown. */
  getHistoryCoverage(chatId: string): HistoryCoverage | undefined {
    const row = this.db.query('SELECT * FROM history_coverage WHERE chat_id = ? LIMIT 1;').get(chatId);
    if (row !== null) return this.decodeHistoryCoverage(row);
    if (!this.getChat(chatId)) return undefined;
    return {
      chatId, messageCount: 0, state: 'unknown',
      backfill: { status: 'idle', batchesCompleted: 0, messagesFetched: 0 },
    };
  }

  getHistoryCoverageRollup(limit = 100): HistoryCoverageRollup {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit) || 100), 500);
    const totals = sqliteRow(this.db.query(`
      SELECT
        (SELECT COUNT(*) FROM chats) AS total_chats,
        (SELECT COUNT(*) FROM history_coverage WHERE message_count > 0) AS with_messages,
        (SELECT COUNT(*) FROM history_coverage WHERE state = 'complete') AS complete,
        (SELECT COUNT(*) FROM history_coverage WHERE state = 'partial') AS partial,
        (SELECT COALESCE(SUM(message_count), 0) FROM history_coverage) AS total_messages,
        (SELECT MIN(oldest_message_at) FROM history_coverage) AS oldest_at;
    `).get());
    const totalChats = numberColumn(totals, 'total_chats');
    const complete = numberColumn(totals, 'complete');
    const gapRows = this.db.query(`
      SELECT c.id AS id FROM chats c
      LEFT JOIN history_coverage h ON h.chat_id = c.id
      WHERE COALESCE(h.state, 'unknown') != 'complete'
      ORDER BY COALESCE(h.oldest_message_at, 0) ASC, c.id ASC
      LIMIT ?;
    `).all(safeLimit);
    return {
      totalChats,
      chatsWithMessages: numberColumn(totals, 'with_messages'),
      complete,
      partial: numberColumn(totals, 'partial'),
      unknown: totalChats - complete - numberColumn(totals, 'partial'),
      totalMessages: numberColumn(totals, 'total_messages'),
      oldestCoverageAt: optionalNumber(totals, 'oldest_at'),
      gapChatIds: gapRows.map((gap) => textColumn(sqliteRow(gap), 'id')),
      gapCount: totalChats - complete,
    };
  }

  /** The oldest stored message: the anchor an older-history fetch starts from. */
  getOldestMessage(chatId: string): { id: string; timestamp: number; isFromMe: boolean; sender: string } | undefined {
    const row = this.db.query(
      'SELECT id, timestamp, is_from_me, sender FROM messages WHERE chat_id = ? ORDER BY timestamp ASC, id ASC LIMIT 1;'
    ).get(chatId);
    if (row === null) return undefined;
    const decoded = sqliteRow(row);
    return {
      id: textColumn(decoded, 'id'),
      timestamp: numberColumn(decoded, 'timestamp'),
      isFromMe: Boolean(numberColumn(decoded, 'is_from_me')),
      sender: textColumn(decoded, 'sender'),
    };
  }

  /**
   * #580: the dedicated side-effect-free historical ingest. Inserts or
   * merges by message id, never bumps unread, never creates a job, never
   * touches the conversation lifecycle, and moves the chat preview only
   * when the message is newer than everything stored.
   */
  ingestHistoricalMessage(
    msg: ChatMessage,
    source: 'history' | 'fetch',
    options: { nameHint?: string; now?: number } = {}
  ): { message?: ChatMessage; isNew: boolean; coverage: HistoryCoverage; coverageChanged: boolean } {
    const now = options.now ?? Date.now();
    const before = this.getHistoryCoverage(msg.chatId);
    let result: { message?: ChatMessage; isNew: boolean; coverage: HistoryCoverage; coverageChanged: boolean } | undefined;
    this.db.transaction(() => {
      if ((!msg.text?.trim() && msg.type === 'text') || msg.text === '[رسالة]') {
        const coverage = this.refreshHistoryCoverage(msg.chatId, source, now);
        result = { isNew: false, coverage, coverageChanged: false };
        return;
      }
      const existing = this.getMessage(msg.chatId, msg.id);
      this.db.prepare(`
        INSERT INTO messages (
          id, chat_id, sender, sender_name, text, timestamp, is_from_me,
          type, reply_to_id, quoted_json, reactions_json, transcription, status, native_choice_json, provenance
        ) VALUES (
          $id, $chat_id, $sender, $sender_name, $text, $timestamp, $is_from_me,
          $type, $reply_to_id, $quoted_json, $reactions_json, $transcription, $status, $native_choice_json, $provenance
        )
        ON CONFLICT(id) DO UPDATE SET
          sender_name = COALESCE(messages.sender_name, excluded.sender_name),
          transcription = COALESCE(messages.transcription, excluded.transcription),
          provenance = CASE
            WHEN messages.provenance = 'live' OR excluded.provenance = 'live' THEN 'live'
            WHEN messages.provenance = 'fetch' OR excluded.provenance = 'fetch' THEN 'fetch'
            ELSE COALESCE(excluded.provenance, messages.provenance)
          END;
      `).run({
        $id: msg.id,
        $chat_id: msg.chatId,
        $sender: msg.sender,
        $sender_name: msg.senderName ?? null,
        $text: msg.text,
        $timestamp: msg.timestamp,
        $is_from_me: msg.isFromMe ? 1 : 0,
        $type: msg.type ?? 'text',
        $reply_to_id: msg.replyToId ?? null,
        $quoted_json: msg.quotedMessage ? JSON.stringify(msg.quotedMessage) : null,
        $reactions_json: msg.reactions && msg.reactions.length > 0 ? JSON.stringify(msg.reactions) : null,
        $transcription: msg.transcription ?? null,
        $status: msg.status ?? (msg.isFromMe ? 'sent' : 'delivered'),
        $native_choice_json: msg.nativeChoice ? JSON.stringify(msg.nativeChoice) : null,
        $provenance: source,
      });

      const chat = this.getChat(msg.chatId);
      const formattedPhone = phoneFromChatId(msg.chatId);
      const isNewest = !chat || chat.lastTimestamp === undefined || msg.timestamp >= chat.lastTimestamp;
      const preview = msg.text || (msg.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${msg.type}]`);
      if (!chat) {
        // Name fallback chain: dossier name, then the sync's chat name
        // (group subject / contact name), then the sender push name on
        // direct chats, then the JID. A participant push name never names
        // a group.
        const dossierName = this.getDossier(msg.chatId)?.name;
        const pushName = !msg.chatId.endsWith('@g.us') && !msg.isFromMe ? msg.senderName : undefined;
        const name = dossierName || options.nameHint || pushName || formattedPhone || msg.chatId;
        this.db.prepare(`
          INSERT INTO chats (id, name, phone_number, unread_count, last_message, last_timestamp, is_group, agent_mode, group_policy)
          VALUES (?, ?, ?, 0, ?, ?, ?, 'autopilot', CASE WHEN ? LIKE '%@g.us' THEN 'mentions_only' END);
        `).run(msg.chatId, name, formattedPhone ?? null, preview, msg.timestamp, msg.chatId.endsWith('@g.us') ? 1 : 0, msg.chatId);
      } else if (isNewest) {
        this.db.prepare('UPDATE chats SET last_message = ?, last_timestamp = ? WHERE id = ?;')
          .run(preview, msg.timestamp, msg.chatId);
      }

      const coverage = this.refreshHistoryCoverage(msg.chatId, source, now);
      const coverageChanged = !before
        || before.oldestMessageId !== coverage.oldestMessageId
        || before.messageCount !== coverage.messageCount
        || before.state !== coverage.state;
      result = { message: this.getMessage(msg.chatId, msg.id), isNew: !existing, coverage, coverageChanged };
    }).immediate();
    if (result === undefined) throw new Error('Historical ingest transaction did not run');
    return result;
  }

  /** Mark a backfill batch as started; the persisted anchor is the resume point. */
  beginHistoryBackfill(chatId: string, now = Date.now()): HistoryCoverage {
    const anchor = this.getOldestMessage(chatId);
    this.refreshHistoryCoverage(chatId, 'fetch', now);
    this.db.prepare(`
      UPDATE history_coverage SET backfill_status = 'running', backfill_anchor_id = ?, backfill_anchor_at = ?,
        backfill_updated_at = ?, backfill_error = NULL WHERE chat_id = ?;
    `).run(anchor?.id ?? null, anchor?.timestamp ?? null, now, chatId);
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after backfill begin');
    return coverage;
  }

  /**
   * Record a settled batch. `exhausted` (the transport returned fewer
   * messages than requested) is the only proof of `complete`; otherwise
   * the chat stays `partial` with the new oldest message as resume anchor.
   */
  recordHistoryBackfillBatch(
    chatId: string,
    batch: { received: number; exhausted: boolean; now?: number }
  ): HistoryCoverage {
    const now = batch.now ?? Date.now();
    this.refreshHistoryCoverage(chatId, 'fetch', now);
    const anchor = this.getOldestMessage(chatId);
    this.db.prepare(`
      UPDATE history_coverage SET
        state = CASE WHEN ? THEN 'complete' ELSE state END,
        backfill_status = CASE WHEN ? THEN 'complete' ELSE 'idle' END,
        backfill_anchor_id = ?, backfill_anchor_at = ?,
        backfill_batches = backfill_batches + 1,
        backfill_fetched = backfill_fetched + ?,
        backfill_updated_at = ?, backfill_error = NULL
      WHERE chat_id = ?;
    `).run(
      batch.exhausted ? 1 : 0, batch.exhausted ? 1 : 0,
      anchor?.id ?? null, anchor?.timestamp ?? null,
      Math.max(0, Math.trunc(batch.received) || 0), now, chatId
    );
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after backfill batch');
    return coverage;
  }

  /** A batch that stopped mid-flight keeps its anchor so the next fetch resumes. */
  interruptHistoryBackfill(chatId: string, reason: string, now = Date.now()): HistoryCoverage {
    this.refreshHistoryCoverage(chatId, 'fetch', now);
    const anchor = this.getOldestMessage(chatId);
    this.db.prepare(`
      UPDATE history_coverage SET backfill_status = 'interrupted', backfill_anchor_id = ?,
        backfill_anchor_at = ?, backfill_updated_at = ?, backfill_error = ? WHERE chat_id = ?;
    `).run(anchor?.id ?? null, anchor?.timestamp ?? null, now, reason.slice(0, 200), chatId);
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after backfill interrupt');
    return coverage;
  }

  updateMessageStatus(chatId: string, messageId: string, status: NonNullable<ChatMessage['status']>): ChatMessage['status'] | undefined {
    const existing = this.getMessage(chatId, messageId);
    if (!existing) {
      const key = `${chatId}::${messageId}`;
      const pending = advancedStatus(this.pendingStatuses.get(key), status);
      if (pending) this.pendingStatuses.set(key, pending);
      if (this.pendingStatuses.size > 256) {
        const oldest = this.pendingStatuses.keys().next().value;
        if (oldest) this.pendingStatuses.delete(oldest);
      }
      return undefined;
    }
    if (!existing.isFromMe) return undefined;
    const next = advancedStatus(existing.status, status);
    if (!next || next === existing.status) return undefined;
    this.db.run('UPDATE messages SET status = ? WHERE chat_id = ? AND id = ? AND is_from_me = 1;', [next, chatId, messageId]);
    return next;
  }

  /** #579: attaches descriptor affordances (metadata only) to media messages in place. */
  private attachMediaAffordances(messages: ChatMessage[]): ChatMessage[] {
    const mediaIds = messages.filter((m) => m.type !== 'text' && m.type !== 'call').map((m) => m.id);
    if (mediaIds.length === 0) return messages;
    const chatId = messages[0]?.chatId;
    if (!chatId) return messages;
    const descriptors = this.mediaDescriptors.listForChat(chatId, mediaIds);
    for (const message of messages) {
      const descriptor = descriptors.get(message.id);
      if (descriptor) message.mediaAffordance = mediaAffordance(descriptor);
    }
    return messages;
  }

  getMessages(chatId: string, limit = 50, asOfTimestamp?: number): ChatMessage[] {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const rows = hasCutoff
      ? this.db.query(
          'SELECT * FROM messages WHERE chat_id = ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT ?;'
        ).all(chatId, asOfTimestamp, limit)
      : this.db.query(
          'SELECT * FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT ?;'
        ).all(chatId, limit);
    const messages = rows.toReversed().map(decodeMessage).map((message) => this.withPollSnapshot(message));
    // #495: an as-of read reconstructs each message's text as it stood at
    // the cutoff, walking the audit trail; live reads show current truth.
    // #579: media affordances attach last so both paths carry descriptors.
    return this.attachMediaAffordances(hasCutoff ? this.reconstructMessagesAsOf(chatId, messages, asOfTimestamp) : messages);
  }

  private reconstructMessagesAsOf(chatId: string, messages: ChatMessage[], asOf: number): ChatMessage[] {
    const corrected = messages.filter((message) => message.editedAt !== undefined || message.deletedAt !== undefined);
    if (corrected.length === 0) return messages;
    const placeholders = corrected.map(() => '?').join(', ');
    const rows = this.db.query(
      `SELECT * FROM message_edits WHERE chat_id = ? AND message_id IN (${placeholders}) ORDER BY edited_at ASC, created_at ASC, rowid ASC;`
    ).all(chatId, ...corrected.map((message) => message.id));
    const byMessage = new Map<string, MessageEditRecord[]>();
    for (const value of rows) {
      const row = sqliteRow(value);
      const record: MessageEditRecord = {
        id: textColumn(row, 'id'), chatId, messageId: textColumn(row, 'message_id'),
        kind: enumColumn(row, 'kind', 'edit', 'delete'),
        previousText: textColumn(row, 'previous_text'), newText: optionalText(row, 'new_text'),
        actor: optionalText(row, 'actor'), editedAt: numberColumn(row, 'edited_at'),
        createdAt: numberColumn(row, 'created_at'),
      };
      const list = byMessage.get(record.messageId) ?? [];
      list.push(record);
      byMessage.set(record.messageId, list);
    }
    return messages.map((message) => {
      const history = byMessage.get(message.id);
      if (!history || history.length === 0) return message;
      const applied = history.filter((record) => record.editedAt <= asOf);
      if (applied.length === 0) {
        return { ...message, text: history[0]?.previousText ?? message.text, editedAt: undefined, editCount: 0, deletedAt: undefined };
      }
      const edits = applied.filter((record) => record.kind === 'edit');
      const last = applied.at(-1);
      if (last?.kind === 'delete') {
        return {
          ...message, text: '', transcription: undefined, deletedAt: last.editedAt,
          editedAt: edits.at(-1)?.editedAt, editCount: edits.length,
        };
      }
      return {
        ...message, text: last?.newText ?? message.text, deletedAt: undefined,
        editedAt: last?.editedAt, editCount: edits.length,
      };
    });
  }

  /** #497: a poll message renders its live tally from the poll store, never a stale copy. */
  private withPollSnapshot(message: ChatMessage): ChatMessage {
    if (message.type !== 'poll') return message;
    const results = this.pollStore.getResults(message.chatId, message.id);
    return results ? { ...message, poll: toPollSnapshot(results) } : message;
  }

  getMessage(chatId: string, messageId: string): ChatMessage | undefined {
    const row = this.db.query('SELECT * FROM messages WHERE chat_id = ? AND id = ?;').get(chatId, messageId);
    if (row === null) return undefined;
    return this.attachMediaAffordances([this.withPollSnapshot(decodeMessage(row))])[0];
  }

  /** #579: the durable media descriptor store beside the messages table. */
  getMediaDescriptorStore(): MediaDescriptorStore {
    return this.mediaDescriptors;
  }

  getMediaCache(): MediaCache | undefined {
    return this.mediaCache;
  }

  getMediaDescriptor(chatId: string, messageId: string): MediaDescriptor | undefined {
    return this.mediaDescriptors.get(chatId, messageId);
  }

  /** #579/#495: a deleted message's media becomes unretrievable. */
  revokeMediaDescriptor(chatId: string, messageId: string): void {
    this.mediaDescriptors.revoke(chatId, messageId);
  }

  /** Removes cache files a descriptor deletion orphaned (content-hash dedupe aware). */
  private removeOrphanedMediaBytes(hashes: readonly string[]): void {
    if (!this.mediaCache) return;
    for (const sha of hashes) {
      if (!this.mediaDescriptors.isReferenced(sha)) this.mediaCache.remove(sha);
    }
  }

  /** Batch-loads the chat/dossier facts hit shaping needs, two queries per page. */
  private resolveMessageRows(messages: ChatMessage[]): ResolvedMessageRow[] {
    const chatIds = [...new Set(messages.map((m) => m.chatId))];
    const chats = new Map<string, { name: string; isGroup: boolean }>();
    const dossiers = new Map<string, string>();
    if (chatIds.length > 0) {
      const placeholders = chatIds.map(() => '?').join(', ');
      for (const row of this.db.query<{ id: string; name: string; is_group: number }, string[]>(
        `SELECT id, name, is_group FROM chats WHERE id IN (${placeholders});`,
      ).all(...chatIds)) {
        chats.set(row.id, { name: row.name, isGroup: row.is_group === 1 });
      }
      for (const row of this.db.query<{ chat_id: string; name: string }, string[]>(
        `SELECT chat_id, name FROM contact_dossiers WHERE chat_id IN (${placeholders});`,
      ).all(...chatIds)) {
        dossiers.set(row.chat_id, row.name);
      }
    }
    return messages.map((message) => {
      const chat = chats.get(message.chatId);
      const row: ResolvedMessageRow = {
        message,
        chatIsGroup: chat?.isGroup ?? message.chatId.endsWith('@g.us'),
      };
      if (chat?.name) row.chatName = chat.name;
      const dossierName = dossiers.get(message.chatId);
      if (dossierName) row.dossierName = dossierName;
      return row;
    });
  }

  // --- Sender-indexed retrieval (#582) ---

  /** Bounded placeholder list; values are always bound, never interpolated. */
  private senderPlaceholders(values: readonly string[]): string {
    return values.slice(0, 64).map(() => '?').join(',');
  }

  /**
   * Inbound activity per chat for a contact's sender JIDs (direct + groups
   * they actually sent in). Silent group membership leaves no stored sender
   * evidence and is deliberately absent.
   */
  listSenderChatActivity(senders: readonly string[]): SenderChatActivity[] {
    const bounded = senders.slice(0, 64);
    if (bounded.length === 0) return [];
    const marks = this.senderPlaceholders(bounded);
    const rows = this.db.query(
      `SELECT chat_id, COUNT(*) AS c, MAX(timestamp) AS last_at FROM messages
       WHERE is_from_me = 0 AND sender IN (${marks}) GROUP BY chat_id;`,
    ).all(...bounded);
    return rows.map((value) => {
      const row = sqliteRow(value);
      const chatId = textColumn(row, 'chat_id');
      const last = this.db.query(
        `SELECT id, text, sender_name FROM messages
         WHERE chat_id = ? AND is_from_me = 0 AND sender IN (${marks})
         ORDER BY timestamp DESC, id DESC LIMIT 1;`,
      ).get(chatId, ...bounded);
      const lastRow = last === null ? undefined : sqliteRow(last);
      return {
        chatId,
        messageCount: numberColumn(row, 'c'),
        lastMessageId: lastRow ? textColumn(lastRow, 'id') : '',
        lastMessageAt: numberColumn(row, 'last_at'),
        lastText: lastRow ? textColumn(lastRow, 'text') : '',
        lastSenderName: lastRow ? optionalText(lastRow, 'sender_name') : undefined,
      };
    });
  }

  /**
   * #578: cross-chat full-text search over stored messages. Every path is
   * index-bounded: FTS5 MATCH for text, (timestamp, id) / (sender, timestamp,
   * id) / (chat_id, timestamp) indexes for filtered listing, and keyset
   * cursors so pages never drift under concurrent inserts. Read-only: no
   * mark-as-read, no writes.
   */
  searchMessages(filters: MessageSearchFilters = {}): MessageSearchPage {
    const normalized = normalizeSearchFilters(filters);
    const cursor = filters.cursor !== undefined
      ? decodeSearchCursor(filters.cursor, normalized.fingerprint)
      : undefined;
    // A non-empty query that tokenizes to nothing (punctuation only) matches
    // nothing; it must never degrade into an unfiltered listing.
    if (filters.query?.trim() && normalized.queryTokens.length === 0) {
      return { hits: [], nextCursor: null, hasMore: false, limit: normalized.limit, queryTokens: [], index: 'fts5' };
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];
    let from = 'messages m';
    if (normalized.queryTokens.length > 0) {
      from += ' JOIN message_search_fts f ON f.rowid = m.rowid';
      conditions.push('f.body MATCH ?');
      params.push(buildFtsMatch(normalized.queryTokens, normalized.matchMode));
    }
    if (normalized.chatId !== undefined) {
      conditions.push('m.chat_id = ?');
      params.push(normalized.chatId);
    }
    if (normalized.senderCandidates !== undefined) {
      conditions.push(`m.sender IN (${normalized.senderCandidates.map(() => '?').join(', ')})`);
      params.push(...normalized.senderCandidates);
    }
    if (normalized.after !== undefined) {
      conditions.push('m.timestamp >= ?');
      params.push(normalized.after);
    }
    if (normalized.before !== undefined) {
      conditions.push('m.timestamp <= ?');
      params.push(normalized.before);
    }
    if (normalized.type !== undefined) {
      conditions.push('m.type = ?');
      params.push(normalized.type);
    }
    if (normalized.isFromMe !== undefined) {
      conditions.push('m.is_from_me = ?');
      params.push(normalized.isFromMe ? 1 : 0);
    }
    if (normalized.hasMedia !== undefined) {
      conditions.push(normalized.hasMedia
        ? "m.type IN ('audio', 'image', 'video', 'document')"
        : "m.type NOT IN ('audio', 'image', 'video', 'document')");
    }
    if (cursor) {
      conditions.push('(m.timestamp < ? OR (m.timestamp = ? AND m.id < ?))');
      params.push(cursor.timestampMs, cursor.timestampMs, cursor.messageId);
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.query(
      `SELECT m.* FROM ${from}${where} ORDER BY m.timestamp DESC, m.id DESC LIMIT ?;`,
    ).all(...params, normalized.limit + 1).map(decodeMessage);

    const hasMore = rows.length > normalized.limit;
    const pageRows = hasMore ? rows.slice(0, normalized.limit) : rows;
    const hits = this.resolveMessageRows(pageRows).map(shapeMessageHit);
    if (normalized.includeContext) {
      for (const hit of hits) {
        const window = this.getMessageContext(hit.messageId, {
          before: normalized.contextBefore,
          after: normalized.contextAfter,
        });
        hit.context = { messages: window.messages, hasMoreBefore: window.hasMoreBefore, hasMoreAfter: window.hasMoreAfter };
      }
    }
    const last = pageRows.at(-1);
    return {
      hits,
      nextCursor: hasMore && last ? encodeSearchCursor(last.timestamp, last.id, normalized.fingerprint) : null,
      hasMore,
      limit: normalized.limit,
      queryTokens: normalized.queryTokens,
      index: 'fts5',
    };
  }

  /**
   * #578: message-anchored context by message id alone. Neighbours are the
   * (timestamp, id) keyset around the anchor — the same total order search
   * pages by, and the order the Postgres mirror can reproduce — returned
   * chronologically with the anchor marked.
   */
  getMessageContext(
    messageId: string,
    options: { chatId?: string; before?: number; after?: number } = {},
  ): MessageContextResult {
    const id = messageId.trim();
    if (!id) throw new MessageSearchError('invalid_filter', 'messageId must not be empty');
    const before = clampContextCount(options.before, 5);
    const after = clampContextCount(options.after, 5);
    const candidates = this.db.query('SELECT * FROM messages WHERE id = ?;').all(id).map(decodeMessage);
    const anchor = resolveMessageAnchor(candidates, options.chatId?.trim() || undefined);

    const beforeRows = this.db.query(`
      SELECT * FROM messages WHERE chat_id = ? AND (timestamp < ? OR (timestamp = ? AND id < ?))
      ORDER BY timestamp DESC, id DESC LIMIT ?;
    `).all(anchor.chatId, anchor.timestamp, anchor.timestamp, anchor.id, before + 1).map(decodeMessage);
    const afterRows = this.db.query(`
      SELECT * FROM messages WHERE chat_id = ? AND (timestamp > ? OR (timestamp = ? AND id > ?))
      ORDER BY timestamp ASC, id ASC LIMIT ?;
    `).all(anchor.chatId, anchor.timestamp, anchor.timestamp, anchor.id, after + 1).map(decodeMessage);

    const windowMessages = [
      ...beforeRows.slice(0, before).toReversed(),
      anchor,
      ...afterRows.slice(0, after),
    ];
    const shaped = this.resolveMessageRows(windowMessages).map(shapeMessageHit);
    const anchorHit = shaped.find((hit) => hit.messageId === anchor.id);
    if (!anchorHit) throw new Error('message context window lost its anchor');
    anchorHit.isAnchor = true;
    return {
      anchor: anchorHit,
      messages: shaped,
      hasMoreBefore: beforeRows.length > before,
      hasMoreAfter: afterRows.length > after,
    };
  }

  /**
   * Most recent interaction with a contact in either direction: their inbound
   * messages anywhere (sender match) plus any message in their direct chats.
   * Owner sends in groups are not contact interactions and never qualify.
   */
  getLatestMessageForContact(
    senders: readonly string[],
    directChatIds: readonly string[],
  ): ChatMessage | undefined {
    const boundedSenders = senders.slice(0, 64);
    const boundedChats = directChatIds.slice(0, 64);
    const clauses: string[] = [];
    const params: string[] = [];
    if (boundedSenders.length > 0) {
      clauses.push(`(is_from_me = 0 AND sender IN (${this.senderPlaceholders(boundedSenders)}))`);
      params.push(...boundedSenders);
    }
    if (boundedChats.length > 0) {
      clauses.push(`chat_id IN (${this.senderPlaceholders(boundedChats)})`);
      params.push(...boundedChats);
    }
    if (clauses.length === 0) return undefined;
    const row = this.db.query(
      `SELECT * FROM messages WHERE ${clauses.join(' OR ')} ORDER BY timestamp DESC, id DESC LIMIT 1;`,
    ).get(...params);
    return row === null ? undefined : decodeMessage(row);
  }

  /** Push-name evidence per sender JID, most recent first, bounded. */
  listSenderNames(limit = 2000): SenderNameEvidence[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit) || 2000), 5000);
    const rows = this.db.query(
      `SELECT sender, sender_name, MAX(timestamp) AS last_at FROM messages
       WHERE is_from_me = 0 AND sender_name IS NOT NULL AND sender_name != ''
       GROUP BY sender, sender_name ORDER BY last_at DESC LIMIT ?;`,
    ).all(safeLimit);
    return rows.map((value) => {
      const row = sqliteRow(value);
      return {
        sender: textColumn(row, 'sender'),
        senderName: textColumn(row, 'sender_name'),
        lastMessageAt: numberColumn(row, 'last_at'),
      };
    });
  }

  /**
   * #504: fold one live-location update into the sender's anchor pin.
   * The anchor is the sender's latest live message in the chat; an
   * update with a higher sequence moves it in place (one updating
   * bubble, never a flood of rows), a lower or repeated sequence is
   * stale and writes nothing, and a settled anchor frees the sender
   * to start a new share. `start` means the caller persists `msg` as
   * the new anchor through the normal inbound path.
   */
  applyLiveLocationUpdate(msg: ChatMessage): {
    outcome: 'start' | 'update' | 'stale' | 'end';
    anchorId?: string;
    message?: ChatMessage;
  } {
    const update = msg.liveLocation;
    if (!update || !validateLiveLocationPayload(update).ok) return { outcome: 'stale' };
    // Owner sends persist their anchor under sender 'me', while the
    // socket echo of the same send carries the account's own JID:
    // an isFromMe update must fold against the 'me' anchor too, or
    // every echoed GPS tick would persist as a new bubble.
    const rows = this.db.query(
      "SELECT * FROM messages WHERE chat_id = ? AND (sender = ? OR (? = 1 AND sender = 'me')) AND type = 'live-location' ORDER BY timestamp DESC LIMIT 5;",
    ).all(msg.chatId, msg.sender, msg.isFromMe ? 1 : 0);
    const anchor = rows.map(decodeMessage).find((candidate) => candidate.liveLocation);
    const active = anchor?.liveLocation && anchor.liveLocation.endedAt === undefined ? anchor : undefined;
    if (!active?.liveLocation) {
      // A settlement replay against an already-settled share is stale,
      // not a new share; anything else starts fresh.
      if (update.endedAt !== undefined && anchor?.liveLocation?.endedAt !== undefined) {
        return { outcome: 'stale', anchorId: anchor.id };
      }
      return { outcome: 'start' };
    }
    if (update.sequenceNumber <= active.liveLocation.sequenceNumber) {
      return { outcome: 'stale', anchorId: active.id };
    }
    const merged = {
      ...update,
      startedAt: active.liveLocation.startedAt,
      ...(update.durationSeconds === undefined && active.liveLocation.durationSeconds !== undefined
        ? { durationSeconds: active.liveLocation.durationSeconds }
        : {}),
    };
    if (!validateLiveLocationPayload(merged).ok) return { outcome: 'stale', anchorId: active.id };
    this.db.run(
      'UPDATE messages SET live_location_json = ? WHERE chat_id = ? AND id = ?;',
      [JSON.stringify(merged), msg.chatId, active.id],
    );
    this.db.run(
      'UPDATE chats SET last_timestamp = MAX(COALESCE(last_timestamp, 0), ?) WHERE id = ?;',
      [msg.timestamp, msg.chatId],
    );
    return {
      outcome: merged.endedAt !== undefined ? 'end' : 'update',
      anchorId: active.id,
      message: this.getMessage(msg.chatId, active.id),
    };
  }

  // --- Owner live-share sessions (#504 remainder) --------------------------

  createLiveShareSession(session: LiveShareSession): LiveShareSession {
    this.db.run(
      `INSERT INTO live_share_sessions(id, chat_id, anchor_message_id, state, caption, duration_seconds,
         started_at, expires_at, ended_at, end_reason, last_sequence, last_client_sequence,
         last_latitude, last_longitude, last_sent_latitude, last_sent_longitude, last_sent_at,
         last_update_at, source_kind, source_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        session.id, session.chatId, session.anchorMessageId ?? null, session.state,
        session.caption ?? null, session.durationSeconds, session.startedAt, session.expiresAt,
        session.endedAt ?? null, session.endReason ?? null, session.lastSequence,
        session.lastClientSequence, session.lastLatitude, session.lastLongitude,
        session.lastSentLatitude, session.lastSentLongitude, session.lastSentAt,
        session.lastUpdateAt, session.sourceKind, session.sourceId, session.createdAt, session.updatedAt,
      ],
    );
    return session;
  }

  updateLiveShareSession(session: LiveShareSession): LiveShareSession {
    this.db.run(
      `UPDATE live_share_sessions SET anchor_message_id = ?, state = ?, caption = ?, duration_seconds = ?,
         started_at = ?, expires_at = ?, ended_at = ?, end_reason = ?, last_sequence = ?,
         last_client_sequence = ?, last_latitude = ?, last_longitude = ?, last_sent_latitude = ?,
         last_sent_longitude = ?, last_sent_at = ?, last_update_at = ?, updated_at = ?
       WHERE id = ?;`,
      [
        session.anchorMessageId ?? null, session.state, session.caption ?? null, session.durationSeconds,
        session.startedAt, session.expiresAt, session.endedAt ?? null, session.endReason ?? null,
        session.lastSequence, session.lastClientSequence, session.lastLatitude, session.lastLongitude,
        session.lastSentLatitude, session.lastSentLongitude, session.lastSentAt, session.lastUpdateAt,
        session.updatedAt, session.id,
      ],
    );
    return session;
  }

  getLiveShareSession(id: string): LiveShareSession | undefined {
    const row = this.db.query('SELECT * FROM live_share_sessions WHERE id = ? LIMIT 1;').get(id);
    return row === null ? undefined : decodeLiveShareSession(row);
  }

  getActiveLiveShareSession(chatId: string): LiveShareSession | undefined {
    const row = this.db.query(
      "SELECT * FROM live_share_sessions WHERE chat_id = ? AND state = 'active' ORDER BY created_at DESC LIMIT 1;",
    ).get(chatId);
    return row === null ? undefined : decodeLiveShareSession(row);
  }

  listActiveLiveShareSessions(limit = 100): LiveShareSession[] {
    return this.db.query(
      "SELECT * FROM live_share_sessions WHERE state = 'active' ORDER BY expires_at ASC LIMIT ?;",
    ).all(limit).map(decodeLiveShareSession);
  }

  addReaction(chatId: string, messageId: string, emoji: string) {
    const msg = this.getMessage(chatId, messageId);
    if (!msg) return;

    let updatedReactions: string[] = [];
    if (emoji) {
      const current = msg.reactions || [];
      if (!current.includes(emoji)) {
        updatedReactions = [...current, emoji];
      } else {
        updatedReactions = current;
      }
    }

    this.db.run(
      'UPDATE messages SET reactions_json = ? WHERE id = ?;',
      [updatedReactions.length > 0 ? JSON.stringify(updatedReactions) : null, messageId]
    );
  }

  // --- Contact Dossier (Entity Memory) ---
  saveDossier(dossier: ContactDossier) {
    const now = dossier.updatedAt ?? Date.now();
    // #625: records are the source of truth when supplied; a bare text list
    // (operator PUT / legacy writers) reconciles against stored records so
    // provenance and tombstones survive an operator edit.
    const stored = dossier.factRecords && dossier.commitmentRecords ? undefined : this.getDossier(dossier.chatId);
    const factReconcile = dossier.factRecords
      ? { records: dossier.factRecords, retracted: [] as DossierFactRecord[] }
      : reconcileDossierRecords(stored?.factRecords ?? [], dossier.facts ?? [], now);
    const commitmentReconcile = dossier.commitmentRecords
      ? { records: dossier.commitmentRecords, retracted: [] as DossierFactRecord[] }
      : reconcileDossierRecords(stored?.commitmentRecords ?? [], dossier.commitments ?? [], now);
    const factRecords = factReconcile.records;
    const commitmentRecords = commitmentReconcile.records;
    const stmt = this.db.prepare(`
      INSERT INTO contact_dossiers (chat_id, name, phone, stage, facts_json, commitments_json, facts_meta_json, commitments_meta_json, preferred_tone, notes, updated_at)
      VALUES ($chat_id, $name, $phone, $stage, $facts_json, $commitments_json, $facts_meta_json, $commitments_meta_json, $preferred_tone, $notes, $updated_at)
      ON CONFLICT(chat_id) DO UPDATE SET
        name = excluded.name,
        phone = COALESCE(excluded.phone, contact_dossiers.phone),
        stage = excluded.stage,
        facts_json = excluded.facts_json,
        commitments_json = excluded.commitments_json,
        facts_meta_json = excluded.facts_meta_json,
        commitments_meta_json = excluded.commitments_meta_json,
        preferred_tone = excluded.preferred_tone,
        notes = excluded.notes,
        updated_at = excluded.updated_at;
    `);

    stmt.run({
      $chat_id: dossier.chatId,
      $name: dossier.name,
      $phone: dossier.phone ?? null,
      $stage: dossier.stage ?? 'lead',
      $facts_json: JSON.stringify(activeDossierTexts(factRecords)),
      $commitments_json: JSON.stringify(activeDossierTexts(commitmentRecords)),
      $facts_meta_json: JSON.stringify(factRecords),
      $commitments_meta_json: JSON.stringify(commitmentRecords),
      $preferred_tone: dossier.preferredTone ?? null,
      $notes: dossier.notes ?? null,
      $updated_at: now
    });
    for (const record of factReconcile.retracted) {
      this.recordDossierAudit(dossier.chatId, 'fact', record.id, 'retracted', { reason: 'operator' }, now);
    }
    for (const record of commitmentReconcile.retracted) {
      this.recordDossierAudit(dossier.chatId, 'commitment', record.id, 'retracted', { reason: 'operator' }, now);
    }
    // #585: the contact name/phone are part of the chat's discovery blob.
    this.refreshChatSearchText(dossier.chatId);
  }

  private recordDossierAudit(
    chatId: string, kind: DossierRecordKind, recordId: string, action: string,
    detail: Record<string, unknown>, now: number,
  ): void {
    // Audit detail carries ids/reasons/counts only — never fact text, so a
    // retracted fact's content cannot leak through the audit trail.
    this.db.prepare(`
      INSERT INTO dossier_fact_audit (id, chat_id, record_id, kind, action, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?);
    `).run(crypto.randomUUID(), chatId, recordId, kind, action, JSON.stringify(detail), now);
  }

  /** #625: the dossier fact audit trail (newest last), for operator surfaces. */
  getDossierFactAudit(chatId: string, limit = 200): DossierFactAuditEntry[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit) || 200), 1000);
    const rows = this.db.query(
      'SELECT * FROM dossier_fact_audit WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?;'
    ).all(chatId, safeLimit);
    return rows.map((value) => {
      const row = sqliteRow(value);
      const detail = parseJson(optionalText(row, 'detail_json'));
      return {
        id: textColumn(row, 'id'),
        chatId: textColumn(row, 'chat_id'),
        recordId: textColumn(row, 'record_id'),
        kind: enumColumn(row, 'kind', 'fact', 'commitment'),
        action: textColumn(row, 'action'),
        detail: isRecord(detail) ? detail : {},
        createdAt: numberColumn(row, 'created_at'),
      };
    });
  }

  getDossier(chatId: string, asOfTimestamp?: number): ContactDossier | undefined {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const result = hasCutoff
      ? this.db.query('SELECT * FROM contact_dossiers WHERE chat_id = ? AND updated_at <= ? LIMIT 1;').get(chatId, asOfTimestamp)
      : this.db.query('SELECT * FROM contact_dossiers WHERE chat_id = ? LIMIT 1;').get(chatId);
    if (result === null) return undefined;
    const row = sqliteRow(result);
    return this.decodeDossierRow(row);
  }

  private decodeDossierRow(row: Record<string, unknown>): ContactDossier {
    const updatedAt = numberColumn(row, 'updated_at');
    const legacyFacts = stringArray(parseJson(optionalText(row, 'facts_json'))) ?? [];
    const legacyCommitments = stringArray(parseJson(optionalText(row, 'commitments_json'))) ?? [];
    // Meta columns arrive with #625's migration; rows read before it ran
    // (or written by an older build) decode as unknown-provenance records.
    const factRecords = decodeDossierRecords(
      row.facts_meta_json === undefined || row.facts_meta_json === null ? undefined : textColumn(row, 'facts_meta_json'),
      legacyFacts, updatedAt,
    );
    const commitmentRecords = decodeDossierRecords(
      row.commitments_meta_json === undefined || row.commitments_meta_json === null ? undefined : textColumn(row, 'commitments_meta_json'),
      legacyCommitments, updatedAt,
    );
    return {
      chatId: textColumn(row, 'chat_id'),
      name: textColumn(row, 'name'),
      phone: optionalText(row, 'phone'),
      stage: row.stage === null ? 'lead' : enumColumn(row, 'stage', 'lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'),
      facts: activeDossierTexts(factRecords),
      commitments: activeDossierTexts(commitmentRecords),
      factRecords,
      commitmentRecords,
      preferredTone: optionalText(row, 'preferred_tone'),
      notes: optionalText(row, 'notes'),
      updatedAt
    };
  }

  listDossiers(limit = 500, offset = 0): ContactDossier[] {
    const safeLimit = Math.min(Math.max(1, limit), 500);
    const safeOffset = Math.max(0, Math.trunc(offset) || 0);
    const rows = this.db
      .query('SELECT * FROM contact_dossiers ORDER BY updated_at DESC, chat_id ASC LIMIT ? OFFSET ?;')
      .all(safeLimit, safeOffset);
    return rows.map((row) => this.decodeDossierRow(sqliteRow(row)));
  }

  private emptyDossier(chatId: string): ContactDossier {
    return {
      chatId,
      name: chatId.split('@')[0] ?? chatId,
      stage: 'lead',
      facts: [],
      commitments: [],
      factRecords: [],
      commitmentRecords: [],
      updatedAt: Date.now()
    };
  }

  addFactToDossier(chatId: string, fact: string) {
    this.addOperatorDossierRecord(chatId, 'fact', fact);
  }

  addCommitmentToDossier(chatId: string, commitment: string) {
    this.addOperatorDossierRecord(chatId, 'commitment', commitment);
  }

  private addOperatorDossierRecord(chatId: string, kind: DossierRecordKind, text: string) {
    const existing = this.getDossier(chatId) ?? this.emptyDossier(chatId);
    const records = kind === 'fact' ? (existing.factRecords ?? []) : (existing.commitmentRecords ?? []);
    const key = normalizeDossierFactText(text);
    if (records.some((record) => record.status === 'active' && normalizeDossierFactText(record.text) === key)) return;
    const now = Date.now();
    const record = newDossierRecord(text, 'operator', [], now);
    records.push(record);
    existing.updatedAt = now;
    this.saveDossier(existing);
    this.recordDossierAudit(chatId, kind, record.id, 'created', { provenance: 'operator' }, now);
  }

  updateDossierExtracts(chatId: string, updates: {
    facts?: string[]; commitments?: string[]; stage?: ContactStage;
    /** #625: messages that fed this extraction; stamped onto new records as support. */
    sourceMessageIds?: string[];
  }) {
    this.db.transaction(() => this.updateDossierExtractsInner(chatId, updates))();
  }

  private updateDossierExtractsInner(chatId: string, updates: {
    facts?: string[]; commitments?: string[]; stage?: ContactStage;
    sourceMessageIds?: string[];
  }) {
    const existing = this.getDossier(chatId) ?? this.emptyDossier(chatId);
    const now = Date.now();
    const sources = [...new Set((updates.sourceMessageIds ?? []).filter((id) => typeof id === 'string' && id))];
    let modified = false;

    const mergeExtracts = (records: DossierFactRecord[], texts: string[] | undefined, kind: DossierRecordKind) => {
      for (const raw of texts ?? []) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const safe = scrubCredentials(raw.trim());
        if (!safe) continue;
        const key = normalizeDossierFactText(safe);
        const live = records.find((record) =>
          (record.status === 'active' || record.status === 'stale')
          && normalizeDossierFactText(record.text) === key);
        if (live) {
          // Same fact supported by another message: widen its support so a
          // later correction of one source cannot retract it alone (#625).
          const merged = [...new Set([...live.sourceMessageIds, ...sources])];
          if (merged.length !== live.sourceMessageIds.length) {
            live.sourceMessageIds = merged;
            live.updatedAt = now;
            modified = true;
          }
          continue;
        }
        const record = newDossierRecord(safe, 'extraction', sources, now);
        records.push(record);
        modified = true;
        this.recordDossierAudit(chatId, kind, record.id, 'created', {
          provenance: 'extraction', sourceCount: sources.length,
        }, now);
      }
    };

    existing.factRecords = existing.factRecords ?? [];
    existing.commitmentRecords = existing.commitmentRecords ?? [];
    mergeExtracts(existing.factRecords, updates.facts, 'fact');
    mergeExtracts(existing.commitmentRecords, updates.commitments, 'commitment');

    if (updates.stage && existing.stage !== updates.stage) {
      existing.stage = updates.stage;
      modified = true;
    }

    if (modified) {
      existing.updatedAt = now;
      this.saveDossier(existing);
    }
  }

  /**
   * #625: apply a message edit/delete (#495) to dossier provenance,
   * synchronously and fail-safe. Edits stale every record the message
   * supports (re-extraction decides what survives); deletes retract
   * records whose only support was the deleted message and narrow the
   * support of multi-source records. Operator records are immune;
   * unknown-provenance records stale on any correction in the chat.
   * Idempotent: tombstones are never touched twice.
   */
  applyDossierCorrection(
    chatId: string, messageId: string, kind: 'edit' | 'delete', now = Date.now(),
  ): DossierCorrectionOutcome {
    return this.db.transaction(() => this.applyDossierCorrectionInner(chatId, messageId, kind, now))();
  }

  private applyDossierCorrectionInner(
    chatId: string, messageId: string, kind: 'edit' | 'delete', now: number,
  ): DossierCorrectionOutcome {
    const outcome: DossierCorrectionOutcome = { changed: false, staled: [], retracted: [], surviving: [] };
    const dossier = this.getDossier(chatId);
    if (!dossier) return outcome;

    const apply = (records: DossierFactRecord[], recordKind: DossierRecordKind) => {
      for (const record of records) {
        if (record.provenance === 'operator') continue;
        if (record.status !== 'active' && record.status !== 'stale') continue;
        const supports = record.sourceMessageIds.includes(messageId);
        if (!supports && record.provenance !== 'unknown') continue;
        if (kind === 'delete' && supports) {
          record.sourceMessageIds = record.sourceMessageIds.filter((id) => id !== messageId);
          if (record.sourceMessageIds.length === 0) {
            record.status = 'retracted';
            record.retractedAt = now;
            record.retractReason = 'source_deleted';
            record.staleSince = undefined;
            record.updatedAt = now;
            outcome.retracted.push({ kind: recordKind, record });
            this.recordDossierAudit(chatId, recordKind, record.id, 'retracted', {
              reason: 'source_deleted', sourceMessageId: messageId,
            }, now);
          } else {
            record.updatedAt = now;
            outcome.surviving.push({ kind: recordKind, record });
            this.recordDossierAudit(chatId, recordKind, record.id, 'source_removed', {
              sourceMessageId: messageId, remainingSources: record.sourceMessageIds.length,
            }, now);
          }
          outcome.changed = true;
          continue;
        }
        if (record.status === 'active') {
          record.status = 'stale';
          record.staleSince = now;
          record.updatedAt = now;
          outcome.staled.push({ kind: recordKind, record });
          this.recordDossierAudit(chatId, recordKind, record.id, 'staled', {
            reason: kind === 'edit' ? 'source_edited' : 'source_deleted',
            sourceMessageId: messageId,
            provenance: record.provenance,
          }, now);
          outcome.changed = true;
        }
      }
    };

    apply(dossier.factRecords ?? [], 'fact');
    apply(dossier.commitmentRecords ?? [], 'commitment');
    if (outcome.changed) {
      dossier.updatedAt = now;
      this.saveDossier(dossier);
    }
    return outcome;
  }

  /**
   * #625: resolve stale records against a fresh extraction over corrected
   * text. A stale record the corrected text still supports reactivates; one
   * whose support vanished retracts; new extractions become active records
   * (a 1:1 stale→new mapping in a kind links the tombstone as superseded).
   * Active records the extraction did not mention are untouched: the window
   * is bounded, so absence from one window is not proof of retraction.
   */
  resolveDossierReextraction(chatId: string, input: {
    facts: DossierExtractInput[]; commitments: DossierExtractInput[];
    triggerMessageIds?: string[]; now?: number;
  }): DossierReextractionOutcome {
    return this.db.transaction(() => this.resolveDossierReextractionInner(chatId, input))();
  }

  private resolveDossierReextractionInner(chatId: string, input: {
    facts: DossierExtractInput[]; commitments: DossierExtractInput[];
    triggerMessageIds?: string[]; now?: number;
  }): DossierReextractionOutcome {
    const now = input.now ?? Date.now();
    const outcome: DossierReextractionOutcome = { reactivated: [], retracted: [], added: [] };
    const dossier = this.getDossier(chatId) ?? this.emptyDossier(chatId);
    const triggers = [...new Set(input.triggerMessageIds ?? [])];

    const resolve = (records: DossierFactRecord[], extracted: DossierExtractInput[], kind: DossierRecordKind) => {
      const stale = records.filter((record) => record.status === 'stale');
      const extractedByKey = new Map<string, DossierExtractInput>();
      for (const entry of extracted) {
        if (typeof entry.text !== 'string' || !entry.text.trim()) continue;
        const safe = scrubCredentials(entry.text.trim());
        if (safe) extractedByKey.set(normalizeDossierFactText(safe), { ...entry, text: safe });
      }
      const vanished: DossierFactRecord[] = [];
      for (const record of stale) {
        const match = extractedByKey.get(normalizeDossierFactText(record.text));
        if (match) {
          record.status = 'active';
          record.staleSince = undefined;
          record.sourceMessageIds = [...new Set([
            ...(match.sourceMessageIds ?? []),
            ...record.sourceMessageIds.filter((id) => !triggers.includes(id)),
          ])];
          if (record.sourceMessageIds.length === 0) record.sourceMessageIds = triggers;
          record.provenance = 'extraction';
          record.updatedAt = now;
          extractedByKey.delete(normalizeDossierFactText(record.text));
          outcome.reactivated.push({ kind, record });
          this.recordDossierAudit(chatId, kind, record.id, 'reactivated', {
            sourceCount: record.sourceMessageIds.length,
          }, now);
        } else {
          vanished.push(record);
        }
      }
      const addedHere: DossierFactRecord[] = [];
      for (const entry of extractedByKey.values()) {
        const key = normalizeDossierFactText(entry.text);
        const live = records.find((record) => record.status === 'active'
          && normalizeDossierFactText(record.text) === key);
        if (live) {
          live.sourceMessageIds = [...new Set([...live.sourceMessageIds, ...(entry.sourceMessageIds ?? [])])];
          live.updatedAt = now;
          continue;
        }
        const record = newDossierRecord(
          entry.text, 'extraction',
          entry.sourceMessageIds?.length ? entry.sourceMessageIds : triggers, now,
        );
        records.push(record);
        addedHere.push(record);
        outcome.added.push({ kind, record });
        this.recordDossierAudit(chatId, kind, record.id, 'created', {
          provenance: 'extraction', via: 'reextraction', sourceCount: record.sourceMessageIds.length,
        }, now);
      }
      for (const record of vanished) {
        const superseded = vanished.length === 1 && addedHere.length === 1;
        record.status = superseded ? 'superseded' : 'retracted';
        record.retractedAt = now;
        record.retractReason = 'support_vanished';
        record.staleSince = undefined;
        if (superseded) record.supersededById = addedHere[0]?.id;
        record.updatedAt = now;
        outcome.retracted.push({ kind, record });
        this.recordDossierAudit(chatId, kind, record.id, superseded ? 'superseded' : 'retracted', {
          reason: 'support_vanished',
          ...(superseded ? { supersededById: record.supersededById } : {}),
        }, now);
      }
    };

    resolve(dossier.factRecords ?? [], input.facts, 'fact');
    resolve(dossier.commitmentRecords ?? [], input.commitments, 'commitment');
    dossier.updatedAt = now;
    this.saveDossier(dossier);
    return outcome;
  }

  /** #625: audit a re-extraction run that exhausted its attempts (facts stay stale, fail-safe). */
  recordDossierReextractionFailure(chatId: string, detail: { attempts: number; triggerMessageIds: string[] }, now = Date.now()): void {
    this.recordDossierAudit(chatId, 'fact', `reextract:${chatId}`, 'reextract_failed', {
      attempts: detail.attempts, triggerCount: detail.triggerMessageIds.length,
    }, now);
  }

  // --- Drafts ---
  saveDraft(draft: AgentDraft) {
    const stmt = this.db.prepare(`
      INSERT INTO drafts (id, chat_id, incoming_message_id, incoming_text, proposed_reply, reasoning, confidence, status, created_at, tool_call, executive, expires_at, hold, claim_gate, rule_trace, prompt_stamp, intent, gate_json, poll_json, share_selection)
      VALUES ($id, $chat_id, $incoming_message_id, $incoming_text, $proposed_reply, $reasoning, $confidence, $status, $created_at, $tool_call, $executive, $expires_at, $hold, $claim_gate, $rule_trace, $prompt_stamp, $intent, $gate_json, $poll_json, $share_selection)
      ON CONFLICT(id) DO UPDATE SET
        proposed_reply = excluded.proposed_reply,
        status = excluded.status,
        tool_call = excluded.tool_call,
        expires_at = excluded.expires_at,
        hold = excluded.hold,
        claim_gate = excluded.claim_gate,
        rule_trace = excluded.rule_trace,
        prompt_stamp = excluded.prompt_stamp,
        intent = COALESCE(drafts.intent, excluded.intent),
        gate_json = COALESCE(drafts.gate_json, excluded.gate_json),
        poll_json = excluded.poll_json,
        share_selection = excluded.share_selection;
    `);

    stmt.run({
      $id: draft.id,
      $chat_id: draft.chatId,
      $incoming_message_id: draft.incomingMessageId,
      $incoming_text: draft.incomingText,
      $proposed_reply: draft.proposedReply,
      $reasoning: draft.reasoning,
      $confidence: draft.confidence,
      $status: draft.status,
      $created_at: draft.createdAt,
      $tool_call: draft.toolCall ? JSON.stringify(draft.toolCall) : null,
      $executive: draft.executive ? JSON.stringify(draft.executive) : null,
      $expires_at: draft.expiresAt ?? null,
      $hold: draft.hold ? JSON.stringify(draft.hold) : null,
      $claim_gate: draft.claimGate ? JSON.stringify(draft.claimGate) : null,
      $rule_trace: draft.ruleTrace ? JSON.stringify(draft.ruleTrace) : null,
      $prompt_stamp: draft.promptStamp ? JSON.stringify(draft.promptStamp) : null,
      $intent: draft.intent ?? null,
      $gate_json: draft.gate ? JSON.stringify(draft.gate) : null,
      $poll_json: draft.poll ? JSON.stringify(draft.poll) : null,
      $share_selection: draft.shareSelection ? JSON.stringify(draft.shareSelection) : null
    });
    this.recordDraftDecisionOutcome(draft);
  }

  /**
   * #297: every customer draft's decision is appended to draft_outcomes at save
   * time — the one choke point every draft creation path passes through.
   * Executive drafts (messages to employees) are excluded: their outcomes teach
   * the executive assistant, never the customer autopilot gate. Recording is
   * best-effort beside the draft write; a failure is logged, never fatal.
   */
  private recordDraftDecisionOutcome(draft: AgentDraft): void {
    if (draft.executive) return;
    try {
      this.draftOutcomeStore.recordDecision({
        decisionKey: draft.id,
        draftId: draft.id,
        brandId: this.brandId,
        chatId: draft.chatId,
        inboundMessageId: draft.incomingMessageId,
        intent: draft.intent ?? 'unknown',
        modelConfidence: draft.confidence,
        gateAction: draft.gate?.action ?? 'draft',
        gateReason: draft.gate?.reason ?? (draft.toolCall ? 'tool_approval_required' : 'draft_created'),
        matchedRuleId: draft.gate?.matchedRuleId ?? null,
        minConfidence: draft.gate?.minConfidence,
        agentMode: draft.gate?.agentMode,
        features: {
          ...draft.gate?.features,
          toolDraft: draft.gate?.features?.toolDraft ?? Boolean(draft.toolCall),
          replyChars: draft.gate?.features?.replyChars ?? draft.proposedReply.length
        },
        decidedAt: draft.createdAt
      });
    } catch (err: unknown) {
      logEvent('warn', 'draft_outcome_record_failed', { draft: draft.id, error: describeErrorDetail(err) });
    }
  }

  getDraftOutcomeStore(): DraftOutcomeStore {
    return this.draftOutcomeStore;
  }

  getDraft(id: string): AgentDraft | undefined {
    const row = this.db.query('SELECT * FROM drafts WHERE id = ? LIMIT 1;').get(id);
    return row === null ? undefined : decodeDraft(row);
  }

  // --- Rule traces (#321) ---

  /** Stores one turn's rule trace, keyed by the inbound message that produced it. */
  saveRuleTrace(record: { chatId: string; inboundMessageId: string; trace: DecisionRuleTrace; createdAt: number }) {
    this.db.prepare(`
      INSERT INTO rule_traces (inbound_message_id, chat_id, trace_json, created_at)
      VALUES ($inbound_message_id, $chat_id, $trace_json, $created_at)
      ON CONFLICT(inbound_message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        trace_json = excluded.trace_json,
        created_at = excluded.created_at;
    `).run({
      $inbound_message_id: record.inboundMessageId,
      $chat_id: record.chatId,
      $trace_json: JSON.stringify(record.trace),
      $created_at: record.createdAt
    });
    // Bounded per chat: the dashboard only ever reads recent turns.
    this.db.prepare(`
      DELETE FROM rule_traces WHERE chat_id = $chat_id AND inbound_message_id NOT IN (
        SELECT inbound_message_id FROM rule_traces WHERE chat_id = $chat_id ORDER BY created_at DESC LIMIT 1000
      );
    `).run({ $chat_id: record.chatId });
  }

  /** The traces for a chat's recent turns, keyed by inbound message id. */
  getRuleTraces(chatId: string, limit: number = 200): Map<string, DecisionRuleTrace> {
    const rows = this.db.query('SELECT inbound_message_id, trace_json FROM rule_traces WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?;')
      .all(chatId, Math.max(1, Math.min(Math.floor(limit) || 200, 1000)));
    const traces = new Map<string, DecisionRuleTrace>();
    for (const row of rows) {
      const record = sqliteRow(row);
      const trace = decodeRuleTrace(parseJson(optionalText(record, 'trace_json')));
      if (trace) traces.set(textColumn(record, 'inbound_message_id'), trace);
    }
    return traces;
  }

  // --- Claim-gate traces (#320) ---

  /** Stores one turn's claim-gate verdict, keyed by the inbound message that produced it.
   * Blocked verdicts persist too: the held draft carries its own copy, and this record is what
   * the sent message renders if the owner approves that draft later. */
  saveClaimGateTrace(record: { chatId: string; inboundMessageId: string; trace: ClaimGateTrace; createdAt: number }) {
    this.db.prepare(`
      INSERT INTO claim_gate_traces (inbound_message_id, chat_id, trace_json, created_at)
      VALUES ($inbound_message_id, $chat_id, $trace_json, $created_at)
      ON CONFLICT(inbound_message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        trace_json = excluded.trace_json,
        created_at = excluded.created_at;
    `).run({
      $inbound_message_id: record.inboundMessageId,
      $chat_id: record.chatId,
      $trace_json: JSON.stringify(record.trace),
      $created_at: record.createdAt
    });
    // Bounded per chat, like rule traces: the dashboard only ever reads recent turns.
    this.db.prepare(`
      DELETE FROM claim_gate_traces WHERE chat_id = $chat_id AND inbound_message_id NOT IN (
        SELECT inbound_message_id FROM claim_gate_traces WHERE chat_id = $chat_id ORDER BY created_at DESC LIMIT 1000
      );
    `).run({ $chat_id: record.chatId });
  }

  /** The claim-gate verdicts for a chat's recent turns, keyed by inbound message id. */
  getClaimGateTraces(chatId: string, limit: number = 200): Map<string, ClaimGateTrace> {
    const rows = this.db.query('SELECT inbound_message_id, trace_json FROM claim_gate_traces WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?;')
      .all(chatId, Math.max(1, Math.min(Math.floor(limit) || 200, 1000)));
    const traces = new Map<string, ClaimGateTrace>();
    for (const row of rows) {
      const record = sqliteRow(row);
      const trace = decodeClaimGate(parseJson(optionalText(record, 'trace_json')));
      if (trace) traces.set(textColumn(record, 'inbound_message_id'), trace);
    }
    return traces;
  }

  /** #320 backfill source: every draft still carrying a claim-gate record, oldest first.
   * Drafts whose stored gate record no longer decodes are skipped, never guessed at. */
  listClaimGateDrafts(chatId?: string): AgentDraft[] {
    const rows = chatId
      ? this.db.query('SELECT * FROM drafts WHERE claim_gate IS NOT NULL AND chat_id = ? ORDER BY created_at ASC, id ASC;').all(chatId)
      : this.db.query('SELECT * FROM drafts WHERE claim_gate IS NOT NULL ORDER BY chat_id ASC, created_at ASC, id ASC;').all();
    return rows.map(decodeDraft).filter((draft) => draft.claimGate !== undefined);
  }

  /** #320 backfill audit: appends one run record (counts only) and bounds the ledger. */
  recordClaimBackfillRun(record: ClaimBackfillRunRecord) {
    this.db.prepare(`
      INSERT INTO claim_backfill_runs (id, actor, dry_run, started_at, finished_at, batch_size, cursor, next_cursor, done, counts_json)
      VALUES ($id, $actor, $dry_run, $started_at, $finished_at, $batch_size, $cursor, $next_cursor, $done, $counts_json)
      ON CONFLICT(id) DO NOTHING;
    `).run({
      $id: record.id,
      $actor: record.actor,
      $dry_run: record.dryRun ? 1 : 0,
      $started_at: record.startedAt,
      $finished_at: record.finishedAt,
      $batch_size: record.batchSize,
      $cursor: record.cursor ?? null,
      $next_cursor: record.nextCursor ?? null,
      $done: record.done ? 1 : 0,
      $counts_json: JSON.stringify(record.counts),
    });
    this.db.prepare(`
      DELETE FROM claim_backfill_runs WHERE id NOT IN (
        SELECT id FROM claim_backfill_runs ORDER BY started_at DESC LIMIT 200
      );
    `).run();
  }

  /** The most recent backfill run, when one has ever run. */
  getLatestClaimBackfillRun(): ClaimBackfillRunRecord | undefined {
    return this.listClaimBackfillRuns(1)[0];
  }

  /** Recent backfill runs, newest first. Malformed rows read as absent. */
  listClaimBackfillRuns(limit: number = 20): ClaimBackfillRunRecord[] {
    const rows = this.db.query('SELECT * FROM claim_backfill_runs ORDER BY started_at DESC LIMIT ?;')
      .all(Math.max(1, Math.min(Math.floor(limit) || 20, 200)));
    const runs: ClaimBackfillRunRecord[] = [];
    for (const row of rows) {
      const run = decodeClaimBackfillRun(row);
      if (run) runs.push(run);
    }
    return runs;
  }

  // --- Continuous rule windows (#321) ---

  /** This chat's open continuous-rule windows, keyed by rule id. */
  getRuleWindows(chatId: string): Map<string, { turnsRemaining: number; continuousTurns: number; lastFiredAt: number }> {
    const rows = this.db.query('SELECT rule_id, turns_remaining, continuous_turns, last_fired_at FROM rule_windows WHERE chat_id = ?;')
      .all(chatId);
    const windows = new Map<string, { turnsRemaining: number; continuousTurns: number; lastFiredAt: number }>();
    for (const row of rows) {
      const record = sqliteRow(row);
      const turnsRemaining = record.turns_remaining;
      const continuousTurns = record.continuous_turns;
      if (typeof turnsRemaining !== 'number' || !Number.isInteger(turnsRemaining) || turnsRemaining <= 0) continue;
      if (typeof continuousTurns !== 'number' || !Number.isInteger(continuousTurns) || continuousTurns <= 1) continue;
      windows.set(textColumn(record, 'rule_id'), {
        turnsRemaining,
        continuousTurns,
        lastFiredAt: typeof record.last_fired_at === 'number' ? record.last_fired_at : 0
      });
    }
    return windows;
  }

  /**
   * Replaces a chat's windows with the set the last turn resolved to, in one transaction: a
   * window that expired or whose rule was edited away is deleted, never left behind. Bounded
   * per chat; a chat cannot accumulate windows past the rule cap by much, and the bound keeps a
   * corrupt write from growing the table without limit.
   */
  saveRuleWindows(
    chatId: string,
    windows: ReadonlyArray<{ ruleId: string; turnsRemaining: number; continuousTurns: number }>,
    now: number
  ) {
    const bounded = windows
      .filter((window) => Number.isInteger(window.turnsRemaining) && window.turnsRemaining > 0
        && Number.isInteger(window.continuousTurns) && window.continuousTurns > 1)
      .slice(0, 64);
    const write = this.db.transaction(() => {
      this.db.prepare('DELETE FROM rule_windows WHERE chat_id = $chat_id;').run({ $chat_id: chatId });
      for (const window of bounded) {
        this.db.prepare(`
          INSERT INTO rule_windows (chat_id, rule_id, turns_remaining, continuous_turns, last_fired_at, updated_at)
          VALUES ($chat_id, $rule_id, $turns_remaining, $continuous_turns, $last_fired_at, $updated_at);
        `).run({
          $chat_id: chatId,
          $rule_id: window.ruleId,
          $turns_remaining: window.turnsRemaining,
          $continuous_turns: window.continuousTurns,
          $last_fired_at: now,
          $updated_at: now
        });
      }
    });
    write();
  }

  /** #415: expire due held drafts; idempotent, returns the ids expired by this call. */
  expirePendingDrafts(now: number = Date.now()): string[] {
    const rows = this.db.query('SELECT id FROM drafts WHERE status = "pending" AND expires_at IS NOT NULL AND expires_at <= ?;').all(now);
    const ids = rows.map((row) => textColumn(sqliteRow(row), 'id'));
    if (ids.length > 0) {
      this.db.run('UPDATE drafts SET status = "expired" WHERE status = "pending" AND expires_at IS NOT NULL AND expires_at <= ?;', [now]);
      for (const id of ids) this.recordDraftOwnerOutcome(id, 'expired', 'draft_expiry_sweep', now);
    }
    return ids;
  }

  /** #297: appends an owner outcome for a draft transition; best-effort beside the transition. */
  private recordDraftOwnerOutcome(draftId: string, outcome: 'rejected' | 'expired', source: string, now: number): void {
    try {
      // A draft pending across the upgrade has no decision row yet; backfill
      // one from the draft itself so its label is not lost (idempotent).
      const draft = this.getDraft(draftId);
      if (draft && !draft.executive) this.recordDraftDecisionOutcome(draft);
      this.draftOutcomeStore.recordOwnerOutcome({ decisionKey: draftId, outcome, source, decidedAt: now });
    } catch (err: unknown) {
      logEvent('warn', 'draft_outcome_record_failed', { draft: draftId, error: describeErrorDetail(err) });
    }
  }

  /** #415: annotate a still-pending draft as held; a decided draft is never re-held. */
  setDraftHold(id: string, hold: AgentDraft['hold'], expiresAt?: number): AgentDraft | undefined {
    if (!hold) return undefined;
    const changed = this.db.prepare(
      'UPDATE drafts SET hold = ?, expires_at = ? WHERE id = ? AND status = "pending";'
    ).run(JSON.stringify(hold), expiresAt ?? null, id);
    return changed.changes === 1 ? this.getDraft(id) : undefined;
  }

  /** #415: a newer turn or an owner send supersedes earlier held drafts for the chat. */
  expireHeldDraftsForChat(chatId: string, exceptId?: string, createdThrough = Number.MAX_SAFE_INTEGER): string[] {
    const rows = this.db.query(`
      UPDATE drafts SET status = 'expired'
      WHERE status = 'pending' AND hold IS NOT NULL AND chat_id = ?
        AND created_at <= ? AND (? IS NULL OR id != ?)
      RETURNING id;
    `).all(chatId, createdThrough, exceptId ?? null, exceptId ?? null);
    const ids = rows.map((row) => textColumn(sqliteRow(row), 'id'));
    for (const id of ids) this.recordDraftOwnerOutcome(id, 'expired', 'draft_superseded', Date.now());
    return ids;
  }

  getPendingDrafts(chatId?: string): AgentDraft[] {
    this.expirePendingDrafts();
    const rows = chatId
      ? this.db.query('SELECT * FROM drafts WHERE status = "pending" AND chat_id = ? ORDER BY created_at DESC;').all(chatId)
      : this.db.query('SELECT * FROM drafts WHERE status = "pending" ORDER BY created_at DESC;').all();
    return rows.map(decodeDraft);
  }

  updateDraftStatus(id: string, status: AgentDraft['status'], newReply?: string): AgentDraft | undefined {
    // An expired draft is terminal: later transitions never revive or rewrite it.
    const before = this.getDraft(id);
    if (before?.status === 'expired') return before;
    if (newReply) {
      this.db.run('UPDATE drafts SET status = ?, proposed_reply = ? WHERE id = ?;', [status, newReply, id]);
    } else {
      this.db.run('UPDATE drafts SET status = ? WHERE id = ?;', [status, id]);
    }
    // #297: a rejection or expiry decided through this choke point (API, MCP,
    // approval races) is the owner's label for the draft's decision.
    if (before?.status === 'pending' && (status === 'rejected' || status === 'expired')) {
      this.recordDraftOwnerOutcome(id, status, 'draft_status_transition', Date.now());
    }
    return this.getDraft(id);
  }

  saveContactMemory(
    brandId: string,
    jid: string,
    content: string,
    createdAt: number = Date.now()
  ): { id: string; brand_id: string; jid: string; content: string; created_at: number } {
    const id = crypto.randomUUID();
    this.db.run(
      'INSERT INTO contact_memories (id, brand_id, jid, content, created_at) VALUES (?, ?, ?, ?, ?);',
      [id, brandId, jid, content, createdAt]
    );
    return { id, brand_id: brandId, jid, content, created_at: createdAt };
  }

  getContactMemories(
    brandId: string,
    jid: string,
    asOfTimestamp?: number
  ): Array<{ id: string; brand_id: string; jid: string; content: string; created_at: number }> {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const rows = hasCutoff
      ? this.db.query(
          'SELECT * FROM contact_memories WHERE brand_id = ? AND jid = ? AND created_at <= ? ORDER BY created_at ASC;'
        ).all(brandId, jid, asOfTimestamp)
      : this.db.query(
          'SELECT * FROM contact_memories WHERE brand_id = ? AND jid = ? ORDER BY created_at ASC;'
        ).all(brandId, jid);

    return rows.map((value) => {
      const row = sqliteRow(value);
      return {
        id: textColumn(row, 'id'),
        brand_id: textColumn(row, 'brand_id'),
        jid: textColumn(row, 'jid'),
        content: textColumn(row, 'content'),
        created_at: numberColumn(row, 'created_at')
      };
    });
  }

  deleteContactMemory(brandId: string, jid: string, memoryId: string): boolean {
    const res = this.db.run(
      'DELETE FROM contact_memories WHERE id = ? AND brand_id = ? AND jid = ?;',
      [memoryId, brandId, jid]
    );
    return res.changes > 0;
  }

  clearContactMemories(brandId: string, jid: string): number {
    const res = this.db.run(
      'DELETE FROM contact_memories WHERE brand_id = ? AND jid = ?;',
      [brandId, jid]
    );
    return res.changes;
  }

  // --- Learning States & Reflections ---

  saveLearningState(brandId: string, stateType: 'workbook' | 'notebook', content: string): void {
    const id = `${brandId}:${stateType}`;
    const now = Date.now();
    const existing = this.db.query('SELECT version FROM learning_states WHERE id = ? LIMIT 1').get(id);
    const version = existing === null ? 1 : (optionalNumber(sqliteRow(existing), 'version') ?? 0) + 1;

    this.db.prepare(`
      INSERT INTO learning_states (id, brand_id, state_type, content, version, updated_at)
      VALUES ($id, $brand_id, $state_type, $content, $version, $updated_at)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        version = excluded.version,
        updated_at = excluded.updated_at;
    `).run({
      $id: id,
      $brand_id: brandId,
      $state_type: stateType,
      $content: content,
      $version: version,
      $updated_at: now
    });
  }

  getLearningState(brandId: string, stateType: 'workbook' | 'notebook'): { content: string; version: number; updatedAt: number } | undefined {
    const id = `${brandId}:${stateType}`;
    const result = this.db.query('SELECT content, version, updated_at FROM learning_states WHERE id = ? LIMIT 1').get(id);
    if (result === null) return undefined;
    const row = sqliteRow(result);
    return {
      content: textColumn(row, 'content'),
      version: optionalNumber(row, 'version') ?? 1,
      updatedAt: numberColumn(row, 'updated_at')
    };
  }

  saveReflectionRun(record: {
    id?: string;
    brandId?: string;
    chatId: string;
    triggerReason: string;
    inputMessageCount: number;
    selfCorrectionsCount?: number;
    rulesAdded?: number;
    factsAdded?: number;
    summary?: string;
  }): void {
    const id = record.id || `refl_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    this.db.prepare(`
      INSERT INTO learning_reflections (
        id, brand_id, chat_id, trigger_reason, input_message_count,
        self_corrections_count, rules_added, facts_added, summary, created_at
      ) VALUES (
        $id, $brand_id, $chat_id, $trigger_reason, $input_message_count,
        $self_corrections_count, $rules_added, $facts_added, $summary, $created_at
      )
    `).run({
      $id: id,
      $brand_id: record.brandId || 'default',
      $chat_id: record.chatId,
      $trigger_reason: record.triggerReason,
      $input_message_count: record.inputMessageCount,
      $self_corrections_count: record.selfCorrectionsCount || 0,
      $rules_added: record.rulesAdded || 0,
      $facts_added: record.factsAdded || 0,
      $summary: record.summary || null,
      $created_at: Date.now()
    });
  }

  getReflectionRuns(chatId?: string, limit = 20): Array<{
    id: string;
    brand_id: string;
    chat_id: string;
    trigger_reason: string;
    input_message_count: number;
    self_corrections_count: number;
    rules_added: number;
    facts_added: number;
    summary: string | null;
    created_at: number;
  }> {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit || 20)));
    const rows = chatId
      ? this.db.query('SELECT * FROM learning_reflections WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?;').all(chatId, boundedLimit)
      : this.db.query('SELECT * FROM learning_reflections ORDER BY created_at DESC LIMIT ?;').all(boundedLimit);
    return rows.map(decodeReflection);
  }

  getFoldRepository(): FoldRepository {
    return this.foldRepository;
  }

  getEnterpriseMemoryStore(): EnterpriseMemoryStore {
    return this.enterpriseMemory;
  }

  getEntityGraphStore(): EntityGraphStore {
    return this.entityGraph;
  }

  getPredictiveScoreStore(): PredictiveScoreStore {
    return this.predictiveScores;
  }

  /** #221 slice 2: imported integration manifest drafts. */
  getIntegrationDraftStore(): IntegrationDraftStore {
    return this.integrationDrafts;
  }

  /** #223: approval, activation, revocation and rollback of exact integration revisions. */
  getIntegrationLifecycleStore(): IntegrationLifecycleStore {
    return this.integrationLifecycle;
  }

  getMclBus(): MetadataChangeLogBus {
    return this.mclBus;
  }

  getAspectMemoryStore(): AspectMemoryStore {
    return this.aspectMemory;
  }

  getExperienceLedger(): ExperienceEvolutionLedger {
    return this.experienceLedger;
  }

  createOwnerAgenda(brand: string, isKnownContact: (chatId: string) => boolean,
    deps?: ConstructorParameters<typeof OwnerAgenda>[4]): OwnerAgenda {
    return new OwnerAgenda(this.db, brand, isKnownContact, Date.now, deps);
  }

  getSendLedger(): SendLedger {
    return this.sendLedger;
  }

  getOutboundBudgetStore(): OutboundBudgetStore {
    return this.outboundBudgetStore;
  }

  getWebhookArchive(): WebhookArchiveStore {
    return this.webhookArchive;
  }

  getInboundJobLedger(): InboundJobLedger {
    return this.inboundJobLedger;
  }

  getTransportHealthStore(): TransportHealthStore {
    return this.transportHealth;
  }

  /**
   * #451: a real liveness probe — an actual round-trip query plus the
   * recorded schema versions. Throws when the database cannot answer; the
   * caller classifies the failure. A database that answers but records no
   * schema version was never migrated by this app.
   */
  probeDatabase(): { schemaVersions: SchemaVersion[] } {
    this.db.query('SELECT 1').get();
    return { schemaVersions: readSchemaVersions(this.db) };
  }

  getBroadcastStore(): BroadcastStore {
    return this.broadcastStore;
  }

  /** #499: durable WhatsApp Status posts. */
  getStatusStore(): StatusStore {
    return this.statusStore;
  }

  getMetaTemplateStore(): MetaTemplateStore {
    return this.metaTemplateStore;
  }

  getCrmStore(): CrmStore {
    return this.crmStore;
  }

  /** #504: Chatwoot bridge state on the shared connection (durable-sink atomicity). */
  getChatwootStore(): ChatwootStore {
    return this.chatwootStore;
  }

  /** #456: Jev fast-decision observations + lifecycle state. */
  getFastDecisionStore(): FastDecisionStore {
    return this.fastDecisionStore;
  }

  /** #214: insert-only decision envelopes captured at decision time. */
  getDecisionEnvelopeStore(): DecisionEnvelopeStore {
    return this.decisionEnvelopeStore;
  }

  /** #215: the durable AI usage ledger; spend survives restarts and is never evicted. */
  getUsageLedger(): AiUsageLedger {
    return this.usageLedger;
  }

  /** #215: durable budget policies and incidents, shared by admission and the owner routes. */
  getBudgetPolicyStore(): BudgetPolicyStore {
    return this.budgetPolicyStore;
  }

  getIdempotencyReceipts(): IdempotencyReceiptStore {
    return this.idempotencyReceipts;
  }

  /** #500: durable inbound call log. */
  getCallLogStore(): CallLogStore {
    return this.callLogStore;
  }

  /** #501: durable group metadata + invite lifecycle store. */
  getGroupStore(): GroupStore {
    return this.groupStore;
  }

  /** #493: durable onWhatsApp verification cache. */
  getWhatsAppVerificationStore(): WhatsAppVerificationStore {
    return this.whatsappVerificationStore;
  }

  /** #493: whether this chat ever produced a stored inbound message (registration proof). */
  hasInboundMessage(chatId: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 AS found FROM messages WHERE chat_id = ? AND is_from_me = 0 LIMIT 1',
    ).get(chatId);
    return row !== null;
  }

  /** #497: durable native polls (definitions, secrets, votes). */
  getPollStore(): PollStore {
    return this.pollStore;
  }

  /**
   * #500: a call timeline entry's text tracks the call outcome (ringing →
   * missed/rejected/answered). Only call rows are rewritable this way; chat
   * message text stays immutable outside the edit flows. The chat list's
   * last-message preview follows when the call entry is still the latest.
   */
  updateCallMessageText(chatId: string, messageId: string, text: string): boolean {
    const updated = this.db.prepare(
      "UPDATE messages SET text = ? WHERE chat_id = ? AND id = ? AND type = 'call'"
    ).run(text, chatId, messageId);
    if (updated.changes === 0) return false;
    const message = this.getMessage(chatId, messageId);
    if (message) {
      this.db.prepare(
        'UPDATE chats SET last_message = ? WHERE id = ? AND COALESCE(last_timestamp, 0) <= ?'
      ).run(text, chatId, message.timestamp);
    }
    return true;
  }

  /** Read-side handle for the durable inbound work ledger. */
  get inboundJobs(): InboundJobLedger {
    return this.inboundJobLedger;
  }

  /**
   * WA-005: persist an inbound message and, when eligible, its response job
   * in ONE transaction. A crash after this call can no longer leave the
   * message stored with its work lost: the pending job survives and a
   * recovery pass re-drives it exactly once.
   */
  saveInboundMessageWithJob(
    msg: ChatMessage,
    options: InboundMessageOptions,
    now = Date.now()
  ): {
    message?: ChatMessage; job?: InboundJob; created: boolean; isNew: boolean; reopened: boolean; firstInboundClaimed: boolean;
    correction?: { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string };
    coverage?: HistoryCoverage; coverageChanged?: boolean;
  } {
    // #580: historical deliveries never enter the live persist path, whose
    // unread bump and last-message overwrite corrupt backfilled chats.
    if (options.historical) {
      const ingested = this.ingestHistoricalMessage(msg, options.historical, { nameHint: options.nameHint, now });
      return {
        message: ingested.message, created: false, isNew: ingested.isNew,
        reopened: false, firstInboundClaimed: false,
        coverage: ingested.coverage, coverageChanged: ingested.coverageChanged,
      };
    }
    const persist = () => {
      // A replayed delivery must not re-run saveMessage (it would bump the
      // chat unread counter and broadcast state the original delivery set).
      const existing = this.getMessage(msg.chatId, msg.id);
      // #580: a live re-delivery of a history-first row merges provenance
      // to live without re-running the live side effects.
      if (existing && existing.ingestProvenance !== 'live') {
        this.db.run("UPDATE messages SET provenance = 'live' WHERE chat_id = ? AND id = ?;", [msg.chatId, msg.id]);
        this.refreshHistoryCoverage(msg.chatId, 'live', now);
      }
      const lifecycle = existing ? { reopened: false, firstInboundClaimed: false } : this.saveMessage(msg, options.trackLifecycle === true && msg.nativeChoice === undefined);
      const message = this.getMessage(msg.chatId, msg.id);
      if (!message) return { message: undefined, created: false, isNew: false, ...lifecycle };
      if (!options.createJob || message.nativeChoice) return { message, created: false, isNew: !existing, ...lifecycle };
      // #461: a booking tap's selection is not a stored column; carry it into
      // the job payload so a recovered job still resolves deterministically.
      if (msg.interactiveSelection && isInteractiveSelection(msg.interactiveSelection)) {
        message.interactiveSelection = msg.interactiveSelection;
      }
      const { job, created } = this.inboundJobLedger.createJobInTransaction(message, now, options.provenance);
      return { message, job, created, isNew: !existing, ...lifecycle };
    };
    // Older Bun type declarations omit the return value of immediate().
    let result: ReturnType<typeof persist> | undefined;
    this.db.transaction(() => {
      result = persist();
    }).immediate();
    if (result === undefined) throw new Error('Inbound message transaction did not run');
    return result;
  }

  closeForTesting(): void {
    this.db.close();
  }

  private deleteAgendaReservations(chatId?: string): boolean {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_reservations'").get()) return false;
    if (chatId === undefined) this.db.run('DELETE FROM agenda_reservations');
    else this.db.run('DELETE FROM agenda_reservations WHERE contact_id=?', [chatId]);
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_waitlist'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_waitlist');
      else this.db.run('DELETE FROM agenda_waitlist WHERE contact_id=?', [chatId]);
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_payments'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_payments');
      else this.db.run('DELETE FROM agenda_payments WHERE contact_id=?', [chatId]);
    }
    // #461 public waitlist: visitor rows key on a pub: hash, so a per-chat
    // erasure matches by phone digits (the WhatsApp number they joined with)
    // and offer deliveries by their chat id.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_public_waitlist'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_public_waitlist');
      else {
        const digits = (chatId.split('@')[0] ?? '').replace(/\D/g, '');
        this.db.run("DELETE FROM agenda_public_waitlist WHERE replace(replace(phone,'+',''),' ','')=?", [digits]);
      }
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_public_offer_deliveries'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_public_offer_deliveries');
      else this.db.run('DELETE FROM agenda_public_offer_deliveries WHERE chat_id=?', [chatId]);
    }
    // #461 template fallback: outbound reminder/offer rows key on chat id.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_outbound'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_outbound');
      else this.db.run('DELETE FROM agenda_outbound WHERE chat_id=?', [chatId]);
    }
    // #461 booking lane: in-chat booking offers key on chat id.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_booking_offers'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_booking_offers');
      else this.db.run('DELETE FROM agenda_booking_offers WHERE chat_id=?', [chatId]);
    }
    return true;
  }

  /**
   * Deletes a single chat and all associated data (messages, folds, drafts, dossier, memories, intents)
   */
  deleteChat(chatId: string): boolean {
    const orphaned = this.mediaDescriptors.deleteForChat(chatId);
    const transaction = this.db.transaction(() => {
      this.deleteAgendaReservations(chatId);
      this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM message_edits WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_folds WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM drafts WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM draft_outcomes WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_dossiers WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM dossier_fact_audit WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_memories WHERE jid = ?').run(chatId);
      this.db.prepare('DELETE FROM learning_reflections WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM send_intents WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_lifecycle_events WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM rule_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM claim_gate_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM history_coverage WHERE chat_id = ?').run(chatId);
      const res = this.db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
      return res.changes > 0;
    });
    const deleted = transaction();
    this.removeOrphanedMediaBytes(orphaned);
    return deleted;
  }

  /**
   * Fold one chat into another: the conversation a contact had under a WhatsApp LID before
   * their phone number was known joins the chat under that number, so the owner sees one
   * chat, not two. History, drafts, dossier, memories and per-chat context move; rows the
   * target already has (same key) are kept as they are. Send and inbound ledgers keep the
   * id they were written under: they are an audit trail, not the conversation.
   * Returns false when there is nothing to merge.
   */
  mergeChat(fromId: string, toId: string): boolean {
    if (!fromId || !toId || fromId === toId) return false;
    const merge = this.db.transaction(() => {
      const from = this.db.query('SELECT * FROM chats WHERE id = ?').get(fromId);
      if (!isRecordValue(from)) return false;
      const tables = new Set(this.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((row) => (isRecordValue(row) && typeof row.name === 'string' ? row.name : '')));
      const moves: Array<[string, string]> = [
        ['messages', 'chat_id'], ['messages', 'sender'], ['drafts', 'chat_id'], ['draft_outcomes', 'chat_id'],
        ['conversation_folds', 'chat_id'], ['conversation_fold_messages', 'chat_id'],
        ['contact_dossiers', 'chat_id'], ['dossier_fact_audit', 'chat_id'], ['contact_memories', 'jid'], ['learning_reflections', 'chat_id'],
        ['chat_pre_resolved_context', 'chat_id'], ['predictive_scores', 'chat_id'],
        ['experience_trajectories', 'chat_id'], ['crm_contact_tags', 'chat_id'], ['broadcast_opt_outs', 'chat_id'],
        ['conversation_lifecycle_events', 'chat_id'], ['message_edits', 'chat_id'],
        ['rule_traces', 'chat_id'], ['claim_gate_traces', 'chat_id'],
        ['media_descriptors', 'chat_id'],
      ];
      for (const [table, column] of moves) {
        if (!tables.has(table)) continue;
        this.db.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId);
      }
      const to = this.db.query('SELECT * FROM chats WHERE id = ?').get(toId);
      if (!isRecordValue(to)) {
        this.db.prepare('UPDATE chats SET id = ?, phone_number = COALESCE(phone_number, ?) WHERE id = ?')
          .run(toId, `+${toId.replace(/@.*/, '')}`, fromId);
        this.db.prepare('UPDATE OR IGNORE history_coverage SET chat_id = ? WHERE chat_id = ?').run(toId, fromId);
        return true;
      }
      // The LID chat carries the name and the owner's settings; a number-only name never wins.
      const fromName = typeof from.name === 'string' ? from.name : '';
      const toName = typeof to.name === 'string' ? to.name : '';
      const name = fromName && !/^\+?\d+$/.test(fromName) && (!toName || /^\+?\d+$/.test(toName)) ? fromName : toName;
      const fromTs = typeof from.last_timestamp === 'number' ? from.last_timestamp : 0;
      const toTs = typeof to.last_timestamp === 'number' ? to.last_timestamp : 0;
      // #419: the merged thread keeps the most-attentive lifecycle state and the earliest
      // first-inbound/first-response measurements from either side.
      const fromChat = decodeChat(from);
      const toChat = decodeChat(to);
      const mergedStatus = mostAttentiveStatus(fromChat.conversationStatus ?? 'open', toChat.conversationStatus ?? 'open');
      const earlierResponse = [fromChat, toChat]
        .filter((c) => c.firstResponseAt !== undefined)
        .toSorted((a, b) => (a.firstResponseAt ?? 0) - (b.firstResponseAt ?? 0))[0];
      this.db.prepare(`
        UPDATE chats SET name = ?, unread_count = COALESCE(unread_count, 0) + ?,
          last_message = ?, last_timestamp = ?, agent_mode = COALESCE(?, agent_mode), avatar_url = COALESCE(avatar_url, ?),
          conversation_status = ?, assignee = COALESCE(assignee, ?),
          status_changed_at = ?, resolved_at = ?, reopened_at = ?,
          reopen_count = COALESCE(reopen_count, 0) + ?, lifecycle_version = lifecycle_version + 1,
          first_inbound_at = ?, first_response_at = ?, first_response_kind = ?, first_human_response_at = ?
        WHERE id = ?
      `).run(name, typeof from.unread_count === 'number' ? from.unread_count : 0,
        lastMessageOf(toTs >= fromTs ? to : from), Math.max(fromTs, toTs),
        typeof from.agent_mode === 'string' ? from.agent_mode : null, typeof from.avatar_url === 'string' ? from.avatar_url : null,
        mergedStatus, fromChat.assignee ?? null,
        maxDefined(fromChat.statusChangedAt, toChat.statusChangedAt),
        mergedStatus === 'resolved' ? maxDefined(fromChat.resolvedAt, toChat.resolvedAt) : (toChat.resolvedAt ?? fromChat.resolvedAt ?? null),
        maxDefined(fromChat.reopenedAt, toChat.reopenedAt),
        fromChat.reopenCount ?? 0,
        minDefined(fromChat.firstInboundAt, toChat.firstInboundAt),
        earlierResponse?.firstResponseAt ?? null, earlierResponse?.firstResponseKind ?? null,
        minDefined(fromChat.firstHumanResponseAt, toChat.firstHumanResponseAt),
        toId);
      this.db.prepare('DELETE FROM chats WHERE id = ?').run(fromId);
      // #580: coverage follows the messages; the source row goes and the
      // survivor's watermark is recomputed from the merged history.
      this.db.prepare('DELETE FROM history_coverage WHERE chat_id = ?').run(fromId);
      this.refreshHistoryCoverage(toId, 'history', Date.now());
      return true;
    });
    return merge();
  }

  /** Record counts for one chat id, for merge previews and backfill reports. */
  countChatRecords(chatId: string): ChatRecordCounts {
    const tables = new Set(this.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => (isRecordValue(row) && typeof row.name === 'string' ? row.name : '')));
    const count = (table: string, column: string): number => {
      if (!tables.has(table)) return 0;
      const row = this.db.query(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`).get(chatId);
      return isRecordValue(row) && typeof row.c === 'number' ? row.c : 0;
    };
    return {
      chatExists: count('chats', 'id') > 0,
      dossierExists: count('contact_dossiers', 'chat_id') > 0,
      messages: count('messages', 'chat_id'),
      drafts: count('drafts', 'chat_id'),
      folds: count('conversation_folds', 'chat_id'),
      contactMemories: count('contact_memories', 'jid'),
      tags: count('crm_contact_tags', 'chat_id'),
      broadcastRecipients: count('broadcast_recipients', 'chat_id'),
      optedOut: count('broadcast_opt_outs', 'chat_id') > 0,
    };
  }

  /**
   * Merge one contact identity into another (#414): the field-merged dossier
   * (computed by the CRM merge planner) lands on the survivor, then every
   * contact-keyed record moves in one transaction — messages (history and
   * sender), drafts, folds, memories, tags, broadcast recipients, sales and
   * task rows, enterprise-memory scopes and the entity-graph customer node.
   * Consent is restrictive: an opt-out on either side survives, and the
   * least-automated chat mode wins. Send/inbound ledgers keep the id they
   * were written under (audit trail, as in mergeChat). Returns null when the
   * source has neither a chat nor a dossier.
   */
  mergeContact(fromId: string, toId: string, mergedDossier: ContactDossier): ContactMergeMoveCounts | null {
    if (!fromId || !toId || fromId === toId) return null;
    const merge = this.db.transaction((): ContactMergeMoveCounts | null => {
      const tables = new Set(this.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((row) => (isRecordValue(row) && typeof row.name === 'string' ? row.name : '')));
      const fromChat = this.db.query('SELECT * FROM chats WHERE id = ?').get(fromId);
      const fromDossier = this.db.query('SELECT chat_id FROM contact_dossiers WHERE chat_id = ?').get(fromId);
      if (!isRecordValue(fromChat) && !isRecordValue(fromDossier)) return null;

      const counts: ContactMergeMoveCounts = {
        messages: 0, messageSenders: 0, drafts: 0, folds: 0, foldMessages: 0,
        contactMemories: 0, learningReflections: 0, tagsMoved: 0, tagsDeduped: 0,
        recipientsMoved: 0, recipientsDeduped: 0, otherRecordsMoved: 0, otherRecordsDeduped: 0,
        optOutPreserved: false, chatRenamed: false, chatsMerged: false,
      };

      this.saveDossier({ ...mergedDossier, chatId: toId });

      const movePlain = (table: string, column: string): number => {
        if (!tables.has(table)) return 0;
        return this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId).changes;
      };
      // Key-conflicting rows (same tag, same score slot, …) dedupe onto the
      // survivor's row; leftovers are deleted so no record stays keyed to a
      // dead chat id (which would also escape contact erasure by survivor).
      const moveDeduping = (table: string, column: string): { moved: number; deduped: number } => {
        if (!tables.has(table)) return { moved: 0, deduped: 0 };
        const moved = this.db.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId).changes;
        const deduped = this.db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(fromId).changes;
        return { moved, deduped };
      };

      counts.messages = movePlain('messages', 'chat_id');
      counts.messageSenders = movePlain('messages', 'sender');
      counts.drafts = movePlain('drafts', 'chat_id');
      counts.folds = movePlain('conversation_folds', 'chat_id');
      counts.foldMessages = movePlain('conversation_fold_messages', 'chat_id');
      counts.contactMemories = movePlain('contact_memories', 'jid');
      counts.learningReflections = movePlain('learning_reflections', 'chat_id');

      const tags = moveDeduping('crm_contact_tags', 'chat_id');
      counts.tagsMoved = tags.moved;
      counts.tagsDeduped = tags.deduped;

      const genericMoves: Array<[string, string]> = [
        ['chat_pre_resolved_context', 'chat_id'], ['predictive_scores', 'chat_id'],
        ['experience_trajectories', 'chat_id'], ['sales_deals', 'chat_id'],
        ['task_claims', 'chat_id'], ['initiated_conversations', 'chat_id'],
        ['inbound_planner_turns', 'chat_id'], ['rsi_transitions', 'chat_id'],
        ['enterprise_memories', 'scope_id'], ['enterprise_memory_events', 'scope_id'],
        ['memory_entities', 'scope_id'], ['memory_relationships', 'scope_id'],
        ['memory_exclusive_relations', 'scope_id'], ['memory_graph_versions', 'scope_id'],
      ];
      for (const [table, column] of genericMoves) {
        const result = moveDeduping(table, column);
        counts.otherRecordsMoved += result.moved;
        counts.otherRecordsDeduped += result.deduped;
      }

      // Entity graph: the customer node is `customer:<chatId>`; rewire its
      // edges to the survivor node, then fold the node itself.
      if (tables.has('kg_entities') && tables.has('kg_edges')) {
        const fromEntity = `customer:${fromId}`;
        const toEntity = `customer:${toId}`;
        for (const column of ['source_id', 'target_id']) {
          const rewired = moveDedupingKg(this.db, column, fromEntity, toEntity);
          counts.otherRecordsMoved += rewired.moved;
          counts.otherRecordsDeduped += rewired.deduped;
        }
        const movedEntity = this.db.prepare(
          'UPDATE OR IGNORE kg_entities SET id = ?, external_key = ? WHERE id = ?',
        ).run(toEntity, toId, fromEntity).changes;
        if (movedEntity === 0) {
          this.db.prepare('DELETE FROM kg_entities WHERE id = ?').run(fromEntity);
          counts.otherRecordsDeduped += 1;
        } else {
          counts.otherRecordsMoved += movedEntity;
        }
      }

      // Broadcast recipients: UNIQUE(campaign_id, chat_id) — pair-merge rows
      // for the same campaign, keeping the most advanced delivery state and
      // the restrictive opted_out status when either side opted out.
      if (tables.has('broadcast_recipients')) {
        const fromRecipients = this.db.query('SELECT * FROM broadcast_recipients WHERE chat_id = ?').all(fromId);
        for (const raw of fromRecipients) {
          if (!isRecordValue(raw) || typeof raw.id !== 'string' || typeof raw.campaign_id !== 'string') continue;
          const pair = this.db.query('SELECT * FROM broadcast_recipients WHERE campaign_id = ? AND chat_id = ?').get(raw.campaign_id, toId);
          if (!isRecordValue(pair) || typeof pair.id !== 'string') {
            this.db.prepare('UPDATE broadcast_recipients SET chat_id = ? WHERE id = ?').run(toId, raw.id);
            counts.recipientsMoved += 1;
            continue;
          }
          const merged = mergeRecipientRows(pair, raw);
          this.db.prepare(`UPDATE broadcast_recipients SET status = ?, provider_message_id = ?,
            sent_at = ?, delivered_at = ?, read_at = ?, replied_at = ?, follow_up_count = ?,
            next_follow_up_at = ?, error = ?, updated_at = ? WHERE id = ?`).run(
            merged.status, merged.providerMessageId, merged.sentAt, merged.deliveredAt,
            merged.readAt, merged.repliedAt, merged.followUpCount, merged.nextFollowUpAt,
            merged.error, Date.now(), pair.id,
          );
          this.db.prepare('DELETE FROM broadcast_recipients WHERE id = ?').run(raw.id);
          counts.recipientsDeduped += 1;
        }
      }

      // Opt-outs: most restrictive consent wins; earliest opt-out time kept.
      if (tables.has('broadcast_opt_outs')) {
        const fromOptOut = this.db.query('SELECT * FROM broadcast_opt_outs WHERE chat_id = ?').get(fromId);
        const toOptOut = this.db.query('SELECT * FROM broadcast_opt_outs WHERE chat_id = ?').get(toId);
        counts.optOutPreserved = isRecordValue(fromOptOut) || isRecordValue(toOptOut);
        if (isRecordValue(fromOptOut) && isRecordValue(toOptOut)) {
          const fromAt = typeof fromOptOut.opted_out_at === 'number' ? fromOptOut.opted_out_at : Number.MAX_SAFE_INTEGER;
          const toAt = typeof toOptOut.opted_out_at === 'number' ? toOptOut.opted_out_at : Number.MAX_SAFE_INTEGER;
          this.db.prepare('UPDATE broadcast_opt_outs SET opted_out_at = ?, reason = COALESCE(reason, ?) WHERE chat_id = ?')
            .run(Math.min(fromAt, toAt), typeof fromOptOut.reason === 'string' ? fromOptOut.reason : null, toId);
          this.db.prepare('DELETE FROM broadcast_opt_outs WHERE chat_id = ?').run(fromId);
        } else if (isRecordValue(fromOptOut)) {
          this.db.prepare('UPDATE broadcast_opt_outs SET chat_id = ? WHERE chat_id = ?').run(toId, fromId);
        }
      }

      // Chats: rename when the survivor has none; otherwise fold counts,
      // recency and the least-automated mode into the survivor row.
      const toChat = this.db.query('SELECT * FROM chats WHERE id = ?').get(toId);
      const mergedName = mergedDossier.name && !/^\+?\d+$/.test(mergedDossier.name) ? mergedDossier.name : undefined;
      if (isRecordValue(fromChat) && !isRecordValue(toChat)) {
        this.db.prepare('UPDATE chats SET id = ?, name = COALESCE(?, name), phone_number = COALESCE(?, phone_number) WHERE id = ?')
          .run(toId, mergedName ?? null, mergedDossier.phone ?? null, fromId);
        counts.chatRenamed = true;
      } else if (isRecordValue(fromChat) && isRecordValue(toChat)) {
        const fromName = typeof fromChat.name === 'string' ? fromChat.name : '';
        const toName = typeof toChat.name === 'string' ? toChat.name : '';
        const name = mergedName ?? (fromName && !/^\+?\d+$/.test(fromName) && (!toName || /^\+?\d+$/.test(toName)) ? fromName : toName);
        const fromTs = typeof fromChat.last_timestamp === 'number' ? fromChat.last_timestamp : 0;
        const toTs = typeof toChat.last_timestamp === 'number' ? toChat.last_timestamp : 0;
        this.db.prepare(`
          UPDATE chats SET name = ?, phone_number = COALESCE(?, phone_number),
            unread_count = COALESCE(unread_count, 0) + ?, last_message = ?, last_timestamp = ?,
            agent_mode = ?, avatar_url = COALESCE(avatar_url, ?)
          WHERE id = ?
        `).run(name, mergedDossier.phone ?? null,
          typeof fromChat.unread_count === 'number' ? fromChat.unread_count : 0,
          lastMessageOf(toTs >= fromTs ? toChat : fromChat), Math.max(fromTs, toTs),
          restrictiveAgentMode(fromChat.agent_mode, toChat.agent_mode),
          typeof fromChat.avatar_url === 'string' ? fromChat.avatar_url : null, toId);
        this.db.prepare('DELETE FROM chats WHERE id = ?').run(fromId);
        counts.chatsMerged = true;
      }

      this.db.prepare('DELETE FROM contact_dossiers WHERE chat_id = ?').run(fromId);
      return counts;
    });
    return merge();
  }

  /**
   * Clears messages and folds for a chat without removing the contact dossier or chat entry
   */
  clearChatMessages(chatId: string): boolean {
    let cleared = false;
    let orphaned: string[] = [];
    const transaction = this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM inbound_jobs WHERE chat_id = ? AND state IN ('pending', 'claimed') LIMIT 1").get(chatId)) {
        throw new ConversationWorkPendingError();
      }
      orphaned = this.mediaDescriptors.deleteForChat(chatId);
      this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM message_edits WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_folds WHERE chat_id = ?').run(chatId);
      // #580: cleared history proves nothing; coverage restarts unknown.
      this.db.prepare('DELETE FROM history_coverage WHERE chat_id = ?').run(chatId);
      // #419: a cleared thread starts a fresh lifecycle measurement; mode and assignee stay.
      this.db.prepare('DELETE FROM conversation_lifecycle_events WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM rule_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM claim_gate_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare(
        `UPDATE chats SET last_message = '', last_timestamp = ?, unread_count = 0,
           conversation_status = 'open', status_changed_at = NULL, resolved_at = NULL, reopened_at = NULL,
           reopen_count = 0, lifecycle_version = lifecycle_version + 1,
           first_inbound_at = NULL, first_response_at = NULL, first_response_kind = NULL, first_human_response_at = NULL
         WHERE id = ?`,
      ).run(Date.now(), chatId);
      cleared = true;
    });
    transaction.immediate();
    this.removeOrphanedMediaBytes(orphaned);
    return cleared;
  }

  /**
   * Purges all chats, messages, and conversation folds
   */
  clearAllChats(): { deletedChats: number; deletedMessages: number } {
    let result: { deletedChats: number; deletedMessages: number } | undefined;
    const transaction = this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM inbound_jobs WHERE state IN ('pending', 'claimed') LIMIT 1").get()) {
        throw new ConversationWorkPendingError();
      }
      this.db.prepare('DELETE FROM message_edits').run();
      const msgRes = this.db.prepare('DELETE FROM messages').run();
      this.db.prepare('DELETE FROM media_descriptors').run();
      this.db.prepare('DELETE FROM conversation_folds').run();
      this.db.prepare('DELETE FROM conversation_lifecycle_events').run();
      const chatRes = this.db.prepare('DELETE FROM chats').run();
      result = { deletedChats: chatRes.changes, deletedMessages: msgRes.changes };
    });
    transaction.immediate();
    if (!result) throw new Error('Conversation purge transaction did not run');
    return result;
  }

  /**
   * Purges all drafts across all chats
   */
  clearAllDrafts(): number {
    const res = this.db.prepare('DELETE FROM drafts').run();
    this.db.prepare('DELETE FROM draft_outcomes').run();
    return res.changes;
  }

  /**
   * Purges all contact dossiers and contact memories
   */
  clearAllMemories(): { deletedDossiers: number; deletedMemories: number } {
    const transaction = this.db.transaction(() => {
      const memRes = this.db.prepare('DELETE FROM contact_memories').run();
      const dosRes = this.db.prepare('DELETE FROM contact_dossiers').run();
      this.db.prepare('DELETE FROM dossier_fact_audit').run();
      return { deletedDossiers: dosRes.changes, deletedMemories: memRes.changes };
    });
    return transaction();
  }

  /**
   * Clears learning states and reflection logs from database
   */
  clearAllLearning(): { deletedStates: number; deletedReflections: number } {
    const transaction = this.db.transaction(() => {
      const stateRes = this.db.prepare('DELETE FROM learning_states').run();
      const refRes = this.db.prepare('DELETE FROM learning_reflections').run();
      return { deletedStates: stateRes.changes, deletedReflections: refRes.changes };
    });
    return transaction();
  }

  /**
   * Computes counts across stored tables and database file size on disk
   */
  getStorageStats(): {
    chatsCount: number;
    messagesCount: number;
    draftsCount: number;
    memoriesCount: number;
    foldsCount: number;
    dbSizeBytes: number;
  } {
    const chats = this.countRows('SELECT COUNT(*) AS c FROM chats;');
    const messages = this.countRows('SELECT COUNT(*) AS c FROM messages;');
    const drafts = this.countRows('SELECT COUNT(*) AS c FROM drafts;');
    const memories = this.countRows('SELECT COUNT(*) AS c FROM contact_memories;');
    const folds = this.countRows('SELECT COUNT(*) AS c FROM conversation_folds;');

    let dbSizeBytes = 0;
    try {
      if (this.dbPath !== ':memory:') {
        const stats = statSync(this.dbPath);
        dbSizeBytes = stats.size;
      }
    } catch (err: unknown) {
      if (!isRecord(err) || err.code !== 'ENOENT') {
        logEvent('warn', 'sqlite_size_check_failed', { error: describeErrorDetail(err) });
      }
    }

    return {
      chatsCount: chats,
      messagesCount: messages,
      draftsCount: drafts,
      memoriesCount: memories,
      foldsCount: folds,
      dbSizeBytes
    };
  }

  /**
   * Flushes WAL journals to disk, truncates them, and reclaims fragmented SQLite pages
   */
  /**
   * WA-011: prove the store can actually commit a write, not merely open.
   * Uses a temp table so no application data is touched.
   */
  verifyWriteCommit(): boolean {
    this.db.run('CREATE TEMP TABLE IF NOT EXISTS doctor_write_probe (id INTEGER PRIMARY KEY, probe TEXT);');
    try {
      this.db.run('DELETE FROM doctor_write_probe;');
      this.db.run('INSERT INTO doctor_write_probe (probe) VALUES (?);', [String(Date.now())]);
      return this.countRows('SELECT COUNT(*) AS c FROM doctor_write_probe;') === 1;
    } finally {
      this.db.run('DROP TABLE IF EXISTS doctor_write_probe;');
    }
  }

  checkpointAndVacuum(): void {
    if (this.dbPath === ':memory:') return;
    try {
      this.db.run('PRAGMA wal_checkpoint(TRUNCATE);');
      this.db.run('VACUUM;');
    } catch (err: unknown) {
      if (!isRecord(err) || err.code !== 'SQLITE_IOERR_VNODE') {
        logEvent('warn', 'sqlite_vacuum_failed', { error: describeErrorDetail(err) });
      }
    }
  }

  /** #452: per-table byte sizes (dbstat, indexes folded in) with row counts and freelist share. */
  getTableSizeBreakdown(): StorageSizes {
    return collectStorageSizes(this.db);
  }

  /** #452: one batched retention sweep over the operational ledgers. */
  runRetentionSweep(policy: ResolvedRetentionPolicy, options: RetentionSweepOptions = {}): RetentionSweepReport {
    return runRetentionSweepOnDb(this.db, policy, options);
  }

  /**
   * Wipes all persisted application tables and reclaims disk space
   */
  /**
   * Clears conversation data. AI spend records and budget policies (#215) are kept on purpose:
   * they are billing history and owner settings, and clearing spend would let a reset lift a
   * budget limit that the owner set.
   */
  resetAll(): { success: boolean; clearedTables: string[] } {
    const clearedTables = [
      'messages',
      'media_descriptors',
      'conversation_folds',
      'drafts',
      'draft_outcomes',
      'contact_dossiers',
      'contact_memories',
      'learning_states',
      'learning_reflections',
      'send_intents',
      'entity_aspects',
      'chats'
    ];

    const transaction = this.db.transaction(() => {
      if (this.deleteAgendaReservations()) clearedTables.push('agenda_reservations');
      this.db.prepare('DELETE FROM message_edits;').run();
      this.db.prepare('DELETE FROM messages;').run();
      this.db.prepare('DELETE FROM media_descriptors;').run();
      this.db.prepare('DELETE FROM conversation_folds;').run();
      this.db.prepare('DELETE FROM drafts;').run();
      this.db.prepare('DELETE FROM draft_outcomes;').run();
      this.db.prepare('DELETE FROM contact_dossiers;').run();
      this.db.prepare('DELETE FROM dossier_fact_audit;').run();
      this.db.prepare('DELETE FROM contact_memories;').run();
      this.db.prepare('DELETE FROM learning_states;').run();
      this.db.prepare('DELETE FROM learning_reflections;').run();
      this.db.prepare('DELETE FROM send_intents;').run();
      this.db.prepare('DELETE FROM entity_aspects;').run();
      this.db.prepare('DELETE FROM chats;').run();
      return true;
    });

    transaction();
    this.checkpointAndVacuum();
    return { success: true, clearedTables };
  }

  private static readonly READ_ONLY_TABLES = new Set([
    'chats',
    'messages',
    'drafts',
    'conversation_folds',
    'contact_dossiers',
    'contact_memories',
    'crm_quick_replies',
    'crm_tags',
    'crm_contact_tags',
    'crm_automations',
  ]);

  /**
   * Executes a guardrailed, single-statement read-only SELECT query against allowlisted tables.
   */
  /** #581: validation-only twin of queryReadOnly so gates can reject invalid SQL before holding a call. */
  validateReadOnlyQuery(sql: string): { valid: boolean; error?: string } {
    const check = validateReadOnlySql(sql, SqliteStore.READ_ONLY_TABLES);
    return check.valid ? { valid: true } : { valid: false, error: check.reason };
  }

  queryReadOnly(
    sql: string,
    maxRows: number = 50,
  ): { valid: boolean; sql: string; rows: Array<Record<string, unknown>>; error?: string } {
    const check = validateReadOnlySql(sql, SqliteStore.READ_ONLY_TABLES);
    if (!check.valid) {
      return { valid: false, sql: check.normalizedSql, rows: [], error: check.reason };
    }
    const cappedLimit = Math.min(100, Math.max(1, Math.floor(maxRows)));
    const hasLimit = /\blimit\s+\d+/i.test(check.normalizedSql);
    const boundedSql = hasLimit ? check.normalizedSql : `${check.normalizedSql} LIMIT ${cappedLimit}`;
    const rawRows = this.db.prepare(boundedSql).all();
    const rows = rawRows
      .filter((row): row is Record<string, unknown> => isRecord(row))
      .slice(0, cappedLimit);
    return {
      valid: true,
      sql: boundedSql,
      rows,
    };
  }

  close() {
    this.enterpriseMemory.close();
    try {
      if (this.dbPath !== ':memory:') {
        this.db.run('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // Ignore checkpoint error during teardown
    }
    this.db.close();
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function lastMessageOf(row: Record<string, unknown>): string {
  return typeof row.last_message === 'string' ? row.last_message : '';
}

export interface ChatRecordCounts {
  chatExists: boolean;
  dossierExists: boolean;
  messages: number;
  drafts: number;
  folds: number;
  contactMemories: number;
  tags: number;
  broadcastRecipients: number;
  optedOut: boolean;
}

export interface ContactMergeMoveCounts {
  messages: number;
  messageSenders: number;
  drafts: number;
  folds: number;
  foldMessages: number;
  contactMemories: number;
  learningReflections: number;
  tagsMoved: number;
  tagsDeduped: number;
  recipientsMoved: number;
  recipientsDeduped: number;
  otherRecordsMoved: number;
  otherRecordsDeduped: number;
  optOutPreserved: boolean;
  chatRenamed: boolean;
  chatsMerged: boolean;
}

/** Least-automated mode wins a merge: human > copilot > autopilot. */
function agentModeRank(mode: unknown): number {
  return mode === 'human' ? 2 : mode === 'copilot' ? 1 : 0;
}

function restrictiveAgentMode(a: unknown, b: unknown): string {
  return agentModeRank(a) >= agentModeRank(b) ? (typeof a === 'string' ? a : 'autopilot') : (typeof b === 'string' ? b : 'autopilot');
}

function recipientStatusOf(row: Record<string, unknown>): string {
  return typeof row.status === 'string' ? row.status : 'draft';
}

function recipientTextOf(row: Record<string, unknown>, column: string): string | null {
  return typeof row[column] === 'string' ? row[column] : null;
}

function moveDedupingKg(db: Database, column: string, fromEntity: string, toEntity: string): { moved: number; deduped: number } {
  const moved = db.prepare(`UPDATE OR IGNORE kg_edges SET ${column} = ? WHERE ${column} = ?`).run(toEntity, fromEntity).changes;
  const deduped = db.prepare(`DELETE FROM kg_edges WHERE ${column} = ?`).run(fromEntity).changes;
  return { moved, deduped };
}

const RECIPIENT_STATUS_RANK: Record<string, number> = {
  draft: 0, approved: 1, queued: 2, failed: 2, skipped: 2,
  sent: 3, delivered: 4, read: 5, followed_up: 6, replied: 7, opted_out: 8,
};

interface MergedRecipientRow {
  status: string;
  providerMessageId: string | null;
  sentAt: number | null;
  deliveredAt: number | null;
  readAt: number | null;
  repliedAt: number | null;
  followUpCount: number;
  nextFollowUpAt: number | null;
  error: string | null;
}

/** Pair-merge two recipient rows for one campaign: delivery progress and timestamps combine, opt-out stays restrictive. */
function mergeRecipientRows(survivor: Record<string, unknown>, source: Record<string, unknown>): MergedRecipientRow {
  const rankOf = (row: Record<string, unknown>): number => RECIPIENT_STATUS_RANK[recipientStatusOf(row)] ?? 0;
  const base = rankOf(source) > rankOf(survivor) ? source : survivor;
  const other = base === source ? survivor : source;
  const optedOut = recipientStatusOf(survivor) === 'opted_out' || recipientStatusOf(source) === 'opted_out';
  const maxNum = (column: string): number | null => {
    const values = [survivor[column], source[column]].filter((v): v is number => typeof v === 'number');
    return values.length ? Math.max(...values) : null;
  };
  return {
    status: optedOut ? 'opted_out' : recipientStatusOf(base),
    providerMessageId: recipientTextOf(base, 'provider_message_id') ?? recipientTextOf(other, 'provider_message_id'),
    sentAt: maxNum('sent_at'),
    deliveredAt: maxNum('delivered_at'),
    readAt: maxNum('read_at'),
    repliedAt: maxNum('replied_at'),
    followUpCount: maxNum('follow_up_count') ?? 0,
    nextFollowUpAt: optedOut ? null : maxNum('next_follow_up_at'),
    error: recipientTextOf(base, 'error') ?? recipientTextOf(other, 'error'),
  };
}
