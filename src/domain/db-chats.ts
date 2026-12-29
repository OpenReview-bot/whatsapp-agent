import type { AssignmentStore } from './assignment-store';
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
  AgentMode,
  ChatListFilter,
  ChatListItem,
  ChatListPage,
  ChatSummary,
  ContactDossier,
  ConversationLifecycleEvent,
  ConversationMetrics,
  ConversationStatus,
  DailyConversationActivity,
  GroupPolicy,
} from './types';

import {
  sqliteRow,
  textColumn,
  optionalText,
  optionalNumber,
  decodeChat,
  type SetConversationStatusResult,
  type AssignConversationResult,
} from './db-decoders';

import { SqliteStoreCore } from './db-core';

/** Chats and the conversation lifecycle of the SQLite store. */
export abstract class SqliteStoreChats extends SqliteStoreCore {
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
  protected refreshChatSearchText(chatId: string): void {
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
  protected chatListWhere(filter: ChatListFilter): { where: string; params: Array<string | number> } {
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
  protected enrichChatListItems(chats: ChatSummary[], includeLastMessage: boolean): ChatListItem[] {
    if (chats.length === 0) return [];
    const ids = chats.map((chat) => chat.id);
    const placeholders = ids.map(() => '?').join(', ');
    const dossiers = new Map<string, ContactDossier>();
    for (const row of this.db.query(`SELECT * FROM contact_dossiers WHERE chat_id IN (${placeholders});`).all(...ids)) {
      const dossier = this.dossierStore.decodeDossierRow(sqliteRow(row));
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

  setConversationStatus(
    chatId: string,
    status: ConversationStatus,
    actor: ConversationLifecycleEvent['actor'] = 'owner',
    now = Date.now(),
  ): SetConversationStatusResult {
    return this.conversationLifecycleStore.setConversationStatus(chatId, status, actor, now);
  }

  assignConversation(
    chatId: string,
    assignee: string | null,
    actor: ConversationLifecycleEvent['actor'] = 'owner',
    now = Date.now(),
  ): AssignConversationResult {
    return this.conversationLifecycleStore.assignConversation(chatId, assignee, actor, now);
  }

  reopenResolvedConversation(chatId: string, now: number, expectedVersion?: number, messageId?: string): boolean {
    return this.conversationLifecycleStore.reopenResolvedConversation(chatId, now, expectedVersion, messageId);
  }

  claimFirstInbound(chatId: string, timestamp: number): boolean {
    return this.conversationLifecycleStore.claimFirstInbound(chatId, timestamp);
  }

  recordFirstResponse(chatId: string, timestamp: number, kind: 'human' | 'agent'): { firstResponse: boolean; firstHumanResponse: boolean } {
    return this.conversationLifecycleStore.recordFirstResponse(chatId, timestamp, kind);
  }

  listLifecycleEvents(chatId: string, limit = 50): ConversationLifecycleEvent[] {
    return this.conversationLifecycleStore.listLifecycleEvents(chatId, limit);
  }

  getConversationMetrics(): ConversationMetrics {
    return this.conversationLifecycleStore.getConversationMetrics();
  }

  getDailyConversationActivity(range: { startMs: number; endMs: number }): DailyConversationActivity {
    return this.conversationLifecycleStore.dailyActivity(range);
  }

  /** #902: auto-assignment strategy settings, roster availability state, and blind pick-next queue. */
  getAssignmentStore(): AssignmentStore {
    return this.assignmentStore;
  }

  getConversationSlaStore() {
    return this.conversationSlaStore;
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
}
