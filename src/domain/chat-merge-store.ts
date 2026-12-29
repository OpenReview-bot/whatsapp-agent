/**
 * Chat and contact merging for SqliteStore, moved out of db.ts (#270) with no behavior change:
 * folding a LID chat into its phone chat, counting a chat's records, and merging two contacts with
 * their history, drafts, dossier, memories, CRM rows and broadcast recipients.
 */
import type { Database } from 'bun:sqlite';
import { mostAttentiveStatus } from './conversation-lifecycle';
import { decodeChat, maxDefined, minDefined } from './db-decoders';
import type { HistoryCoverageStore } from './history-coverage-store';
import type { ContactDossier } from './types';

export class ChatMergeStore {
  constructor(
    private readonly db: Database,
    private readonly historyCoverageStore: HistoryCoverageStore,
    /** SqliteStore's dossier write, which also refreshes the chat's search text. */
    private readonly saveDossier: (dossier: ContactDossier) => void,
  ) {}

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
        ['conversation_notes', 'chat_id'], ['contact_agreements', 'chat_id'], ['group_anti_forward_flags', 'chat_id'],
        ['experience_trajectories', 'chat_id'], ['crm_contact_tags', 'chat_id'], ['broadcast_opt_outs', 'chat_id'],
        ['crm_custom_field_values', 'chat_id'], ['crm_custom_field_events', 'chat_id'],
        ['conversation_lifecycle_events', 'chat_id'], ['message_edits', 'chat_id'],
        ['assignment_queue_tickets', 'chat_id'],
        ['conversation_sla_state', 'chat_id'], ['conversation_sla_notifications', 'chat_id'],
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
      this.historyCoverageStore.refreshHistoryCoverage(toId, 'history', Date.now());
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
        ['conversation_notes', 'chat_id'], ['contact_agreements', 'chat_id'], ['group_anti_forward_flags', 'chat_id'],
        ['experience_trajectories', 'chat_id'], ['sales_deals', 'chat_id'],
        ['task_claims', 'chat_id'], ['initiated_conversations', 'chat_id'],
        ['inbound_planner_turns', 'chat_id'], ['rsi_transitions', 'chat_id'],
        ['enterprise_memories', 'scope_id'], ['enterprise_memory_events', 'scope_id'],
        ['memory_entities', 'scope_id'], ['memory_relationships', 'scope_id'],
        ['memory_exclusive_relations', 'scope_id'], ['memory_graph_versions', 'scope_id'],
        // #924: survivor's value wins a field conflict; events move whole.
        ['crm_custom_field_values', 'chat_id'], ['crm_custom_field_events', 'chat_id'],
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
