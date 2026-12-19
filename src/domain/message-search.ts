/**
 * #578: cross-chat message search with filters, keyset cursor pagination, and
 * message-anchored context.
 *
 * This module is the pure core: filter validation, Arabic-normalized query
 * tokenization (the enterprise-search pipeline, so a query behaves the same
 * here as in memory search), the cursor codec, anchor resolution, hit
 * shaping, and the MCP framing seam. The SQLite store owns the SQL
 * (src/domain/db.ts); surfaces (MCP tools, REST) own argument parsing.
 *
 * Composition seams, by design:
 * - #581/#618 (lethal-trifecta hardening): hits carry the serializer's
 *   message shape (`id`, `sender`, `isFromMe`, `text`, `transcription`,
 *   `timestamp`) plus a `provenance` object in FramingProvenance form, and
 *   `frameMessageSearchHit` applies the same #444 framing the trifecta
 *   serializer applies. When #618 lands, the rebase deletes the local framing
 *   call and adds the two tools to TOOL_TIERS as read tier; the serializer
 *   then frames these records itself.
 * - #583 (provenance-tagged rendering): hits carry the renderer's structured
 *   fields (messageId, chatId, senderJid, senderName, nameSource, provenance,
 *   ISO timestamp, type, text, media affordance, quotedMessageId,
 *   edited/deleted, historical) so search and context results render through
 *   the same compact renderer as get_messages.
 * - #495 (edit/delete awareness) and #580 (backfill coverage): `edited`,
 *   `deleted`, and `historical` are emitted now with their only honest values
 *   (the store records no edit/delete/backfill signal yet) and become real
 *   when those lanes land.
 */

import { createHash } from 'node:crypto';
import {
  formatUntrustedCustomerMessage,
  formatUntrustedTaggedBlock,
  sanitizeUntrustedPromptLabel,
} from '../ai/context-tiers';
import { normalizePhoneToChatId } from '../crm/phone';
import { defaultArabicNormalizer, isSearchStopword, stemBilingualToken } from './arabic-normalizer';
import { isRecord } from './sqlite-values';
import type { ChatMessage } from './types';

export const MESSAGE_SEARCH_MAX_QUERY_CHARS = 200;
export const MESSAGE_SEARCH_MAX_LIMIT = 100;
export const MESSAGE_SEARCH_DEFAULT_LIMIT = 25;
export const MESSAGE_CONTEXT_MAX_EACH = 50;
export const MESSAGE_SEARCH_CONTEXT_MAX_EACH = 10;
const MAX_QUERY_TOKENS = 32;

export type MessageSearchErrorCode =
  | 'invalid_query'
  | 'invalid_filter'
  | 'invalid_cursor'
  | 'cursor_filter_mismatch'
  | 'message_not_found'
  | 'ambiguous_message_id';

export class MessageSearchError extends Error {
  readonly code: MessageSearchErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: MessageSearchErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MessageSearchError';
    this.code = code;
    this.details = details;
  }
}

export type MessageType = ChatMessage['type'];
export const MESSAGE_TYPES: readonly MessageType[] = ['text', 'audio', 'image', 'video', 'document', 'other', 'call'];
const MEDIA_TYPES: ReadonlySet<string> = new Set(['audio', 'image', 'video', 'document']);

export interface MessageSearchFilters {
  query?: string;
  matchMode?: 'all' | 'any';
  chatId?: string;
  senderJid?: string;
  senderPhone?: string;
  /** Inclusive lower bound, ms epoch. */
  after?: number;
  /** Inclusive upper bound, ms epoch. */
  before?: number;
  type?: MessageType;
  isFromMe?: boolean;
  hasMedia?: boolean;
  limit?: number;
  cursor?: string;
  includeContext?: boolean;
  contextBefore?: number;
  contextAfter?: number;
}

export type MessageProvenanceOrigin = 'customer' | 'owner' | 'agent' | 'system';

export interface MessageProvenance {
  origin: MessageProvenanceOrigin;
  chatId: string;
  messageId: string;
}

// Same vocabulary as the #583 rendering layer's NameSource, so hits feed
// that renderer unchanged when the lanes merge.
export type SenderNameSource = 'owner' | 'dossier' | 'chat' | 'push_name' | 'phone' | 'jid';

