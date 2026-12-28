/**
 * #902: persistent auto-assignment strategy settings, roster rotation/opt-out state,
 * and atomic blind FIFO pick-next claiming inside the main SQLite database.
 *
 * Uses its own migration store (`memory.assignment`) so `memory.core` stays at v25.
 * Every state-changing claim executes inside `BEGIN IMMEDIATE` with a conditional
 * `UPDATE ... WHERE assignee IS NULL` guard so concurrent claims yield exactly one
 * winner (cf. #869 race lesson).
 */
import type { Database } from 'bun:sqlite';
import type { CrmStore } from '../crm/crm-store';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  DEFAULT_ASSIGNMENT_STRATEGY,
  filterAvailableCandidates,
  parseAssignmentStrategy,
  pickLoadBalancedCandidate,
  pickRoundRobinCandidate,
  type AssignmentStrategy,
  type BlindQueueItem,
  type RosterAssignmentCandidate,
} from './assignment-strategy';
import { isValidAssignee } from './conversation-lifecycle';
import type { ChatSummary } from './types';

export interface MemberAssignmentState {
  readonly memberId: string;
  readonly lastAssignedAt: number | null;
  readonly optedOut: boolean;
  readonly updatedAt: number;
}

export type AutoAssignResult =
  | {
    ok: true;
    assigned: true;
    strategy: Exclude<AssignmentStrategy, 'manual' | 'pick_next'>;
    assignee: string;
    assignedAt: number;
    chat: ChatSummary;
  }
  | {
    ok: true;
    assigned: false;
    strategy: AssignmentStrategy;
    reason: 'manual_strategy' | 'queued_for_pick_next' | 'already_assigned' | 'no_available_member' | 'chat_resolved';
  }
  | { ok: false; reason: 'not_found' | 'invalid_assignee' };

export type ClaimNextResult =
  | { ok: true; assignee: string; assignedAt: number; ticketId: string; chat: ChatSummary }
  | { ok: false; reason: 'queue_empty' | 'invalid_assignee' };

const DEFAULT_SCOPE = 'default';

interface CandidateChatRow {
  id: string;
  conversation_status: string;
  waiting_since: number;
  is_group: number;
  ticket_id: string | null;
}

function withImmediateTxn<T>(db: Database, fn: () => T): T {
  if (db.inTransaction) return fn();
  let result: { value: T } | undefined;
  db.transaction(() => {
    result = { value: fn() };
  }).immediate();
  if (result === undefined) throw new Error('Assignment transaction did not run');
  return result.value;
}

export class AssignmentStore {
  constructor(
    private readonly db: Database,
    private readonly crmStore: CrmStore,
    private readonly getChat: (chatId: string) => ChatSummary | undefined,
  ) {
    runMigrations(this.db, 'memory.assignment', [
      {
        version: 1,
        name: 'auto_assignment_strategies',
        up: (database) => {
          database.run(`
            CREATE TABLE IF NOT EXISTS assignment_settings (
              scope TEXT PRIMARY KEY,
              strategy TEXT NOT NULL DEFAULT 'manual',
              updated_at INTEGER NOT NULL
            );
          `);
          database.run(`
            CREATE TABLE IF NOT EXISTS assignment_roster_state (
              member_id TEXT PRIMARY KEY,
              last_assigned_at INTEGER,
              opted_out INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL
            );
          `);
          database.run(`
            CREATE TABLE IF NOT EXISTS assignment_queue_tickets (
              chat_id TEXT PRIMARY KEY,
              ticket_id TEXT NOT NULL UNIQUE,
              created_at INTEGER NOT NULL
            );
          `);
        },
      },
    ]);
  }

  getStrategy(scope = DEFAULT_SCOPE): AssignmentStrategy {
    const row = this.db.query<{ strategy: string }, [string]>(
      'SELECT strategy FROM assignment_settings WHERE scope = ?;',
    ).get(scope);
    return parseAssignmentStrategy(row?.strategy) ?? DEFAULT_ASSIGNMENT_STRATEGY;
  }

  setStrategy(strategy: AssignmentStrategy, nowMs = Date.now(), scope = DEFAULT_SCOPE): AssignmentStrategy {
    const valid = parseAssignmentStrategy(strategy);
    if (!valid) throw new Error(`Invalid assignment strategy: ${strategy}`);
    this.db.run(
      `INSERT INTO assignment_settings (scope, strategy, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET strategy = excluded.strategy, updated_at = excluded.updated_at;`,
      [scope, valid, nowMs],
    );
    return valid;
  }

