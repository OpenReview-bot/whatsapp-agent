import { OwnerAgenda } from '../agenda/owner-agenda';
import { isRecord } from './sqlite-values';
import { isNativeChoiceReceipt } from './interactive-message';
import { EXECUTIVE_DRAFT_PURPOSES, type ClaimBackfillRunRecord, type ClaimGateTrace } from './types';
import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { addColumnIfMissing, readSchemaVersions, runMigrations, type SchemaVersion } from '../persistence/sqlite/migrations';
import { TransportHealthStore } from '../transport/transport-health-store';
import { SendLedger } from './send-ledger';
import { FastDecisionStore } from '../ai/fast-decision/observation-store';
import { WebhookArchiveStore } from './webhook-archive';
import { FoldRepository } from './fold-repository';
import { EntityGraphStore } from './entity-graph';
import { PredictiveScoreStore } from '../sales/predictive-scorer';
import { EnterpriseMemoryStore } from './enterprise-memory';
import { AspectMemoryStore } from './aspect-memory';
import { ExperienceEvolutionLedger } from './experience-ledger';
import { MetadataChangeLogBus } from '../agent/mcl-pipeline';
import { InboundJobLedger, type InboundJob, type InboundMessageOptions } from './inbound-job-ledger';
import { BroadcastStore } from './broadcast-store';
import { MetaTemplateStore } from './meta-template-lifecycle';
import { CrmStore } from '../crm/crm-store';
import { IdempotencyReceiptStore } from './idempotency-receipts';
import { CallLogStore } from './call-log-store';
import { GroupStore } from './group-store';
import { DraftOutcomeStore, ensureDraftOutcomesSchema } from './draft-outcomes';
import { scrubCredentials } from './learning-memory';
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
  ConversationLifecycleEvent,
  ConversationLifecycleEventKind,
  ConversationMetrics,
  ConversationStatus,
  GroupPolicy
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
import { dataFilePath } from '../persistence/sqlite/data-files';
import type { ResolvedRetentionPolicy } from '../persistence/retention-policy';
import {
  collectStorageSizes,
  runRetentionSweep as runRetentionSweepOnDb,
  type RetentionSweepOptions,
  type RetentionSweepReport,
  type StorageSizes,
} from '../persistence/retention-sweep';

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
    actor: actor === 'owner' || actor === 'inbound' || actor === 'agent' ? actor : 'system',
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
    type: row.type === null ? 'text' : enumColumn(row, 'type', 'text', 'audio', 'image', 'video', 'document', 'other', 'call'),
    replyToId: optionalText(row, 'reply_to_id'),
    quotedMessage: isQuotedMessage(quote) ? quote : undefined,
    reactions: stringArray(parseJson(optionalText(row, 'reactions_json'))),
    transcription: optionalText(row, 'transcription'),
    mediaKind: row.media_kind === 'voice' || row.media_kind === 'audio' || row.media_kind === 'image' || row.media_kind === 'document'
      ? row.media_kind : undefined,
    mediaMimetype: optionalText(row, 'media_mimetype'),
    mediaFileName: optionalText(row, 'media_file_name'),
    mediaSizeBytes: typeof row.media_size_bytes === 'number' ? row.media_size_bytes : undefined,
    durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : undefined,
    waveformPresent: typeof row.waveform_present === 'number' ? row.waveform_present === 1 : undefined,
    status: row.status === null ? undefined : enumColumn(row, 'status', 'pending', 'sent', 'delivered', 'read'),
    // #495: correction state; absent on rows read before the migration ran.
    editedAt: row.edited_at === undefined || row.edited_at === null ? undefined : numberColumn(row, 'edited_at'),
    editCount: row.edit_count === undefined || row.edit_count === null ? undefined : numberColumn(row, 'edit_count'),
    deletedAt: row.deleted_at === undefined || row.deleted_at === null ? undefined : numberColumn(row, 'deleted_at')
  };
  if (isNativeChoiceReceipt(choice) && supportsNativeChoice(message)) message.nativeChoice = choice;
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
    gate: decodeDraftGate(parseJson(optionalText(row, 'gate_json')))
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
  private mclBus: MetadataChangeLogBus;
  private aspectMemory: AspectMemoryStore;
  private experienceLedger: ExperienceEvolutionLedger;
  private broadcastStore: BroadcastStore;
  private metaTemplateStore: MetaTemplateStore;
  private crmStore: CrmStore;
  private fastDecisionStore: FastDecisionStore;
  private idempotencyReceipts: IdempotencyReceiptStore;
  private callLogStore: CallLogStore;
  private groupStore: GroupStore;
  private draftOutcomeStore: DraftOutcomeStore;
  private brandId: string;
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
      this.mclBus = new MetadataChangeLogBus();
      this.aspectMemory = new AspectMemoryStore(this.db, { mclBus: this.mclBus });
      this.experienceLedger = new ExperienceEvolutionLedger(this.db);
      this.broadcastStore = new BroadcastStore(this.db, options.brandId);
      this.metaTemplateStore = new MetaTemplateStore(this.db);
      this.crmStore = new CrmStore(this.db, options.brandId);
      this.fastDecisionStore = new FastDecisionStore(this.db);
      this.idempotencyReceipts = new IdempotencyReceiptStore(this.db);
      this.callLogStore = new CallLogStore(this.db);
      this.groupStore = new GroupStore(this.db);
      this.draftOutcomeStore = new DraftOutcomeStore(this.db);
      this.brandId = options.brandId ?? 'default';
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
    ]);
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
  saveMessage(msg: ChatMessage, trackLifecycle = false): {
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
        media_kind, media_mimetype, media_file_name, media_size_bytes, duration_seconds, waveform_present
      ) VALUES (
        $id, $chat_id, $sender, $sender_name, $text, $timestamp, $is_from_me,
        $type, $reply_to_id, $quoted_json, $reactions_json, $transcription, $status, $native_choice_json,
        $media_kind, $media_mimetype, $media_file_name, $media_size_bytes, $duration_seconds, $waveform_present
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
        waveform_present = COALESCE(excluded.waveform_present, messages.waveform_present);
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
    });

    // #495: an edit/delete that beat its original here applies now, so the
    // stored row, the chat preview, and every later read start corrected.
    const correction = this.applyBufferedCorrection(msg);

    // Automatically update or create chat summary
    const formattedPhone = phoneFromChatId(msg.chatId);
    const existing = this.getChat(msg.chatId);

    const chatName = (!msg.isFromMe && msg.senderName)
      ? msg.senderName
      : (existing?.name || formattedPhone || msg.chatId);

    const unread = (!msg.isFromMe ? (existing?.unreadCount ?? 0) + 1 : 0);
    const storedText = correction?.message.text ?? msg.text;

    this.saveChat({
      id: msg.chatId,
      name: chatName,
      phoneNumber: formattedPhone || existing?.phoneNumber,
      unreadCount: unread,
      isGroup: msg.chatId.endsWith('@g.us'),
      agentMode: existing?.agentMode ?? 'autopilot',
      lastMessage: correction?.message.deletedAt !== undefined
        ? DELETED_MESSAGE_PREVIEW
        : storedText || (msg.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${msg.type}]`),
      lastTimestamp: msg.timestamp
    });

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

  getMessages(chatId: string, limit = 50, asOfTimestamp?: number): ChatMessage[] {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const rows = hasCutoff
      ? this.db.query(
          'SELECT * FROM messages WHERE chat_id = ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT ?;'
        ).all(chatId, asOfTimestamp, limit)
      : this.db.query(
          'SELECT * FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT ?;'
        ).all(chatId, limit);
    const messages = rows.toReversed().map(decodeMessage);
    // #495: an as-of read reconstructs each message's text as it stood at
    // the cutoff, walking the audit trail; live reads show current truth.
    return hasCutoff ? this.reconstructMessagesAsOf(chatId, messages, asOfTimestamp) : messages;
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

  getMessage(chatId: string, messageId: string): ChatMessage | undefined {
    const row = this.db.query('SELECT * FROM messages WHERE chat_id = ? AND id = ?;').get(chatId, messageId);
    return row === null ? undefined : decodeMessage(row);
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
    const stmt = this.db.prepare(`
      INSERT INTO contact_dossiers (chat_id, name, phone, stage, facts_json, commitments_json, preferred_tone, notes, updated_at)
      VALUES ($chat_id, $name, $phone, $stage, $facts_json, $commitments_json, $preferred_tone, $notes, $updated_at)
      ON CONFLICT(chat_id) DO UPDATE SET
        name = excluded.name,
        phone = COALESCE(excluded.phone, contact_dossiers.phone),
        stage = excluded.stage,
        facts_json = excluded.facts_json,
        commitments_json = excluded.commitments_json,
        preferred_tone = excluded.preferred_tone,
        notes = excluded.notes,
        updated_at = excluded.updated_at;
    `);

    stmt.run({
      $chat_id: dossier.chatId,
      $name: dossier.name,
      $phone: dossier.phone ?? null,
      $stage: dossier.stage ?? 'lead',
      $facts_json: JSON.stringify(dossier.facts ?? []),
      $commitments_json: JSON.stringify(dossier.commitments ?? []),
      $preferred_tone: dossier.preferredTone ?? null,
      $notes: dossier.notes ?? null,
      $updated_at: dossier.updatedAt ?? Date.now()
    });
    // #585: the contact name/phone are part of the chat's discovery blob.
    this.refreshChatSearchText(dossier.chatId);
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
    return {
      chatId: textColumn(row, 'chat_id'),
      name: textColumn(row, 'name'),
      phone: optionalText(row, 'phone'),
      stage: row.stage === null ? 'lead' : enumColumn(row, 'stage', 'lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'),
      facts: stringArray(parseJson(optionalText(row, 'facts_json'))) ?? [],
      commitments: stringArray(parseJson(optionalText(row, 'commitments_json'))) ?? [],
      preferredTone: optionalText(row, 'preferred_tone'),
      notes: optionalText(row, 'notes'),
      updatedAt: numberColumn(row, 'updated_at')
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

  addFactToDossier(chatId: string, fact: string) {
    const existing: ContactDossier = this.getDossier(chatId) ?? {
      chatId,
      name: chatId.split('@')[0] ?? chatId,
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };

    if (!existing.facts.includes(fact)) {
      existing.facts.push(fact);
      existing.updatedAt = Date.now();
      this.saveDossier(existing);
    }
  }

  addCommitmentToDossier(chatId: string, commitment: string) {
    const existing: ContactDossier = this.getDossier(chatId) ?? {
      chatId,
      name: chatId.split('@')[0] ?? chatId,
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };

    if (!existing.commitments.includes(commitment)) {
      existing.commitments.push(commitment);
      existing.updatedAt = Date.now();
      this.saveDossier(existing);
    }
  }

  updateDossierExtracts(chatId: string, updates: { facts?: string[]; commitments?: string[]; stage?: ContactStage }) {
    const existing: ContactDossier = this.getDossier(chatId) ?? {
      chatId,
      name: chatId.split('@')[0] ?? chatId,
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };

    let modified = false;
    if (updates.facts?.length) {
      for (const fact of updates.facts) {
        if (typeof fact === 'string' && fact.trim()) {
          const safeFact = scrubCredentials(fact.trim());
          if (safeFact && !existing.facts.includes(safeFact)) {
            existing.facts.push(safeFact);
            modified = true;
          }
        }
      }
    }

    if (updates.commitments?.length) {
      for (const comm of updates.commitments) {
        if (typeof comm === 'string' && comm.trim()) {
          const safeComm = scrubCredentials(comm.trim());
          if (safeComm && !existing.commitments.includes(safeComm)) {
            existing.commitments.push(safeComm);
            modified = true;
          }
        }
      }
    }

    if (updates.stage && existing.stage !== updates.stage) {
      existing.stage = updates.stage;
      modified = true;
    }

    if (modified) {
      existing.updatedAt = Date.now();
      this.saveDossier(existing);
    }
  }

  // --- Drafts ---
  saveDraft(draft: AgentDraft) {
    const stmt = this.db.prepare(`
      INSERT INTO drafts (id, chat_id, incoming_message_id, incoming_text, proposed_reply, reasoning, confidence, status, created_at, tool_call, executive, expires_at, hold, claim_gate, rule_trace, prompt_stamp, intent, gate_json)
      VALUES ($id, $chat_id, $incoming_message_id, $incoming_text, $proposed_reply, $reasoning, $confidence, $status, $created_at, $tool_call, $executive, $expires_at, $hold, $claim_gate, $rule_trace, $prompt_stamp, $intent, $gate_json)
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
        gate_json = COALESCE(drafts.gate_json, excluded.gate_json);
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
      $gate_json: draft.gate ? JSON.stringify(draft.gate) : null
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

  getMclBus(): MetadataChangeLogBus {
    return this.mclBus;
  }

  getAspectMemoryStore(): AspectMemoryStore {
    return this.aspectMemory;
  }

  getExperienceLedger(): ExperienceEvolutionLedger {
    return this.experienceLedger;
  }

  createOwnerAgenda(brand: string, isKnownContact: (chatId: string) => boolean): OwnerAgenda {
    return new OwnerAgenda(this.db, brand, isKnownContact);
  }

  getSendLedger(): SendLedger {
    return this.sendLedger;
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

  getMetaTemplateStore(): MetaTemplateStore {
    return this.metaTemplateStore;
  }

  getCrmStore(): CrmStore {
    return this.crmStore;
  }

  /** #456: Jev fast-decision observations + lifecycle state. */
  getFastDecisionStore(): FastDecisionStore {
    return this.fastDecisionStore;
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
  } {
    const persist = () => {
      // A replayed delivery must not re-run saveMessage (it would bump the
      // chat unread counter and broadcast state the original delivery set).
      const existing = this.getMessage(msg.chatId, msg.id);
      const lifecycle = existing ? { reopened: false, firstInboundClaimed: false } : this.saveMessage(msg, options.trackLifecycle === true && msg.nativeChoice === undefined);
      const message = this.getMessage(msg.chatId, msg.id);
      if (!message) return { message: undefined, created: false, isNew: false, ...lifecycle };
      if (!options.createJob || message.nativeChoice) return { message, created: false, isNew: !existing, ...lifecycle };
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
    return true;
  }

  /**
   * Deletes a single chat and all associated data (messages, folds, drafts, dossier, memories, intents)
   */
  deleteChat(chatId: string): boolean {
    const transaction = this.db.transaction(() => {
      this.deleteAgendaReservations(chatId);
      this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM message_edits WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_folds WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM drafts WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM draft_outcomes WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_dossiers WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_memories WHERE jid = ?').run(chatId);
      this.db.prepare('DELETE FROM learning_reflections WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM send_intents WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_lifecycle_events WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM rule_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM claim_gate_traces WHERE chat_id = ?').run(chatId);
      const res = this.db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
      return res.changes > 0;
    });
    return transaction();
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
        ['contact_dossiers', 'chat_id'], ['contact_memories', 'jid'], ['learning_reflections', 'chat_id'],
        ['chat_pre_resolved_context', 'chat_id'], ['predictive_scores', 'chat_id'],
        ['experience_trajectories', 'chat_id'], ['crm_contact_tags', 'chat_id'], ['broadcast_opt_outs', 'chat_id'],
        ['conversation_lifecycle_events', 'chat_id'], ['message_edits', 'chat_id'],
        ['rule_traces', 'chat_id'], ['claim_gate_traces', 'chat_id'],
      ];
      for (const [table, column] of moves) {
        if (!tables.has(table)) continue;
        this.db.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId);
      }
      const to = this.db.query('SELECT * FROM chats WHERE id = ?').get(toId);
      if (!isRecordValue(to)) {
        this.db.prepare('UPDATE chats SET id = ?, phone_number = COALESCE(phone_number, ?) WHERE id = ?')
          .run(toId, `+${toId.replace(/@.*/, '')}`, fromId);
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
    const transaction = this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM inbound_jobs WHERE chat_id = ? AND state IN ('pending', 'claimed') LIMIT 1").get(chatId)) {
        throw new ConversationWorkPendingError();
      }
      this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM message_edits WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_folds WHERE chat_id = ?').run(chatId);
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
  resetAll(): { success: boolean; clearedTables: string[] } {
    const clearedTables = [
      'messages',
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
      this.db.prepare('DELETE FROM conversation_folds;').run();
      this.db.prepare('DELETE FROM drafts;').run();
      this.db.prepare('DELETE FROM draft_outcomes;').run();
      this.db.prepare('DELETE FROM contact_dossiers;').run();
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