export interface MessageSearchHit {
  messageId: string;
  /** Alias of messageId: the shape existing message consumers and the #618 serializer key on. */
  id: string;
  chatId: string;
  chatName?: string;
  senderJid: string;
  /** Alias of senderJid, matching the stored message shape. */
  sender: string;
  /** Alias of senderJid: the legacy field the #618 serializer and #583 renderer key on. */
  from: string;
  senderName: string;
  nameSource: SenderNameSource;
  provenance: MessageProvenance;
  timestamp: string;
  timestampMs: number;
  isFromMe: boolean;
  type: MessageType;
  text: string;
  transcription?: string;
  mediaAvailable: boolean;
  /** Media affordance in the #583 shape: the IDs the next tool call needs. Present only for media messages. */
  media?: { kind: MessageType; messageId: string; chatId: string };
  quotedMessageId?: string;
  reactions?: string[];
  status?: ChatMessage['status'];
  /** No edit signal is stored yet (#495); always false until that lane lands. */
  edited: boolean;
  /** Deleted messages leave the store; a stored row is never a deletion tombstone yet (#495). */
  deleted: boolean;
  /** No backfill-coverage marker is stored yet (#580); always false until that lane lands. */
  historical: boolean;
  isAnchor?: true;
  context?: MessageContextWindow;
}

export interface MessageContextWindow {
  messages: MessageSearchHit[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}

export interface MessageContextResult extends MessageContextWindow {
  anchor: MessageSearchHit;
}

export interface MessageSearchPage {
  hits: MessageSearchHit[];
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
  queryTokens: string[];
  index: 'fts5';
}

/** A message row plus the name-resolution facts the store batch-loads for shaping. */
export interface ResolvedMessageRow {
  message: ChatMessage;
  chatName?: string;
  chatIsGroup: boolean;
  dossierName?: string;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Query tokens in the enterprise pipeline's terms: Arabic-normalized, stemmed
 * like BM25 indexing (so منتج finds المنتج), stopwords dropped unless the
 * query is only stopwords (verbatim intent). Bounded: at most 32 tokens, and
 * every token is a word token, so FTS operators in the input are literal text.
 */
export function tokenizeSearchQuery(query: string): string[] {
  const stems = defaultArabicNormalizer.tokenizeForSearch(query).map(stemBilingualToken);
  const unique = [...new Set(stems)];
  const meaningful = unique.filter((token) => !isSearchStopword(token));
  return (meaningful.length > 0 ? meaningful : unique).slice(0, MAX_QUERY_TOKENS);
}

/**
 * The indexed form of a message: normalized surface tokens plus their stems,
 * so one FTS column answers both exact and stemmed queries. Transcriptions
 * are searchable text and index with the message.
 */
export function messageSearchBody(text: string, transcription?: string): string {
  const tokens = defaultArabicNormalizer.tokenizeForSearch(`${text} ${transcription ?? ''}`);
  const stems = tokens.map(stemBilingualToken);
  return [...new Set([...tokens, ...stems])].join(' ');
}

/** FTS5 MATCH expression over quoted literal tokens; operators cannot be injected. */
export function buildFtsMatch(tokens: readonly string[], matchMode: 'all' | 'any'): string {
  const quoted = tokens.map((token) => `"${token.replace(/"/g, '""')}"`);
  return quoted.join(matchMode === 'any' ? ' OR ' : ' AND ');
}

export interface NormalizedSearchFilters {
  queryTokens: string[];
  matchMode: 'all' | 'any';
  chatId?: string;
  senderCandidates?: string[];
  after?: number;
  before?: number;
  type?: MessageType;
  isFromMe?: boolean;
  hasMedia?: boolean;
  limit: number;
  includeContext: boolean;
  contextBefore: number;
  contextAfter: number;
  fingerprint: string;
}

function senderCandidates(filters: MessageSearchFilters): string[] | undefined {
  const candidates = new Set<string>();
  if (filters.senderJid !== undefined) {
    const jid = filters.senderJid.trim();
    if (!jid) throw new MessageSearchError('invalid_filter', 'senderJid must not be empty');
    candidates.add(jid);
    const normalized = normalizePhoneToChatId(jid);
    if (normalized) candidates.add(normalized.chatId);
  }
  if (filters.senderPhone !== undefined) {
    const digits = filters.senderPhone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      throw new MessageSearchError('invalid_filter', 'senderPhone must carry 7 to 15 digits');
    }
    candidates.add(digits);
    candidates.add(`${digits}@s.whatsapp.net`);
    candidates.add(`${digits}@c.us`);
    const normalized = normalizePhoneToChatId(filters.senderPhone);
    if (normalized) candidates.add(normalized.chatId);
  }
  return candidates.size > 0 ? [...candidates] : undefined;
}

export function normalizeSearchFilters(filters: MessageSearchFilters): NormalizedSearchFilters {
  const query = filters.query?.trim() ?? '';
  if (query.length > MESSAGE_SEARCH_MAX_QUERY_CHARS) {
    throw new MessageSearchError('invalid_query', `query must be at most ${MESSAGE_SEARCH_MAX_QUERY_CHARS} characters`);
  }
  const matchMode = filters.matchMode ?? 'all';
  if (matchMode !== 'all' && matchMode !== 'any') {
    throw new MessageSearchError('invalid_filter', "matchMode must be 'all' or 'any'");
  }
  const chatId = filters.chatId?.trim() || undefined;
  const after = filters.after;
  const before = filters.before;
  for (const [field, value] of [['after', after], ['before', before]] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new MessageSearchError('invalid_filter', `${field} must be a non-negative ms epoch timestamp`);
    }
  }
  if (after !== undefined && before !== undefined && after > before) {
    throw new MessageSearchError('invalid_filter', 'after must not be later than before');
  }
  if (filters.type !== undefined && !MESSAGE_TYPES.includes(filters.type)) {
    throw new MessageSearchError('invalid_filter', `type must be one of ${MESSAGE_TYPES.join(', ')}`);
  }
  const normalized: Omit<NormalizedSearchFilters, 'fingerprint'> = {
    queryTokens: query ? tokenizeSearchQuery(query) : [],
    matchMode,
    chatId,
    senderCandidates: senderCandidates(filters),
    after,
    before,
    type: filters.type,
    isFromMe: filters.isFromMe,
    hasMedia: filters.hasMedia,
    limit: clampInt(filters.limit, MESSAGE_SEARCH_DEFAULT_LIMIT, 1, MESSAGE_SEARCH_MAX_LIMIT),
    includeContext: filters.includeContext ?? false,
    contextBefore: clampInt(filters.contextBefore, 3, 0, MESSAGE_SEARCH_CONTEXT_MAX_EACH),
    contextAfter: clampInt(filters.contextAfter, 3, 0, MESSAGE_SEARCH_CONTEXT_MAX_EACH),
  };
  // The fingerprint binds a cursor to the filter set that minted it. Limit and
  // context sizes are presentation, not identity, so they stay out. A query
  // that tokenizes to nothing still differs from no query at all.
  const tokenIdentity = normalized.queryTokens.length > 0 ? normalized.queryTokens : (query ? ['<no-tokens>'] : []);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    tokenIdentity, normalized.matchMode, normalized.chatId ?? null,
    normalized.senderCandidates ?? null, normalized.after ?? null, normalized.before ?? null,
    normalized.type ?? null, normalized.isFromMe ?? null, normalized.hasMedia ?? null,
  ])).digest('hex').slice(0, 16);
  return { ...normalized, fingerprint };
}

