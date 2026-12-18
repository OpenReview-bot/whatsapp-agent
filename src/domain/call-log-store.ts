import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  readChoice,
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from './sqlite-values';
import type { BaileysCallStatus } from '../transport/call-events';

/**
 * #500: the durable call log. One row per call id: the Baileys event sequence
 * (offer → ringing → reject/accept/timeout → terminate) folds into a single
 * record whose status only moves forward, so duplicate or out-of-order
 * events can never resurrect a finished call or double-send its fallback.
 *
 * Retention follows the operational-ledger discipline of #452: terminal rows
 * older than the window are pruned in bounded batches on write, the same
 * self-bounding pattern the idempotency receipts use. Offered/accepted rows
 * are live state and are never pruned.
 */

export type CallStatus = 'offered' | 'accepted' | 'rejected' | 'timeout' | 'terminated';
export const CALL_STATUSES: readonly CallStatus[] = ['offered', 'accepted', 'rejected', 'timeout', 'terminated'];

export type CallRejectOutcome =
  | 'not_attempted'
  | 'rejected_by_agent'
  | 'rejected_by_owner_device'
  | 'failed';

export type CallFallbackOutcome = 'pending' | 'sent' | 'suppressed' | 'failed';

export interface CallRecord {
  callId: string;
  chatId: string;
  /** Raw caller JID as reported by the transport (LID form preserved). */
  callerJid: string;
  direction: 'inbound';
  isVideo: boolean;
  isGroup: boolean;
  status: CallStatus;
  offeredAt: number;
  updatedAt: number;
  acceptedAt?: number;
  endedAt?: number;
  rejectOutcome: CallRejectOutcome;
  /** Error class only; provider error text never reaches the log row. */
  rejectError?: string;
  fallbackOutcome: CallFallbackOutcome;
  fallbackReason?: string;
  fallbackIntentId?: string;
  fallbackAt?: number;
}

export interface CallEventInput {
  callId: string;
  chatId: string;
  callerJid: string;
  isVideo: boolean;
  isGroup: boolean;
  status: BaileysCallStatus;
  timestamp: number;
}

export interface CallListFilter {
  chatId?: string;
  status?: CallStatus;
  limit?: number;
  offset?: number;
}

