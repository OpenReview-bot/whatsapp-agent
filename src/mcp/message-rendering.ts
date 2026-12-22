/**
 * #583: one rendering layer for MCP message outputs.
 *
 * External MCP clients (Claude Desktop, Cursor, any host) read WhatsApp
 * history through `whatsapp_get_messages` and `whatsapp_search_chat_memory`.
 * Before this layer each tool hand-rolled its own shape: pretty-printed JSON,
 * a `from` field conflating display name and JID, no provenance, no media
 * affordance, no quoted reference — every consumer re-derived identity and
 * affordances, inconsistently, and burned context tokens on indentation.
 *
 * Two formats share one fact set:
 * - `structured` (default): minified JSON records that keep every legacy
 *   field (`id`, `from`, `text`, `transcription`, `type`, ISO `timestamp`)
 *   and add `messageId`, `chatId`, `senderJid`, `senderName`, `nameSource`,
 *   `provenance`, `media`, `quotedMessageId`. Defaults are elided.
 * - `compact`: one line per message in the lharries/whatsapp-mcp style —
 *   timestamp, resolved sender, affordance tokens carrying exactly the IDs
 *   the next tool call needs — with the chat header emitted once per chat
 *   run instead of repeated per line.
 *
 * Composition with #581/#618 (lethal-trifecta hardening): structured records
 * stay message-shaped (`text` + `from`/`isFromMe` + `id` + `timestamp`), so
 * the #618 transport serializer frames customer text and stamps provenance
 * exactly as it does today; the raw `text` here is deliberately NOT
 * pre-framed, because #618 would wrap it a second time. Compact output is
 * plain text, which #618 passes through untouched, so compact lines frame
 * customer content inline with the same canonical #444 helpers
 * (`neutralizeUntrustedInlineText` inside `untrusted_customer_message` /
 * `untrusted_transcription` tags) and collapse newlines so untrusted text
 * cannot forge a speaker line. Owner text is never relabeled untrusted.
 * Provenance here is the origin tag plus the record's own chat/message/
 * timestamp/sender fields; #618 stamps its full `FramingProvenance`
 * (`origin`, `chatId`, `messageId`) at transport, and both layers derive
 * the origin from the same `isFromMe`/`from` facts, so they never disagree.
 *
 * Correction state (#495/#627 fields on `ChatMessage`) renders in both
 * formats: an edited message carries `edited`/`editedAt`/`editCount` with
 * the corrected text (compact: an `[edited edits=n]` token ahead of the
 * framed body), and a deleted message is a tombstone — text, transcription,
 * and media affordance withheld by the renderer itself, so deleted content
 * cannot leak through structured, compact, search, or fold reads even from
 * a legacy row that still carries it. As-of reads (`whatsapp_get_messages`
 * with `asOf`) render the state #627's reconstruction returns for that
 * cutoff — original wording before an edit, present before a deletion,
 * tombstone after — flagged `historical`.
 *
 * Sender resolution is a deterministic fallback chain — dossier/CRM name,
 * direct-chat name, participant push name, canonical phone, raw JID — with
 * the winning level recorded as `nameSource` so agents can judge
 * reliability. Unknown LID senders resolve to an honest `unknown` marker
 * with the JID preserved. Resolution reads only names keyed by JIDs already
 * present in the messages being rendered; it leaks nothing beyond the
 * existing read scope.
 */

import {
  neutralizeUntrustedInlineText,
  sanitizeUntrustedPromptLabel
} from '../ai/context-tiers';
import { summarizeClaimGate, type ClaimGateSummary } from '../domain/commercial-claims';
import {
  resolveSender,
  type MessageOrigin,
  type NameSource,
  type SenderLookup,
  type SenderResolution,
} from '../domain/sender-resolution';
import type { ChatMessage, ClaimEvidenceRecord, ConversationFold } from '../domain/types';

export { resolveSender, type MessageOrigin, type NameSource, type SenderLookup, type SenderResolution };
export type RenderFormat = 'structured' | 'compact';

