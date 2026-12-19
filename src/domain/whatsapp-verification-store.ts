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

/**
 * #493: the durable onWhatsApp verification cache. One row per canonical
 * phone number (digits only, the same identity `src/crm/phone.ts` produces),
 * holding the last proven registration status with its own expiry: positive
 * and negative results age out on different TTLs, because a number that is
 * not on WhatsApp today may register tomorrow while a registered number
 * rarely deregisters.
 *
 * Fail-safe contract: this store only ever persists proven statuses
 * (`on_whatsapp` / `not_on_whatsapp`). A failed or unsupported check is an
 * attempt, never a status — `recordAttemptFailure` stamps the attempt
 * metadata so the service can back off, but it cannot create or flip a
 * status row. Unknown is therefore unrepresentable as "not on WhatsApp".
 *
 * Retention mirrors the call log (#500): rows expired past the grace window
 * are pruned in bounded batches on write.
 */

export type VerificationStatus = 'on_whatsapp' | 'not_on_whatsapp';
export const VERIFICATION_STATUSES: readonly VerificationStatus[] = ['on_whatsapp', 'not_on_whatsapp'];

export type VerificationSource = 'onwhatsapp' | 'inbound' | 'send_accepted' | 'send_receipt' | 'manual';
export const VERIFICATION_SOURCES: readonly VerificationSource[] = [
  'onwhatsapp', 'inbound', 'send_accepted', 'send_receipt', 'manual',
];

export interface VerificationRecord {
  /** Canonical digits (country code + national number), the cache key. */
  phoneDigits: string;
  chatId: string;
  status: VerificationStatus;
  /** WhatsApp LID captured for this number, when the transport reported one. */
  lidJid?: string;
  source: VerificationSource;
  checkedAt: number;
  expiresAt: number;
  checkCount: number;
  lastAttemptAt?: number;
  /** Error class only; provider error text never reaches the row. */
  lastErrorClass?: string;
  consecutiveFailures: number;
  updatedAt: number;
}

export interface VerificationUpsert {
  phoneDigits: string;
  chatId: string;
  status: VerificationStatus;
  lidJid?: string;
  source: VerificationSource;
  checkedAt: number;
  expiresAt: number;
}

export interface VerificationListFilter {
  status?: VerificationStatus;
  /** Only rows whose expiry is at or before this instant (stale entries). */
  staleBefore?: number;
  limit?: number;
  offset?: number;
}

export interface VerificationStoreStats {
  total: number;
  onWhatsapp: number;
  notOnWhatsapp: number;
  fresh: number;
  stale: number;
  withLid: number;
}

