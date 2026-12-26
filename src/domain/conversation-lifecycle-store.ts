/**
 * #419 conversation lifecycle storage for SqliteStore, moved out of db.ts (#270) with no behavior
 * change: status transitions, assignment, reopening, first-inbound and first-response stamps,
 * the lifecycle event log and the conversation metrics.
 */
import type { Database } from 'bun:sqlite';
import type { CrmStore } from '../crm/crm-store';
import {
  aggregateDurations,
  canTransitionConversation,
  isValidAssignee,
  parseConversationStatus,
} from './conversation-lifecycle';
import { decodeLifecycleEvent, type AssignConversationResult, type SetConversationStatusResult } from './db-decoders';
import type {
  ChatSummary,
  ConversationLifecycleEvent,
  ConversationLifecycleEventKind,
  ConversationMetrics,
  ConversationStatus,
  DailyConversationActivity,
} from './types';

/** Runs fn atomically, joining the caller's transaction when one is already open. */
export function withLifecycleTxn(db: Database, fn: () => void): void {
  if (db.inTransaction) {
    fn();
    return;
  }
  db.transaction(fn).immediate();
}

export class ConversationLifecycleStore {
  constructor(
    private readonly db: Database,
    private readonly crmStore: CrmStore,
    /** SqliteStore's chat read; transitions validate against the stored chat and return it. */
    private readonly getChat: (chatId: string) => ChatSummary | undefined,
  ) {}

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
    withLifecycleTxn(this.db, () => {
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
    withLifecycleTxn(this.db, () => {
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
    withLifecycleTxn(this.db, () => {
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
    withLifecycleTxn(this.db, () => {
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
    withLifecycleTxn(this.db, () => {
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

  /**
   * #920: one local day of conversation activity, counted from the lifecycle columns. The range is
   * half-open, so a message at local midnight belongs to exactly one day. Durations are returned
   * raw; the caller takes the median.
   */
  dailyActivity(range: { startMs: number; endMs: number }): DailyConversationActivity {
    const { startMs, endMs } = range;
    const row = this.db.query<{
      new_conversations: number | null; answered_by_agent: number | null; answered_by_owner: number | null; awaiting_first_response: number | null;
    }, [number, number, number, number, number, number, number]>(`
      SELECT
        SUM(CASE WHEN first_inbound_at >= ? AND first_inbound_at < ? THEN 1 ELSE 0 END) AS new_conversations,
        SUM(CASE WHEN first_response_at >= ? AND first_response_at < ?
                  AND (first_human_response_at IS NULL OR first_human_response_at > first_response_at)
                 THEN 1 ELSE 0 END) AS answered_by_agent,
        SUM(CASE WHEN first_human_response_at >= ? AND first_human_response_at < ? THEN 1 ELSE 0 END) AS answered_by_owner,
        SUM(CASE WHEN first_inbound_at < ? AND first_response_at IS NULL AND conversation_status != 'resolved'
                 THEN 1 ELSE 0 END) AS awaiting_first_response
      FROM chats;
    `).get(startMs, endMs, startMs, endMs, startMs, endMs, endMs);
    const durations = (column: 'first_response_at' | 'first_human_response_at'): number[] =>
      this.db.query<{ d: number }, [number, number]>(`
        SELECT (${column} - first_inbound_at) AS d FROM chats
        WHERE ${column} >= ? AND ${column} < ? AND first_inbound_at IS NOT NULL AND ${column} >= first_inbound_at;
      `).all(startMs, endMs).map((entry) => entry.d);
    return {
      newConversations: row?.new_conversations ?? 0,
      answeredByAgent: row?.answered_by_agent ?? 0,
      answeredByOwner: row?.answered_by_owner ?? 0,
      awaitingFirstResponse: row?.awaiting_first_response ?? 0,
      agentDurations: durations('first_response_at'),
      ownerDurations: durations('first_human_response_at'),
    };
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
}