/** #583: shared rendering options for every MCP message read surface. */
export function parseRenderArgs(args: Record<string, unknown> | undefined): { format: RenderFormat; tokenBudget?: number } {
  const format = args?.format === undefined ? 'structured' : args.format;
  if (format !== 'structured' && format !== 'compact') throw new Error('format must be structured or compact');
  let tokenBudget: number | undefined;
  if (args?.tokenBudget !== undefined) {
    const value = args.tokenBudget;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 50 || value > 100_000) {
      throw new Error('tokenBudget must be an integer from 50 to 100000');
    }
    tokenBudget = value;
  }
  return { format, tokenBudget };
}

export interface MessageProvenance {
  origin: MessageOrigin;
  chatId?: string;
  messageId?: string;
  derived?: boolean;
  /** #583: the sender edited this message after sending; `text` is the corrected wording. */
  edited?: true;
  /** #583: the sender deleted this message; the record is a tombstone with no content. */
  deleted?: true;
}

/**
 * #583/#495: correction state of one message in the boolean vocabulary the
 * cross-chat search hits (#578/#629) also emit, so every MCP read surface
 * describes edits/deletes identically. `historical` marks an as-of read.
 */
export interface MessageCorrectionState {
  edited: boolean;
  deleted: boolean;
  historical: boolean;
}

export function messageCorrectionState(message: ChatMessage, historical = false): MessageCorrectionState {
  return {
    edited: message.editedAt !== undefined || (message.editCount ?? 0) > 0,
    deleted: message.deletedAt !== undefined,
    historical
  };
}

export interface MediaAffordance {
  kind: ChatMessage['type'];
  messageId: string;
  chatId: string;
  /** #579 descriptor metadata, present when the store attached a descriptor. */
  available?: boolean;
  state?: string;
  mimetype?: string;
  fileName?: string;
  sizeBytes?: number;
  durationSeconds?: number;
  width?: number;
  height?: number;
  hasThumbnail?: boolean;
}

export interface RenderedMessage {
  id: string;
  messageId: string;
  chatId: string;
  from: string;
  /** Elided when identical to chatId (direct chats); always present for group senders. */
  senderJid?: string;
  senderName: string;
  nameSource: NameSource;
  isFromMe: boolean;
  text: string;
  type: ChatMessage['type'];
  timestamp: string;
  /** Origin tag; chat/message/timestamp/sender provenance live on the record fields. */
  provenance: MessageProvenance;
  transcription?: string;
  media?: MediaAffordance;
  quotedMessageId?: string;
  /** #583: present when the sender edited the message; `text` holds the corrected wording. */
  edited?: true;
  editedAt?: string;
  editCount?: number;
  /** #583: present when the sender deleted the message; text/transcription/media are withheld. */
  deleted?: true;
  deletedAt?: string;
  historical?: true;
  /** #320: the claim-gate verdict persisted beside a sent reply; absent when the turn stated no commercial claim. */
  claimGate?: {
    summary: ClaimGateSummary;
    claims: string[];
    unverified: string[];
    evidence: string[];
    records?: ClaimEvidenceRecord[];
  };
  /** Present only on the structured token-budget truncation marker record. */
  truncated?: true;
  omittedCount?: number;
}

export interface RenderedFold {
  id: string;
  chatId: string;
  tier: 1 | 2 | 3;
  topic: string;
  summary: string;
  messageCount: number;
  startMessageId: string;
  endMessageId: string;
  factsExtracted: string[];
  createdAt: string;
  historical: true;
  provenance: MessageProvenance;
}

export interface RenderOptions {
  lookup?: SenderLookup;
  format?: RenderFormat;
  /** Approximate token ceiling for the whole rendering (see estimateTokens). */
  tokenBudget?: number;
  /** Display name for the chat header in compact format. */
  chatName?: string;
  historical?: boolean;
  /**
   * Keep input order instead of stable chronological ordering. Search
   * results are relevance-ranked; re-sorting them by timestamp would
   * destroy the ranking the caller asked for.
   */
  preserveOrder?: boolean;
}

