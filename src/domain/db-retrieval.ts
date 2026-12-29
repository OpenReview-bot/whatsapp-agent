import { validateLiveLocationPayload } from './location-contact-message';
import type { ClaimBackfillRunRecord, ClaimGateTrace } from './types';
import type { DraftOutcomeStore } from './draft-outcomes';
import { type LiveShareSession } from './live-share-store';
import {
  buildFtsMatch,
  clampContextCount,
  decodeSearchCursor,
  encodeSearchCursor,
  MessageSearchError,
  normalizeSearchFilters,
  resolveMessageAnchor,
  shapeMessageHit,
  type MessageContextResult,
  type MessageSearchFilters,
  type MessageSearchPage,
} from './message-search';
import type {
  AgentDraft,
  ChatMessage,
  SenderChatActivity,
  SenderNameEvidence,
  DecisionRuleTrace,
} from './types';

import {
  sqliteRow,
  textColumn,
  numberColumn,
  optionalText,
  decodeMessage,
} from './db-decoders';

import { SqliteStoreMessages } from './db-messages';

/** Sender-indexed retrieval, live shares, drafts, rule traces and rule windows of the SQLite store. */
/** #926: when a one-to-one contact was first seen and last wrote to us, for time rules. */
export interface ContactActivity {
  chatId: string;
  firstSeenAt: number;
  lastCustomerMessageAt?: number;
}

export abstract class SqliteStoreRetrieval extends SqliteStoreMessages {
  /**
   * #926: one page of one-to-one chats with their first message time and last customer message
   * time, in chat id order after `afterChatId`. Groups and chats with no messages are left out.
   */
  listContactActivity(afterChatId = '', limit = 500): ContactActivity[] {
    const rows = this.db.query(
      `SELECT chat_id, MIN(timestamp) AS first_at, MAX(CASE WHEN is_from_me = 0 THEN timestamp END) AS last_in FROM messages
       WHERE chat_id > ? AND chat_id NOT LIKE '%@g.us' GROUP BY chat_id ORDER BY chat_id LIMIT ?;`,
    ).all(afterChatId, Math.min(Math.max(1, limit), 1000));
    return rows.map((value) => {
      const row = sqliteRow(value);
      const activity: ContactActivity = { chatId: textColumn(row, 'chat_id'), firstSeenAt: numberColumn(row, 'first_at') };
      if (typeof row.last_in === 'number') activity.lastCustomerMessageAt = row.last_in;
      return activity;
    });
  }

  // --- Sender-indexed retrieval (#582) ---

  /** Bounded placeholder list; values are always bound, never interpolated. */
  protected senderPlaceholders(values: readonly string[]): string {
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
  // Rows live in LiveShareSessionStore (#270); these delegates keep the store's public surface.

  createLiveShareSession(session: LiveShareSession): LiveShareSession {
    return this.liveShareSessions.create(session);
  }

  updateLiveShareSession(session: LiveShareSession): LiveShareSession {
    return this.liveShareSessions.update(session);
  }

  getLiveShareSession(id: string): LiveShareSession | undefined {
    return this.liveShareSessions.get(id);
  }

  getActiveLiveShareSession(chatId: string): LiveShareSession | undefined {
    return this.liveShareSessions.getActive(chatId);
  }

  listActiveLiveShareSessions(limit = 100): LiveShareSession[] {
    return this.liveShareSessions.listActive(limit);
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

  // --- Drafts ---
  saveDraft(draft: AgentDraft) {
    return this.draftStore.saveDraft(draft);
  }

  getDraftOutcomeStore(): DraftOutcomeStore {
    return this.draftOutcomeStore;
  }

  getDraft(id: string): AgentDraft | undefined {
    return this.draftStore.getDraft(id);
  }

  // --- Rule and claim-gate traces (#321, #320) ---
  // Rows live in DecisionTraceStore (#270); these delegates keep the store's public surface.

  saveRuleTrace(record: { chatId: string; inboundMessageId: string; trace: DecisionRuleTrace; createdAt: number }) {
    return this.decisionTraces.saveRuleTrace(record);
  }

  getRuleTraces(chatId: string, limit: number = 200): Map<string, DecisionRuleTrace> {
    return this.decisionTraces.getRuleTraces(chatId, limit);
  }

  saveClaimGateTrace(record: { chatId: string; inboundMessageId: string; trace: ClaimGateTrace; createdAt: number }) {
    return this.decisionTraces.saveClaimGateTrace(record);
  }

  getClaimGateTraces(chatId: string, limit: number = 200): Map<string, ClaimGateTrace> {
    return this.decisionTraces.getClaimGateTraces(chatId, limit);
  }

  recordClaimBackfillRun(record: ClaimBackfillRunRecord) {
    return this.decisionTraces.recordClaimBackfillRun(record);
  }

  getLatestClaimBackfillRun(): ClaimBackfillRunRecord | undefined {
    return this.decisionTraces.getLatestClaimBackfillRun();
  }

  listClaimBackfillRuns(limit: number = 20): ClaimBackfillRunRecord[] {
    return this.decisionTraces.listClaimBackfillRuns(limit);
  }

  listClaimGateDrafts(chatId?: string): AgentDraft[] {
    return this.draftStore.listClaimGateDrafts(chatId);
  }

  // --- Continuous rule windows (#321) ---

  getRuleWindows(chatId: string): Map<string, { turnsRemaining: number; continuousTurns: number; lastFiredAt: number }> {
    return this.ruleWindows.getRuleWindows(chatId);
  }

  saveRuleWindows(
    chatId: string,
    windows: ReadonlyArray<{ ruleId: string; turnsRemaining: number; continuousTurns: number }>,
    now: number
  ) {
    return this.ruleWindows.saveRuleWindows(chatId, windows, now);
  }

  expirePendingDrafts(now: number = Date.now()): string[] {
    return this.draftStore.expirePendingDrafts(now);
  }

  setDraftHold(id: string, hold: AgentDraft['hold'], expiresAt?: number): AgentDraft | undefined {
    return this.draftStore.setDraftHold(id, hold, expiresAt);
  }

  expireHeldDraftsForChat(chatId: string, exceptId?: string, createdThrough = Number.MAX_SAFE_INTEGER): string[] {
    return this.draftStore.expireHeldDraftsForChat(chatId, exceptId, createdThrough);
  }

  getPendingDrafts(chatId?: string): AgentDraft[] {
    return this.draftStore.getPendingDrafts(chatId);
  }

  updateDraftStatus(id: string, status: AgentDraft['status'], newReply?: string): AgentDraft | undefined {
    return this.draftStore.updateDraftStatus(id, status, newReply);
  }

  saveContactMemory(
    brandId: string,
    jid: string,
    content: string,
    createdAt: number = Date.now()
  ): { id: string; brand_id: string; jid: string; content: string; created_at: number } {
    return this.contactMemories.saveContactMemory(brandId, jid, content, createdAt);
  }

  getContactMemories(
    brandId: string,
    jid: string,
    asOfTimestamp?: number
  ): Array<{ id: string; brand_id: string; jid: string; content: string; created_at: number }> {
    return this.contactMemories.getContactMemories(brandId, jid, asOfTimestamp);
  }

  deleteContactMemory(brandId: string, jid: string, memoryId: string): boolean {
    return this.contactMemories.deleteContactMemory(brandId, jid, memoryId);
  }

  clearContactMemories(brandId: string, jid: string): number {
    return this.contactMemories.clearContactMemories(brandId, jid);
  }
}
