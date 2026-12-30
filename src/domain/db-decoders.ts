/**
 * SQLite row decoders and pure record helpers for SqliteStore, moved out of db.ts (#270) with no
 * behavior change: column readers, message, draft, chat and live-share decoders, and the claim-gate
 * and rule-trace decoders. Dossier fact provenance (#625) lives in dossier-records.ts, re-exported here.
 */
import { parseConversationStatus } from './conversation-lifecycle';
import { isNativeChoiceReceipt, validateInteractivePayload } from './interactive-message';
import { validateContactCardPayload, validateLiveLocationPayload, validateLocationPayload } from './location-contact-message';
import { validatePollPayload } from './poll-message';
import { parseShareSelection } from './shareable-sources';
import { isRecord, parseJson } from './sqlite-values';
import {
  EXECUTIVE_DRAFT_PURPOSES,
  GROUP_POLICIES,
  type AgentDraft,
  type ChatMessage,
  type ChatSummary,
  type ClaimBackfillRunRecord,
  type ClaimGateTrace,
  type ConversationLifecycleEvent,
  type ConversationStatus,
  type DecisionRuleTrace,
  type ExecutiveDraftOrigin,
  type PromptStamp,
} from './types';

export * from './dossier-records';

export const STATUS_RANK: Record<NonNullable<ChatMessage['status']>, number> = {
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3
};

export function advancedStatus(current: ChatMessage['status'], next: ChatMessage['status']): ChatMessage['status'] {
  if (!current) return next;
  if (!next) return current;
  return STATUS_RANK[current] >= STATUS_RANK[next] ? current : next;
}

export function sqliteRow(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  throw new TypeError('Invalid SQLite row');
}

export const invalidColumn = (column: string): never => {
  throw new TypeError(`Invalid SQLite column: ${column}`);
};

export function textColumn(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  return typeof value === 'string' ? value : invalidColumn(column);
}

export const numberColumn = (row: Record<string, unknown>, column: string): number => {
  const value = row[column];
  return typeof value === 'number' && Number.isFinite(value) ? value : invalidColumn(column);
};

export function optionalText(row: Record<string, unknown>, column: string): string | undefined {
  return row[column] === null ? undefined : textColumn(row, column);
}

export function optionalNumber(row: Record<string, unknown>, column: string): number | undefined {
  return row[column] === null ? undefined : numberColumn(row, column);
}

export function enumColumn<T extends string>(row: Record<string, unknown>, column: string, ...allowed: T[]): T {
  return allowed.find((value) => value === row[column]) ?? invalidColumn(column);
}

export function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item: unknown): item is string => typeof item === 'string')
    ? value
    : undefined;
}

export function isQuotedMessage(value: unknown): value is NonNullable<ChatMessage['quotedMessage']> {
  if (!isRecord(value)) return false;
  const { id, sender, senderName, text, type } = value;
  return typeof id === 'string' && typeof sender === 'string' && typeof text === 'string'
    && (senderName === undefined || typeof senderName === 'string')
    && (type === undefined || typeof type === 'string');
}

export function isPendingToolCall(value: unknown): value is NonNullable<AgentDraft['toolCall']> {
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

export const PHONE_JID_SERVERS = new Set(['s.whatsapp.net', 'c.us']);

/** `+<digits>` for a phone-number chat id. A @lid, group or other id holds no phone number. */
export function phoneFromChatId(chatId: string): string | undefined {
  const [user, server] = chatId.split('@');
  return server && PHONE_JID_SERVERS.has(server) && user && /^\d+$/.test(user) ? `+${user}` : undefined;
}

/**
 * The stored phone of a chat, without the internal number of a @lid or group id that
 * earlier versions saved as the phone. A real number learned for such a chat is kept.
 */
export function chatPhone(chatId: string, stored: string | undefined): string | undefined {
  if (!stored) return undefined;
  const [user, server] = chatId.split('@');
  if (server && !PHONE_JID_SERVERS.has(server) && user && stored.replace(/\D/g, '') === user.replace(/\D/g, '')) return undefined;
  return stored;
}

export function decodeLegacyChat(value: unknown): ChatSummary | undefined {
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

export function decodeChat(value: unknown): ChatSummary {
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

export function decodeLifecycleEvent(value: unknown): ConversationLifecycleEvent {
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

export function minDefined(...values: Array<number | undefined>): number | null {
  const defined = values.filter((v): v is number => v !== undefined);
  return defined.length > 0 ? Math.min(...defined) : null;
}

export function maxDefined(...values: Array<number | undefined>): number | null {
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

export interface PendingCorrection {
  kind: 'edit' | 'delete';
  text?: string;
  at: number;
  actor?: string;
  fromMe?: boolean;
}

/** Chat-list preview for a tombstoned latest message; carries no retracted content. */
export const DELETED_MESSAGE_PREVIEW = '🚫 [رسالة محذوفة]';

export function supportsNativeChoice(message: Pick<ChatMessage, 'chatId' | 'sender' | 'isFromMe' | 'type' | 'replyToId'>): boolean {
  return !message.isFromMe && message.type === 'text' && Boolean(message.replyToId)
    && message.chatId === message.sender && /^\d{5,20}@s\.whatsapp\.net$/.test(message.chatId);
}

export function decodeMessage(value: unknown): ChatMessage {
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

export function decodeDraftHold(value: unknown): AgentDraft['hold'] {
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

export function decodeDraft(value: unknown): AgentDraft {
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
    shareSelection: parseShareSelection(parseJson(optionalText(row, 'share_selection'))),
    sendAsVoiceNote: optionalNumber(row, 'send_as_voice_note') === 1 ? true : undefined,
    interactive: (() => {
      const validated = validateInteractivePayload(parseJson(optionalText(row, 'interactive_json')));
      return validated.ok ? validated.value : undefined;
    })(),
  };
}

/** #297: a stored gate trace, read back strictly; anything malformed reads as no trace. */
export function decodeDraftGate(value: unknown): AgentDraft['gate'] {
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
export function decodePromptStamp(value: unknown): PromptStamp | undefined {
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
export const LEGACY_EXECUTIVE_DRAFT_IDS: ReadonlyArray<[string, ExecutiveDraftOrigin['purpose']]> = [
  ['ceo_draft_', 'command'], ['autopilot_nudge_', 'nudge'], ['autopilot_check_in_', 'check_in'], ['conflict_auto:', 'mediation'],
];

export function stringList(field: unknown): string[] | undefined {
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
        // #1078: a citation reads back optionally; a malformed one drops the citation, not the record.
        ...(typeof entry.excerpt === 'string' && entry.excerpt ? { excerpt: entry.excerpt } : {}),
        ...(typeof entry.location === 'string' && entry.location ? { location: entry.location } : {}),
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

export function decodeExecutiveOrigin(value: unknown): ExecutiveDraftOrigin | undefined {
  if (!isRecord(value) || typeof value.employeeChatId !== 'string') return undefined;
  const purpose = EXECUTIVE_DRAFT_PURPOSES.find((candidate) => candidate === value.purpose);
  const requiredBriefing = Object.hasOwn(value, 'requiredBriefing')
    ? (typeof value.requiredBriefing === 'string' ? value.requiredBriefing : '') : undefined;
  return purpose ? { purpose, employeeChatId: value.employeeChatId,
    ...(requiredBriefing !== undefined ? { requiredBriefing } : {}) } : undefined;
}

export function decodeReflection(value: unknown) {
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