/** Rough token estimate (~4 chars/token); used for budgets and comparisons, never billing. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function renderMessageStructured(message: ChatMessage, options: RenderOptions = {}): RenderedMessage {
  const sender = resolveSender(message, options.lookup);
  const correction = messageCorrectionState(message, options.historical === true);
  // #583: a deleted message is a tombstone. The renderer withholds text,
  // transcription, and the media affordance even if a legacy row still
  // carries them, so deleted content cannot leak through any MCP read.
  const rendered: RenderedMessage = {
    id: message.id,
    messageId: message.id,
    chatId: message.chatId,
    from: sender.senderName,
    senderName: sender.senderName,
    nameSource: sender.nameSource,
    isFromMe: message.isFromMe,
    text: correction.deleted ? '' : message.text,
    type: message.type,
    timestamp: new Date(message.timestamp).toISOString(),
    provenance: { origin: sender.origin }
  };
  if (sender.senderJid !== message.chatId) rendered.senderJid = sender.senderJid;
  if (!correction.deleted && message.transcription !== undefined) rendered.transcription = message.transcription;
  if (!correction.deleted && message.type !== 'text') {
    rendered.media = { kind: message.type, messageId: message.id, chatId: message.chatId };
    // #579: descriptor metadata rides along when the store attached one, so
    // the affordance says whether whatsapp_download_media can fetch bytes.
    const descriptor = message.mediaAffordance;
    if (descriptor) {
      rendered.media.available = descriptor.available;
      rendered.media.state = descriptor.state;
      if (descriptor.mimetype) rendered.media.mimetype = descriptor.mimetype;
      if (descriptor.fileName) rendered.media.fileName = descriptor.fileName;
      if (descriptor.sizeBytes !== undefined) rendered.media.sizeBytes = descriptor.sizeBytes;
      if (descriptor.durationSeconds !== undefined) rendered.media.durationSeconds = descriptor.durationSeconds;
      if (descriptor.width !== undefined) rendered.media.width = descriptor.width;
      if (descriptor.height !== undefined) rendered.media.height = descriptor.height;
      if (descriptor.hasThumbnail) rendered.media.hasThumbnail = true;
    }
  }
  const quotedMessageId = message.replyToId ?? message.quotedMessage?.id;
  if (quotedMessageId) rendered.quotedMessageId = quotedMessageId;
  if (correction.edited) {
    rendered.edited = true;
    rendered.provenance.edited = true;
    if (message.editedAt !== undefined) rendered.editedAt = new Date(message.editedAt).toISOString();
    if (message.editCount !== undefined && message.editCount > 0) rendered.editCount = message.editCount;
  }
  if (correction.deleted) {
    rendered.deleted = true;
    rendered.provenance.deleted = true;
    if (message.deletedAt !== undefined) rendered.deletedAt = new Date(message.deletedAt).toISOString();
  }
  if (options.historical) rendered.historical = true;
  if (!correction.deleted && message.claimGate) {
    rendered.claimGate = {
      summary: summarizeClaimGate(message.claimGate),
      claims: message.claimGate.claims,
      unverified: message.claimGate.unverified,
      evidence: message.claimGate.evidence,
      ...(message.claimGate.records ? { records: message.claimGate.records } : {})
    };
  }
  return rendered;
}

function orderedMessages(messages: ChatMessage[], options: RenderOptions): ChatMessage[] {
  if (options.preserveOrder) return [...messages];
  return messages.toSorted((a, b) => (a.timestamp - b.timestamp) || a.id.localeCompare(b.id));
}

function truncationMarker(omittedCount: number, chatId: string): RenderedMessage {
  return {
    id: 'truncation-marker',
    messageId: 'truncation-marker',
    chatId,
    from: 'system',
    senderJid: 'system',
    senderName: 'system',
    nameSource: 'jid',
    isFromMe: false,
    text: `${omittedCount} messages omitted to fit the token budget; shown messages keep full provenance.`,
    type: 'other',
    timestamp: new Date(0).toISOString(),
    provenance: { origin: 'system', chatId },
    truncated: true,
    omittedCount
  };
}

export function renderStructuredMessages(messages: ChatMessage[], options: RenderOptions = {}): RenderedMessage[] {
  const rendered = orderedMessages(messages, options).map((m) => renderMessageStructured(m, options));
  if (!options.tokenBudget || rendered.length === 0) return rendered;
  let kept = rendered;
  let omitted = 0;
  while (kept.length > 1 && estimateTokens(JSON.stringify(kept)) > options.tokenBudget) {
    // Chronological reads drop the oldest; ranked reads drop the least relevant (tail).
    kept = options.preserveOrder ? kept.slice(0, -1) : kept.slice(1);
    omitted++;
  }
  if (omitted === 0) return kept;
  return [truncationMarker(omitted, kept[0]?.chatId ?? ''), ...kept];
}

function compactDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function compactTime(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(11, 19);
}

function truncateInline(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function compactLine(message: ChatMessage, options: RenderOptions, maxBodyChars: number): string {
  const sender = resolveSender(message, options.lookup);
  const correction = messageCorrectionState(message, options.historical === true);
  // Correction markers are system-generated tokens ahead of the body, so
  // body truncation under a token budget can never drop them, and a deleted
  // message renders as a bare tombstone: no text, no frame, no affordance.
  const tokens: string[] = [];
  if (correction.deleted) {
    tokens.push('[deleted]');
  } else {
    if (message.type !== 'text') tokens.push(`[${message.type} id=${message.id}]`);
    if (correction.edited) {
      tokens.push(message.editCount !== undefined && message.editCount > 0 ? `[edited edits=${message.editCount}]` : '[edited]');
    }
  }
  const quotedMessageId = message.replyToId ?? message.quotedMessage?.id;
  if (quotedMessageId) tokens.push(`[quote id=${quotedMessageId}]`);
  // #320: the claim-gate verdict rides as a system token ahead of the body,
  // so budget truncation can never drop what backed the prices in the reply.
  if (message.claimGate) {
    const summary = summarizeClaimGate(message.claimGate);
    tokens.push(`[claim-gate verified=${summary.verified} blocked=${summary.blocked}]`);
  }
  const tokenText = tokens.length > 0 ? ` ${tokens.join(' ')}` : '';

  if (correction.deleted) {
    return `[${compactTime(message.timestamp)}] ${sender.senderName}·${sender.origin}${tokenText}`;
  }
  let body: string;
  if (sender.origin === 'owner') {
    body = truncateInline(message.text.replace(/\s*\n\s*/g, ' ⏎ '), maxBodyChars);
  } else {
    body = `<untrusted_customer_message>${neutralizeUntrustedInlineText(truncateInline(message.text, maxBodyChars))}</untrusted_customer_message>`;
  }
  let transcription = '';
  if (message.transcription?.trim()) {
    transcription = ` <untrusted_transcription>${neutralizeUntrustedInlineText(truncateInline(message.transcription, maxBodyChars))}</untrusted_transcription>`;
  }
  return `[${compactTime(message.timestamp)}] ${sender.senderName}·${sender.origin}${tokenText} ${body}${transcription}`;
}