  getMemberStates(): Map<string, MemberAssignmentState> {
    const rows = this.db.query<{
      member_id: string;
      last_assigned_at: number | null;
      opted_out: number;
      updated_at: number;
    }, []>('SELECT member_id, last_assigned_at, opted_out, updated_at FROM assignment_roster_state;').all();
    const map = new Map<string, MemberAssignmentState>();
    for (const row of rows) {
      map.set(row.member_id, {
        memberId: row.member_id,
        lastAssignedAt: row.last_assigned_at,
        optedOut: row.opted_out === 1,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  setMemberOptOut(memberId: string, optedOut: boolean, nowMs = Date.now()): MemberAssignmentState {
    if (!isValidAssignee(memberId)) throw new Error('Invalid roster member id');
    this.db.run(
      `INSERT INTO assignment_roster_state (member_id, last_assigned_at, opted_out, updated_at)
       VALUES (?, NULL, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET opted_out = excluded.opted_out, updated_at = excluded.updated_at;`,
      [memberId, optedOut ? 1 : 0, nowMs],
    );
    const row = this.db.query<{
      member_id: string;
      last_assigned_at: number | null;
      opted_out: number;
      updated_at: number;
    }, [string]>('SELECT member_id, last_assigned_at, opted_out, updated_at FROM assignment_roster_state WHERE member_id = ?;').get(memberId);
    return {
      memberId,
      lastAssignedAt: row?.last_assigned_at ?? null,
      optedOut: row?.opted_out === 1,
      updatedAt: row?.updated_at ?? nowMs,
    };
  }

  getOpenAssignedCounts(): Map<string, number> {
    const rows = this.db.query<{ assignee: string; c: number }, []>(
      `SELECT assignee, COUNT(*) AS c FROM chats
       WHERE conversation_status IN ('open', 'pending') AND assignee IS NOT NULL
       GROUP BY assignee;`,
    ).all();
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.assignee, row.c);
    return counts;
  }

  /** Ensures a chat has an opaque non-PII ticket id without exposing `chat_id` or contact info. */
  private ensureTicket(chatId: string, createdAtMs: number): string {
    const existing = this.db.query<{ ticket_id: string }, [string]>(
      'SELECT ticket_id FROM assignment_queue_tickets WHERE chat_id = ?;',
    ).get(chatId);
    if (existing) return existing.ticket_id;
    const ticketId = `q_${crypto.randomUUID()}`;
    this.db.run(
      `INSERT OR IGNORE INTO assignment_queue_tickets (chat_id, ticket_id, created_at)
       VALUES (?, ?, ?);`,
      [chatId, ticketId, createdAtMs],
    );
    const saved = this.db.query<{ ticket_id: string }, [string]>(
      'SELECT ticket_id FROM assignment_queue_tickets WHERE chat_id = ?;',
    ).get(chatId);
    return saved?.ticket_id ?? ticketId;
  }

  /** Returns unassigned open/pending chats in blind FIFO order — zero contact details exposed. */
  getBlindQueue(limit = 50, nowMs = Date.now()): BlindQueueItem[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    return withImmediateTxn(this.db, () => {
      const rows = this.db.query<CandidateChatRow, [number]>(
        `SELECT c.id, c.conversation_status,
                COALESCE(t.created_at, c.first_inbound_at, c.last_timestamp, c.status_changed_at, 0) AS waiting_since,
                c.is_group, t.ticket_id
         FROM chats c
         LEFT JOIN assignment_queue_tickets t ON t.chat_id = c.id
         WHERE c.conversation_status IN ('open', 'pending') AND c.assignee IS NULL
         ORDER BY waiting_since ASC, c.rowid ASC
         LIMIT ?;`,
      ).all(bounded);
      return rows.map((row, index) => {
        const ticketId = row.ticket_id ?? this.ensureTicket(row.id, row.waiting_since > 0 ? row.waiting_since : nowMs);
        const status: 'open' | 'pending' = row.conversation_status === 'pending' ? 'pending' : 'open';
        return {
          ticketId,
          position: index + 1,
          status,
          waitingSince: row.waiting_since,
          waitingMs: row.waiting_since > 0 ? Math.max(0, nowMs - row.waiting_since) : 0,
          isGroup: row.is_group === 1,
        };
      });
    });
  }

  /** Records a completed assignment inside the caller's active transaction. */
  private commitAssignment(
    chatId: string,
    assignee: string,
    actor: 'system' | 'owner',
    nowMs: number,
  ): void {
    const maxRow = this.db.query<{ max_at: number | null }, []>(
      'SELECT MAX(last_assigned_at) AS max_at FROM assignment_roster_state;',
    ).get();
    const effectiveAssignedAt = Math.max(nowMs, (maxRow?.max_at ?? 0) + 1);
    this.db.run(
      `INSERT INTO conversation_lifecycle_events (id, chat_id, kind, from_status, to_status, assignee, actor, created_at)
       VALUES (?, ?, 'assigned', NULL, NULL, ?, ?, ?);`,
      [crypto.randomUUID(), chatId, assignee, actor, nowMs],
    );
    this.db.run(
      `INSERT INTO assignment_roster_state (member_id, last_assigned_at, opted_out, updated_at)
       VALUES (?, ?, 0, ?)
       ON CONFLICT(member_id) DO UPDATE SET last_assigned_at = excluded.last_assigned_at, updated_at = excluded.updated_at;`,
      [assignee, effectiveAssignedAt, nowMs],
    );
    this.db.run('DELETE FROM assignment_queue_tickets WHERE chat_id = ?;', [chatId]);
    this.crmStore.enqueueWebhookEvent('conversation.assigned', { chatId, assignee });
  }

  /**
   * Atomically claims the oldest unassigned open/pending conversation (blind FIFO head).
   * Guaranteed to yield at most one winner per conversation across concurrent connections.
   */
  claimNextConversation(assignee: string, nowMs = Date.now()): ClaimNextResult {
    if (!isValidAssignee(assignee)) return { ok: false, reason: 'invalid_assignee' };
    return withImmediateTxn(this.db, () => {
      const candidates = this.db.query<{ id: string; ticket_id: string | null }, []>(
        `SELECT c.id, t.ticket_id
         FROM chats c
         LEFT JOIN assignment_queue_tickets t ON t.chat_id = c.id
         WHERE c.conversation_status IN ('open', 'pending') AND c.assignee IS NULL
         ORDER BY COALESCE(t.created_at, c.first_inbound_at, c.last_timestamp, c.status_changed_at, 0) ASC, c.rowid ASC
         LIMIT 25;`,
      ).all();

      for (const candidate of candidates) {
        const res = this.db.run(
          `UPDATE chats SET assignee = ?, lifecycle_version = lifecycle_version + 1
           WHERE id = ? AND assignee IS NULL AND conversation_status IN ('open', 'pending');`,
          [assignee, candidate.id],
        );
        if (res.changes !== 1) continue;
        const ticketId = candidate.ticket_id ?? `q_${crypto.randomUUID()}`;
        this.commitAssignment(candidate.id, assignee, 'owner', nowMs);
        const chat = this.getChat(candidate.id);
        if (!chat) return { ok: false, reason: 'queue_empty' };
        return { ok: true, assignee, assignedAt: nowMs, ticketId, chat };
      }
      return { ok: false, reason: 'queue_empty' };
    });
  }

  /**
   * Evaluates the configured strategy for one conversation.
   * `manual` makes zero mutations; `pick_next` only ensures an opaque queue ticket exists.
   */
  autoAssignConversation(
    chatId: string,
    options: {
      candidates: readonly RosterAssignmentCandidate[];
      nowMs?: number;
      timeZone?: string | null;
      scope?: string;
    },
  ): AutoAssignResult {
    const nowMs = options.nowMs ?? Date.now();
    const strategy = this.getStrategy(options.scope ?? DEFAULT_SCOPE);
    if (strategy === 'manual') {
      return { ok: true, assigned: false, strategy: 'manual', reason: 'manual_strategy' };
    }
    return withImmediateTxn(this.db, () => {
      const chat = this.getChat(chatId);
      if (!chat) return { ok: false, reason: 'not_found' };
      if ((chat.conversationStatus ?? 'open') === 'resolved') {
        return { ok: true, assigned: false, strategy, reason: 'chat_resolved' };
      }
      if (chat.assignee) {
        return { ok: true, assigned: false, strategy, reason: 'already_assigned' };
      }
      if (strategy === 'pick_next') {
        const initialWait = chat.firstInboundAt ?? chat.lastTimestamp ?? chat.statusChangedAt ?? nowMs;
        this.ensureTicket(chatId, initialWait > 0 ? initialWait : nowMs);
        return { ok: true, assigned: false, strategy: 'pick_next', reason: 'queued_for_pick_next' };
      }

      const states = this.getMemberStates();
      const hydrated = options.candidates
        .filter((candidate) => isValidAssignee(candidate.id))
        .map((candidate) => ({
          id: candidate.id,
          workStartHour: candidate.workStartHour,
          workEndHour: candidate.workEndHour,
          active: candidate.active,
          optedOut: candidate.optedOut || (states.get(candidate.id)?.optedOut ?? false),
        }));
      const available = filterAvailableCandidates(hydrated, nowMs, options.timeZone);
      if (available.length === 0) {
        return { ok: true, assigned: false, strategy, reason: 'no_available_member' };
      }

      const lastAssignedByMember = new Map<string, number | null>();
      for (const candidate of available) {
        lastAssignedByMember.set(candidate.id, states.get(candidate.id)?.lastAssignedAt ?? null);
      }
      const winner = strategy === 'round_robin'
        ? pickRoundRobinCandidate(available, lastAssignedByMember)
        : pickLoadBalancedCandidate(available, this.getOpenAssignedCounts(), lastAssignedByMember);
      if (!winner) {
        return { ok: true, assigned: false, strategy, reason: 'no_available_member' };
      }

      const res = this.db.run(
        `UPDATE chats SET assignee = ?, lifecycle_version = lifecycle_version + 1
         WHERE id = ? AND assignee IS NULL AND conversation_status IN ('open', 'pending');`,
        [winner.id, chatId],
      );
      if (res.changes !== 1) {
        return { ok: true, assigned: false, strategy, reason: 'already_assigned' };
      }
      this.commitAssignment(chatId, winner.id, 'system', nowMs);
      const updated = this.getChat(chatId) ?? chat;
      return { ok: true, assigned: true, strategy, assignee: winner.id, assignedAt: nowMs, chat: updated };
    });
  }
}