interface CursorPayload {
  v: 1;
  t: number;
  id: string;
  f: string;
}

export function encodeSearchCursor(timestampMs: number, messageId: string, fingerprint: string): string {
  const payload: CursorPayload = { v: 1, t: timestampMs, id: messageId, f: fingerprint };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeSearchCursor(cursor: string, fingerprint: string): { timestampMs: number; messageId: string } {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new MessageSearchError('invalid_cursor', 'cursor is not a message-search cursor');
  }
  if (!isRecord(payload)) {
    throw new MessageSearchError('invalid_cursor', 'cursor is not a message-search cursor');
  }
  const record = payload;
  if (record.v !== 1 || typeof record.t !== 'number' || !Number.isFinite(record.t)
    || typeof record.id !== 'string' || !record.id || typeof record.f !== 'string') {
    throw new MessageSearchError('invalid_cursor', 'cursor is not a message-search cursor');
  }
  if (record.f !== fingerprint) {
    throw new MessageSearchError('cursor_filter_mismatch', 'cursor was minted for different search filters; restart paging without it');
  }
  return { timestampMs: record.t, messageId: record.id };
}

/**
 * Resolves a message id to its anchor row. The store's primary key makes ids
 * unique today; the candidate list keeps the contract honest if that ever
 * changes: a chatId hint selects, ambiguity without one is a typed error
 * naming the candidate chats, and a hint that matches nothing is not-found.
 */
