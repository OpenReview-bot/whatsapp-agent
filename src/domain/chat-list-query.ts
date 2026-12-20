import { defaultArabicNormalizer } from './arabic-normalizer';

/**
 * #585: chat-list discovery primitives shared by the store, REST, and MCP
 * surfaces — search-text normalization, keyset cursors, and excerpt framing.
 *
 * Cursors are opaque base64url JSON minted by the store for one sort. A
 * cursor presented with a different sort, or any malformed cursor, raises
 * {@link ChatListCursorError} so callers can answer with a typed 400 /
 * tool error instead of silently restarting pagination.
 */

export const CHAT_LIST_SORTS = ['last_active', 'name', 'unread'] as const;
export type ChatListSort = (typeof CHAT_LIST_SORTS)[number];

export const CHAT_LIST_DEFAULT_LIMIT = 20;
export const CHAT_LIST_MAX_LIMIT = 100;
export const CHAT_LIST_EXCERPT_MAX_CHARS = 160;

export class ChatListCursorError extends Error {
  readonly code = 'invalid_cursor';
  constructor(message: string) {
    super(message);
    this.name = 'ChatListCursorError';
  }
}

export interface ChatListCursorKeys {
  /** last_active / unread: COALESCE(last_timestamp, 0) of the last row. */
  lastTimestamp?: number;
  /** name: normalized sort name of the last row. */
  nameSort?: string;
  /** unread: unread_count of the last row. */
  unreadCount?: number;
  /** Deterministic tiebreaker present in every sort. */
  id: string;
}

interface CursorPayload {
  v: 1;
  sort: ChatListSort;
  keys: ChatListCursorKeys;
}

export function encodeChatListCursor(sort: ChatListSort, keys: ChatListCursorKeys): string {
  const payload: CursorPayload = { v: 1, sort, keys };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeChatListCursor(cursor: string, sort: ChatListSort): ChatListCursorKeys {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ChatListCursorError('cursor is not a valid chat-list cursor');
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !isRecord(parsed.keys)) {
    throw new ChatListCursorError('cursor is not a valid chat-list cursor');
  }
  if (parsed.sort !== sort) {
    throw new ChatListCursorError(`cursor was minted for sortBy=${String(parsed.sort)}; restart pagination when the sort changes`);
  }
  const keys = parsed.keys;
  if (typeof keys.id !== 'string' || keys.id.length === 0) {
    throw new ChatListCursorError('cursor is missing its tiebreaker key');
  }
  const out: ChatListCursorKeys = { id: keys.id };
  if (sort === 'name') {
    if (typeof keys.nameSort !== 'string') throw new ChatListCursorError('cursor is missing its name key');
    out.nameSort = keys.nameSort;
  } else {
    if (typeof keys.lastTimestamp !== 'number' || !Number.isFinite(keys.lastTimestamp)) {
      throw new ChatListCursorError('cursor is missing its activity key');
    }
    out.lastTimestamp = keys.lastTimestamp;
    if (sort === 'unread') {
      if (typeof keys.unreadCount !== 'number' || !Number.isFinite(keys.unreadCount)) {
        throw new ChatListCursorError('cursor is missing its unread key');
      }
      out.unreadCount = keys.unreadCount;
    }
  }
  return out;
}

/** Validates a caller-supplied page size; returns the effective limit. */
export function resolveChatListLimit(limit: number | undefined): number {
  if (limit === undefined) return CHAT_LIST_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CHAT_LIST_MAX_LIMIT) {
    throw new Error(`limit must be an integer from 1 to ${CHAT_LIST_MAX_LIMIT}`);
  }
  return limit;
}

export function parseChatListSort(value: unknown): ChatListSort | undefined {
  return CHAT_LIST_SORTS.find((sort) => sort === value);
}

/** Digits-only phone form: Arabic-Indic numerals fold to ASCII first. */
export function chatPhoneDigits(value: string | undefined): string {
  if (!value) return '';
  return defaultArabicNormalizer.normalizeForSearch(value).replace(/[^\d]/g, '');
}

/** Normalized sort key for a chat name (Arabic + Latin folded, lowercased). */
export function chatNameSortKey(name: string): string {
  return defaultArabicNormalizer.normalizeForSearch(name);
}

/**
 * Search blob persisted per chat: normalized chat name, CRM contact name,
 * phone digits, and the JID itself, space-joined. Queries match as a
 * substring of this blob after the same normalization, so Arabic variants,
 * formatted phones, and JID fragments all resolve through one predicate.
 */
export function buildChatSearchText(parts: {
  name: string;
  contactName?: string;
  phoneNumber?: string;
  contactPhone?: string;
  id: string;
}): string {
  const fields = [
    defaultArabicNormalizer.normalizeForSearch(parts.name),
    parts.contactName ? defaultArabicNormalizer.normalizeForSearch(parts.contactName) : '',
    chatPhoneDigits(parts.phoneNumber),
    chatPhoneDigits(parts.contactPhone),
    chatPhoneDigits(parts.id),
    parts.id.toLowerCase(),
  ];
  return fields.filter((field) => field.length > 0).join(' ');
}

/**
 * Normalizes a free-text query into the LIKE pattern matched against the
 * search blob. A query that is mostly digits (a phone fragment, formatted
 * or not) collapses to its digit run; anything else matches as normalized
 * text. LIKE metacharacters are escaped so they stay literal.
 */
export function chatSearchPattern(query: string): string | undefined {
  const trimmed = query.trim();
  if (trimmed.length === 0) return undefined;
  const digits = chatPhoneDigits(trimmed);
  const normalized = defaultArabicNormalizer.normalizeForSearch(trimmed);
  const letters = normalized.replace(/[^\p{L}]/gu, '');
  const needle = digits.length >= 3 && letters.length === 0 ? digits : normalized;
  if (needle.length === 0) return undefined;
  return `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export interface ChatExcerpt {
  excerpt: string;
  truncated: boolean;
}

/** Bounded last-message excerpt; truncation is always marked, never silent. */
export function buildChatExcerpt(lastMessage: string | undefined): ChatExcerpt | undefined {
  if (lastMessage === undefined || lastMessage.length === 0) return undefined;
  if (lastMessage.length <= CHAT_LIST_EXCERPT_MAX_CHARS) return { excerpt: lastMessage, truncated: false };
  return { excerpt: `${lastMessage.slice(0, CHAT_LIST_EXCERPT_MAX_CHARS)}…`, truncated: true };
}