/** Terminal call rows are kept this long before the bounded prune removes them. */
export const CALL_LOG_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 200;
const TERMINAL_STATUSES: ReadonlySet<CallStatus> = new Set(['rejected', 'timeout', 'terminated']);

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS call_log (
    call_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    caller_jid TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'inbound',
    is_video INTEGER NOT NULL DEFAULT 0,
    is_group INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    offered_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    accepted_at INTEGER,
    ended_at INTEGER,
    reject_outcome TEXT NOT NULL DEFAULT 'not_attempted',
    reject_error TEXT,
    fallback_outcome TEXT NOT NULL DEFAULT 'pending',
    fallback_reason TEXT,
    fallback_intent_id TEXT,
    fallback_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_call_log_chat_time ON call_log(chat_id, offered_at DESC);
  CREATE INDEX IF NOT EXISTS idx_call_log_status_time ON call_log(status, offered_at DESC);
  CREATE INDEX IF NOT EXISTS idx_call_log_fallback ON call_log(chat_id, fallback_at DESC);
`;

function initialStatus(status: BaileysCallStatus): CallStatus {
  switch (status) {
    case 'accept': return 'accepted';
    case 'reject': return 'rejected';
    case 'timeout': return 'timeout';
    case 'terminate': return 'terminated';
    default: return 'offered';
  }
}

function decodeCallRecord(row: unknown): CallRecord {
  const record = readSqliteRow(row);
  const acceptedAt = readNullableSqliteNumber(record, 'accepted_at');
  const endedAt = readNullableSqliteNumber(record, 'ended_at');
  const rejectError = readNullableSqliteText(record, 'reject_error');
  const fallbackReason = readNullableSqliteText(record, 'fallback_reason');
  const fallbackIntentId = readNullableSqliteText(record, 'fallback_intent_id');
  const fallbackAt = readNullableSqliteNumber(record, 'fallback_at');
  return {
    callId: readSqliteText(record, 'call_id'),
    chatId: readSqliteText(record, 'chat_id'),
    callerJid: readSqliteText(record, 'caller_jid'),
    direction: 'inbound',
    isVideo: readSqliteNumber(record, 'is_video') === 1,
    isGroup: readSqliteNumber(record, 'is_group') === 1,
    status: readChoice(record.status, CALL_STATUSES, 'call status'),
    offeredAt: readSqliteNumber(record, 'offered_at'),
    updatedAt: readSqliteNumber(record, 'updated_at'),
    ...(acceptedAt !== null ? { acceptedAt } : {}),
    ...(endedAt !== null ? { endedAt } : {}),
    rejectOutcome: readChoice(
      record.reject_outcome,
      ['not_attempted', 'rejected_by_agent', 'rejected_by_owner_device', 'failed'],
      'call reject outcome',
    ),
    ...(rejectError !== null ? { rejectError } : {}),
    fallbackOutcome: readChoice(
      record.fallback_outcome,
      ['pending', 'sent', 'suppressed', 'failed'],
      'call fallback outcome',
    ),
    ...(fallbackReason !== null ? { fallbackReason } : {}),
    ...(fallbackIntentId !== null ? { fallbackIntentId } : {}),
    ...(fallbackAt !== null ? { fallbackAt } : {}),
  };
}

export class CallLogStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'calls.log', [{ version: 1, name: 'baseline', up: () => { db.exec(TABLE_SQL); } }]);
  }

  /**
   * Folds one transport event into the call's record. Status transitions only
   * move forward: terminal states are sticky (a trailing terminate only
   * stamps ended_at), and an owner-device reject is recorded as such unless
   * the agent's own reject already claimed the outcome.
   */
  recordEvent(event: CallEventInput): { record: CallRecord; created: boolean; statusChanged: boolean } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.get(event.callId);
      if (!existing) {
        const status = initialStatus(event.status);
        const terminal = TERMINAL_STATUSES.has(status);
        this.db.prepare(`
          INSERT INTO call_log (
            call_id, chat_id, caller_jid, direction, is_video, is_group, status,
            offered_at, updated_at, accepted_at, ended_at, reject_outcome
          ) VALUES (?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          event.callId, event.chatId, event.callerJid,
          event.isVideo ? 1 : 0, event.isGroup ? 1 : 0, status,
          event.timestamp, event.timestamp,
          status === 'accepted' ? event.timestamp : null,
          terminal ? event.timestamp : null,
          status === 'rejected' ? 'rejected_by_owner_device' : 'not_attempted',
        );
        this.prune(event.timestamp);
        return { record: this.require(event.callId), created: true, statusChanged: true };
      }

      const next = this.transition(existing, event);
      if (next) {
        this.db.prepare(`
          UPDATE call_log SET status = ?, updated_at = ?, accepted_at = ?, ended_at = ?, reject_outcome = ?
          WHERE call_id = ?
        `).run(next.status, next.updatedAt, next.acceptedAt ?? null, next.endedAt ?? null, next.rejectOutcome, event.callId);
      } else if (event.timestamp > existing.updatedAt) {
        this.db.prepare('UPDATE call_log SET updated_at = ? WHERE call_id = ?').run(event.timestamp, event.callId);
      }
      const record = this.require(event.callId);
      return { record, created: false, statusChanged: record.status !== existing.status };
    });
  }

  private transition(existing: CallRecord, event: CallEventInput): CallRecord | null {
    if (TERMINAL_STATUSES.has(existing.status)) {
      // A terminate trailing a reject/timeout only completes the timestamps.
      if (event.status === 'terminate' && existing.endedAt === undefined) {
        return { ...existing, endedAt: event.timestamp, updatedAt: Math.max(existing.updatedAt, event.timestamp) };
      }
      return null;
    }
    const updatedAt = Math.max(existing.updatedAt, event.timestamp);
    switch (event.status) {
      case 'accept':
        return existing.status === 'offered'
          ? { ...existing, status: 'accepted', acceptedAt: event.timestamp, updatedAt }
          : null;
      case 'reject':
        return existing.status === 'offered'
          ? {
              ...existing, status: 'rejected', endedAt: event.timestamp, updatedAt,
              rejectOutcome: existing.rejectOutcome === 'rejected_by_agent'
                ? existing.rejectOutcome
                : 'rejected_by_owner_device',
            }
          : null;
      case 'timeout':
        return existing.status === 'offered'
          ? { ...existing, status: 'timeout', endedAt: event.timestamp, updatedAt }
          : null;
      case 'terminate':
        return { ...existing, status: 'terminated', endedAt: event.timestamp, updatedAt };
      default:
        return null;
    }
  }

  /** The agent's rejectCall succeeded: the call is rejected now, whatever Baileys echoes after. */
  markAgentRejected(callId: string, now: number): CallRecord {
    this.db.prepare(`
      UPDATE call_log SET status = 'rejected', reject_outcome = 'rejected_by_agent',
        reject_error = NULL, ended_at = COALESCE(ended_at, ?), updated_at = ?
      WHERE call_id = ? AND status = 'offered'
    `).run(now, now, callId);
    return this.require(callId);
  }

  /** Records a failed reject attempt; the call itself stays offered until it ends on its own. */
  markRejectFailed(callId: string, errorClass: string, now: number): CallRecord {
    this.db.prepare(`
      UPDATE call_log SET reject_outcome = 'failed', reject_error = ?, updated_at = ?
      WHERE call_id = ?
    `).run(errorClass.slice(0, 120), now, callId);
    return this.require(callId);
  }

  setFallbackOutcome(
    callId: string,
    outcome: Exclude<CallFallbackOutcome, 'pending'>,
    options: { reason?: string; intentId?: string; now: number },
  ): CallRecord {
    this.db.prepare(`
      UPDATE call_log SET fallback_outcome = ?, fallback_reason = ?, fallback_intent_id = ?,
        fallback_at = ?, updated_at = ?
      WHERE call_id = ? AND fallback_outcome = 'pending'
    `).run(
      outcome, options.reason ?? null, options.intentId ?? null,
      outcome === 'sent' ? options.now : null, options.now, callId,
    );
    return this.require(callId);
  }

  get(callId: string): CallRecord | undefined {
    const row = this.db.prepare('SELECT * FROM call_log WHERE call_id = ?').get(callId);
    return row === null ? undefined : decodeCallRecord(row);
  }

  list(filter: CallListFilter = {}): { calls: CallRecord[]; total: number } {
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.chatId) { clauses.push('chat_id = ?'); params.push(filter.chatId); }
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = readSqliteRow(this.db.prepare(`SELECT COUNT(*) AS c FROM call_log ${where}`).get(...params));
    const rows = this.db.prepare(
      `SELECT * FROM call_log ${where} ORDER BY offered_at DESC, call_id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    return { calls: rows.map(decodeCallRecord), total: readSqliteNumber(totalRow, 'c') };
  }

  /** When the last fallback text actually went out to this contact (cooldown input). */
  lastFallbackSentAt(chatId: string): number | undefined {
    const row = this.db.prepare(`
      SELECT MAX(fallback_at) AS at FROM call_log
      WHERE chat_id = ? AND fallback_outcome = 'sent' AND fallback_at IS NOT NULL
    `).get(chatId);
    const at = row === null ? null : readNullableSqliteNumber(readSqliteRow(row), 'at');
    return at ?? undefined;
  }

  /** Bounded prune of terminal rows past the retention window; returns rows removed. */
  prune(now: number): number {
    const cutoff = now - CALL_LOG_RETENTION_MS;
    const result = this.db.prepare(`
      DELETE FROM call_log WHERE call_id IN (
        SELECT call_id FROM call_log
        WHERE status IN ('rejected', 'timeout', 'terminated') AND offered_at < ?
        ORDER BY offered_at ASC LIMIT ?
      )
    `).run(cutoff, PRUNE_BATCH);
    return result.changes;
  }

  private require(callId: string): CallRecord {
    const record = this.get(callId);
    if (!record) throw new Error(`Call record vanished: ${callId}`);
    return record;
  }
}