function chatHeader(chatId: string, date: string, options: RenderOptions): string {
  const name = options.chatName?.trim() ? sanitizeUntrustedPromptLabel(options.chatName) : chatId;
  return `[chat: ${name} id=${chatId} date=${date} UTC]`;
}

function isCompactMessageLine(line: string): boolean {
  return /^\[\d{2}:\d{2}:\d{2}\]/.test(line);
}

export function renderCompactMessages(messages: ChatMessage[], options: RenderOptions = {}): string {
  const ordered = orderedMessages(messages, options);
  if (ordered.length === 0) return '';
  const budget = options.tokenBudget;
  const maxBodyChars = budget ? Math.max(80, budget * 4 - 200) : Number.POSITIVE_INFINITY;

  const lines: string[] = [];
  let currentChat = '';
  let currentDate = '';
  for (const message of ordered) {
    const date = compactDate(message.timestamp);
    if (message.chatId !== currentChat) {
      lines.push(chatHeader(message.chatId, date, options));
      currentChat = message.chatId;
      currentDate = date;
    } else if (date !== currentDate) {
      lines.push(`[date: ${date}]`);
      currentDate = date;
    }
    lines.push(compactLine(message, options, maxBodyChars));
  }
  if (!budget) return lines.join('\n');

  // Budget: drop oldest message lines first; headers and the truncation
  // marker stay so shown messages keep their provenance context. The marker
  // cost is reserved up front so the final output fits the budget.
  const marker = (n: number) => `[truncated: ${n} messages omitted to fit token budget ${budget}; shown messages keep full provenance]`;
  let omitted = 0;
  const fits = () => estimateTokens([...lines, ...(omitted > 0 ? [marker(omitted)] : [])].join('\n')) <= budget;
  while (!fits()) {
    const indices = lines.flatMap((line, i) => (isCompactMessageLine(line) ? [i] : []));
    if (indices.length <= 1) break;
    // Chronological reads drop the oldest; ranked reads drop the least relevant (tail).
    const drop = options.preserveOrder ? indices.at(-1) : indices[0];
    if (drop === undefined) break;
    lines.splice(drop, 1);
    omitted++;
  }
  if (omitted > 0) lines.splice(1, 0, marker(omitted));
  return lines.join('\n');
}