export function resolveMessageAnchor<T extends { id: string; chatId: string }>(candidates: readonly T[], chatIdHint?: string): T {
  if (chatIdHint !== undefined) {
    const hinted = candidates.find((candidate) => candidate.chatId === chatIdHint);
    if (!hinted) throw new MessageSearchError('message_not_found', 'message not found in the hinted chat');
    return hinted;
  }
  const [first, ...rest] = candidates;
  if (!first) throw new MessageSearchError('message_not_found', 'message not found');
  if (rest.length > 0) {
    throw new MessageSearchError('ambiguous_message_id', 'message id exists in more than one chat; pass chatId to select one', {
      candidateChats: candidates.map((candidate) => candidate.chatId),
    });
  }
  return first;
}

const PHONE_JID_SERVERS = new Set(['s.whatsapp.net', 'c.us']);

function phoneFromJid(jid: string): string | undefined {
  const [user, server] = jid.split('@');
  return server && PHONE_JID_SERVERS.has(server) && user && /^\d+$/.test(user) ? `+${user}` : undefined;
}

function resolveSender(row: ResolvedMessageRow): { senderName: string; nameSource: SenderNameSource } {
  const { message } = row;
  if (message.isFromMe) return { senderName: 'me', nameSource: 'owner' };
  if (message.senderName?.trim()) return { senderName: message.senderName, nameSource: 'push_name' };
  // The dossier and the chat name describe the chat peer; a group participant
  // is neither, so those fallbacks apply only when the sender is the peer.
  if (message.sender === message.chatId) {
    if (row.dossierName?.trim()) return { senderName: row.dossierName, nameSource: 'dossier' };
    if (!row.chatIsGroup && row.chatName?.trim()) return { senderName: row.chatName, nameSource: 'chat' };
  }
  const phone = phoneFromJid(message.sender);
  if (phone) return { senderName: phone, nameSource: 'phone' };
  return { senderName: message.sender, nameSource: 'jid' };
}

export function shapeMessageHit(row: ResolvedMessageRow): MessageSearchHit {
  const { message } = row;
  const { senderName, nameSource } = resolveSender(row);
  const mediaAvailable = MEDIA_TYPES.has(message.type);
  const hit: MessageSearchHit = {
    messageId: message.id,
    id: message.id,
    chatId: message.chatId,
    senderJid: message.sender,
    sender: message.sender,
    from: message.sender,
    senderName,
    nameSource,
    provenance: {
      // The store records direction, not send origin: agent-sent and owner-sent
      // share isFromMe, exactly as the #618 serializer derives it.
      origin: message.isFromMe ? 'owner' : 'customer',
      chatId: message.chatId,
      messageId: message.id,
    },
    timestamp: new Date(message.timestamp).toISOString(),
    timestampMs: message.timestamp,
    isFromMe: message.isFromMe,
    type: message.type,
    text: message.text,
    mediaAvailable,
    edited: false,
    deleted: false,
    historical: false,
  };
  if (mediaAvailable) hit.media = { kind: message.type, messageId: message.id, chatId: message.chatId };
  if (row.chatName) hit.chatName = row.chatName;
  if (message.transcription) hit.transcription = message.transcription;
  if (message.replyToId) hit.quotedMessageId = message.replyToId;
  if (message.reactions && message.reactions.length > 0) hit.reactions = message.reactions;
  if (message.status) hit.status = message.status;
  return hit;
}

/**
 * #581 seam: frames one hit for the external MCP boundary with the canonical
 * #444 tags, mirroring the trifecta serializer's message framing (customer
 * text framed, transcription framed, sender label sanitized, owner text
 * untouched). When #618 lands this call goes away and the serializer frames
 * the same record; REST keeps verbatim text because the dashboard is the
 * owner's own surface.
 */
export function frameMessageSearchHit(hit: MessageSearchHit): MessageSearchHit {
  const framed: MessageSearchHit = { ...hit };
  if (hit.provenance.origin === 'customer') {
    framed.text = formatUntrustedCustomerMessage(hit.text);
    if (hit.transcription?.trim()) {
      framed.transcription = formatUntrustedTaggedBlock('untrusted_transcription', hit.transcription);
    }
    framed.senderName = sanitizeUntrustedPromptLabel(hit.senderName);
  }
  if (hit.context) {
    framed.context = { ...hit.context, messages: hit.context.messages.map(frameMessageSearchHit) };
  }
  return framed;
}

export function clampContextCount(value: number | undefined, fallback: number): number {
  return clampInt(value, fallback, 0, MESSAGE_CONTEXT_MAX_EACH);
}