/** Expired rows are kept this long past expiry (operator history), then pruned. */
export const VERIFICATION_RETENTION_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 200;

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS whatsapp_verification (
    phone_digits TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    status TEXT NOT NULL,
    lid_jid TEXT,
    source TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    check_count INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER,
    last_error_class TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_whatsapp_verification_chat ON whatsapp_verification(chat_id);
  CREATE INDEX IF NOT EXISTS idx_whatsapp_verification_status_expiry ON whatsapp_verification(status, expires_at);
  CREATE INDEX IF NOT EXISTS idx_whatsapp_verification_lid ON whatsapp_verification(lid_jid);
`;

function decodeRecord(row: unknown): VerificationRecord {
  const record = readSqliteRow(row);
  const lidJid = readNullableSqliteText(record, 'lid_jid');
  const lastAttemptAt = readNullableSqliteNumber(record, 'last_attempt_at');
  const lastErrorClass = readNullableSqliteText(record, 'last_error_class');
  return {
    phoneDigits: readSqliteText(record, 'phone_digits'),
    chatId: readSqliteText(record, 'chat_id'),
    status: readChoice(record.status, VERIFICATION_STATUSES, 'verification status'),
    ...(lidJid !== null ? { lidJid } : {}),
    source: readChoice(record.source, VERIFICATION_SOURCES, 'verification source'),
    checkedAt: readSqliteNumber(record, 'checked_at'),
    expiresAt: readSqliteNumber(record, 'expires_at'),
    checkCount: readSqliteNumber(record, 'check_count'),
    ...(lastAttemptAt !== null ? { lastAttemptAt } : {}),
    ...(lastErrorClass !== null ? { lastErrorClass } : {}),
    consecutiveFailures: readSqliteNumber(record, 'consecutive_failures'),
    updatedAt: readSqliteNumber(record, 'updated_at'),
  };
}

export class WhatsAppVerificationStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'whatsapp.verification', [
      { version: 1, name: 'baseline', up: () => { db.exec(TABLE_SQL); } },
    ]);
  }

  getByDigits(phoneDigits: string): VerificationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM whatsapp_verification WHERE phone_digits = ?').get(phoneDigits);
    return row === null ? undefined : decodeRecord(row);
  }

  getByChatId(chatId: string): VerificationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM whatsapp_verification WHERE chat_id = ?').get(chatId);
    return row === null ? undefined : decodeRecord(row);
  }

  getByLid(lidJid: string): VerificationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM whatsapp_verification WHERE lid_jid = ?').get(lidJid);
    return row === null ? undefined : decodeRecord(row);
  }

  /**
   * Persists one proven result. Returns the stored record plus whether the
   * status transitioned (new row, or a flip), which is the catalog-emission
   * trigger: cache refreshes of the same status stay silent.
   */
  upsertResult(input: VerificationUpsert): { record: VerificationRecord; transitioned: boolean; previousStatus?: VerificationStatus } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getByDigits(input.phoneDigits);
      const now = input.checkedAt;
      if (!existing) {
        this.db.prepare(`
          INSERT INTO whatsapp_verification (
            phone_digits, chat_id, status, lid_jid, source, checked_at, expires_at,
            check_count, last_attempt_at, last_error_class, consecutive_failures, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, 0, ?)
        `).run(
          input.phoneDigits, input.chatId, input.status, input.lidJid ?? null, input.source,
          input.checkedAt, input.expiresAt, now, now,
        );
        this.prune(now);
        return { record: this.require(input.phoneDigits), transitioned: true };
      }
      const transitioned = existing.status !== input.status;
      this.db.prepare(`
        UPDATE whatsapp_verification SET
          chat_id = ?, status = ?, lid_jid = COALESCE(?, lid_jid), source = ?,
          checked_at = ?, expires_at = ?, check_count = check_count + 1,
          last_attempt_at = ?, last_error_class = NULL, consecutive_failures = 0, updated_at = ?
        WHERE phone_digits = ?
      `).run(
        input.chatId, input.status, input.lidJid ?? null, input.source,
        input.checkedAt, input.expiresAt, now, now, input.phoneDigits,
      );
      return {
        record: this.require(input.phoneDigits),
        transitioned,
        ...(transitioned ? { previousStatus: existing.status } : {}),
      };
    });
  }

  /**
   * Records a proven-reachable observation (inbound message, accepted send,
   * delivery receipt) without a live check. Writes only when the row is
   * missing, stale, or negative, so a busy conversation does not rewrite
   * the cache on every message; a negative row flips (the number must have
   * registered). Returns undefined when the fresh positive already covers it.
   */
  recordProvenReachable(input: {
    phoneDigits: string;
    chatId: string;
    source: Exclude<VerificationSource, 'onwhatsapp' | 'manual'>;
    now: number;
    expiresAt: number;
  }): { record: VerificationRecord; transitioned: boolean; previousStatus?: VerificationStatus } | undefined {
    const existing = this.getByDigits(input.phoneDigits);
    if (existing && existing.status === 'on_whatsapp' && existing.expiresAt > input.now) {
      return undefined;
    }
    return this.upsertResult({
      phoneDigits: input.phoneDigits,
      chatId: input.chatId,
      status: 'on_whatsapp',
      source: input.source,
      checkedAt: input.now,
      expiresAt: input.expiresAt,
    });
  }

  /**
   * Stamps a failed live attempt for backoff. Never creates a status: with
   * no existing row there is nothing to stamp, and the service's in-memory
   * attempt cooldown covers the no-row case.
   */
  recordAttemptFailure(phoneDigits: string, errorClass: string, now: number): void {
    this.db.prepare(`
      UPDATE whatsapp_verification SET
        last_attempt_at = ?, last_error_class = ?, consecutive_failures = consecutive_failures + 1,
        updated_at = ?
      WHERE phone_digits = ?
    `).run(now, errorClass.slice(0, 120), now, phoneDigits);
  }

  /**
   * Drops the cached verdict for a number whose identity changed (contact
   * merge, import phone update, operator action). The next send re-verifies
   * from scratch instead of trusting a verdict recorded for a stale binding.
   */
  invalidate(phoneDigits: string): boolean {
    const result = this.db.prepare('DELETE FROM whatsapp_verification WHERE phone_digits = ?').run(phoneDigits);
    return result.changes > 0;
  }

  list(filter: VerificationListFilter = {}): { records: VerificationRecord[]; total: number } {
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    if (filter.staleBefore !== undefined) { clauses.push('expires_at <= ?'); params.push(filter.staleBefore); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = readSqliteRow(this.db.prepare(`SELECT COUNT(*) AS c FROM whatsapp_verification ${where}`).get(...params));
    const rows = this.db.prepare(
      `SELECT * FROM whatsapp_verification ${where} ORDER BY checked_at DESC, phone_digits DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    return { records: rows.map(decodeRecord), total: readSqliteNumber(totalRow, 'c') };
  }

  stats(now: number): VerificationStoreStats {
    const row = readSqliteRow(this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'on_whatsapp' THEN 1 ELSE 0 END) AS on_whatsapp,
        SUM(CASE WHEN status = 'not_on_whatsapp' THEN 1 ELSE 0 END) AS not_on_whatsapp,
        SUM(CASE WHEN expires_at > ? THEN 1 ELSE 0 END) AS fresh,
        SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END) AS stale,
        SUM(CASE WHEN lid_jid IS NOT NULL THEN 1 ELSE 0 END) AS with_lid
      FROM whatsapp_verification
    `).get(now, now));
    const count = (field: string): number => readNullableSqliteNumber(row, field) ?? 0;
    return {
      total: count('total'),
      onWhatsapp: count('on_whatsapp'),
      notOnWhatsapp: count('not_on_whatsapp'),
      fresh: count('fresh'),
      stale: count('stale'),
      withLid: count('with_lid'),
    };
  }

  /** Bounded prune of rows expired past the grace window; returns rows removed. */
  prune(now: number): number {
    const cutoff = now - VERIFICATION_RETENTION_GRACE_MS;
    const result = this.db.prepare(`
      DELETE FROM whatsapp_verification WHERE phone_digits IN (
        SELECT phone_digits FROM whatsapp_verification
        WHERE expires_at < ?
        ORDER BY expires_at ASC LIMIT ?
      )
    `).run(cutoff, PRUNE_BATCH);
    return result.changes;
  }

  private require(phoneDigits: string): VerificationRecord {
    const record = this.getByDigits(phoneDigits);
    if (!record) throw new Error(`Verification record vanished: ${phoneDigits}`);
    return record;
  }
}