export function renderFoldStructured(fold: ConversationFold): RenderedFold {
  return {
    id: fold.id,
    chatId: fold.chatId,
    tier: fold.tier,
    topic: fold.topic,
    summary: fold.summary,
    messageCount: fold.messageCount,
    startMessageId: fold.startMessageId,
    endMessageId: fold.endMessageId,
    factsExtracted: fold.factsExtracted,
    createdAt: new Date(fold.createdAt).toISOString(),
    historical: true,
    provenance: { origin: 'agent', chatId: fold.chatId, derived: true }
  };
}

function compactFoldLine(fold: ConversationFold, maxBodyChars: number): string {
  const facts = fold.factsExtracted
    .filter((fact) => fact.trim())
    .map((fact) => `<untrusted_customer_derived>${neutralizeUntrustedInlineText(truncateInline(fact, maxBodyChars))}</untrusted_customer_derived>`)
    .join(' ');
  return `[fold tier=${fold.tier} id=${fold.id} msgs=${fold.messageCount} topic=${sanitizeUntrustedPromptLabel(fold.topic)}] <untrusted_derived_summary>${neutralizeUntrustedInlineText(truncateInline(fold.summary, maxBodyChars))}</untrusted_derived_summary>${facts ? ` ${facts}` : ''}`;
}

export interface SearchResults {
  messages: ChatMessage[];
  folds: ConversationFold[];
}

export function renderSearchResults(results: SearchResults, options: RenderOptions & { format: 'compact' }): string;
export function renderSearchResults(
  results: SearchResults,
  options?: RenderOptions
): { messages: RenderedMessage[]; folds: RenderedFold[] };
export function renderSearchResults(
  results: SearchResults,
  options: RenderOptions = {}
): { messages: RenderedMessage[]; folds: RenderedFold[] } | string {
  const searchOptions: RenderOptions = { ...options, preserveOrder: true };
  if (searchOptions.format === 'compact') {
    const budget = options.tokenBudget;
    const maxBodyChars = budget ? Math.max(80, budget * 4 - 200) : Number.POSITIVE_INFINITY;
    const parts: string[] = [];
    const messagesText = renderCompactMessages(results.messages, searchOptions);
    if (messagesText) parts.push(messagesText);
    for (const fold of results.folds) parts.push(compactFoldLine(fold, maxBodyChars));
    return parts.join('\n');
  }
  return {
    messages: renderStructuredMessages(results.messages, searchOptions),
    folds: results.folds.map(renderFoldStructured)
  };
}
