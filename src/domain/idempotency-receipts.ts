import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { runMigrations } from '../persistence/sqlite/migrations';
import { sqliteTransaction } from './sqlite-values';

/**
 * #454: route-level idempotency receipts, after DeskcommCRM's
 * `lib/api/idempotency.ts` (reserve-before-effect). A write carrying an
 * Idempotency-Key reserves its (scope, key) row BEFORE the effect runs:
 *
 * - same key + same body after completion → the stored response replays,
 *   the effect does not run again (no duplicate sends, webhooks, or keys);
 * - same key + different body → conflict; the key is wrong, not the retry;
 * - same key + same body while the first execution is in flight →
 *   in_progress; retrying with the same key resolves it;
 * - a reservation older than the reservation window is presumed dead (the
 *   process died mid-effect) and the next request takes it over;
 * - a completed receipt past its TTL is a new operation, as the 24h window
 *   promises.
 *
 * The reservation is the row itself, inserted inside an immediate
 * transaction, so the unique (scope, key) primary key decides who executes.
 * The effect is application code (a send, a webhook dispatch) and cannot
 * join the receipt's transaction; what the reservation buys is the atomic
 * start — the effect runs once per key, and "not finished yet" is visible
 * to the second request instead of looking like "never happened".
 *
 * Receipts are pruned by the retention lifecycle (#452): the sweep detects
 * this table and its created_at/expires_at columns at runtime. Until that
 * lands, reserve() also prunes a bounded batch of expired rows so the
 * table stays bounded on its own.
 */

/** How long a completed receipt replays: 24h, the window the API promises. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a reservation (effect in flight) holds its key. Short on
 * purpose: it bounds the effect, not the idempotency window. If the effect
 * is somehow still running when the reservation lapses, the takeover can
 * execute it again — that is why this window and the receipt TTL differ,
 * and why the SendLedger stays as the second line for sends.
 */
export const IDEMPOTENCY_RESERVATION_MS = 60 * 1000;

/** Longest accepted Idempotency-Key; longer keys are rejected, never truncated into a collision. */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

const PRUNE_BATCH = 100;

/**
 * Hash of the operation's identity (the validated request body plus the
 * route parameters that define it). This is the only thing that authorizes
 * replaying a stored response, so the serialization is key-sorted: two
 * equal bodies with different key order must not become a conflict.
 */
export function hashIdempotentIdentity(identity: unknown): string {
  return createHash('sha256').update(canonicalJson(identity ?? null)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface NormalizedIdempotencyKey {
  /** The usable key, when the caller sent one. */
  key?: string;
  /** True when a key was sent but is unusable (too long, control characters). */
  invalid?: true;
}

/**
 * Reads an Idempotency-Key from a header or a client mutation id. No key
 * means the caller did not ask for idempotency and the write executes as
 * before; a present-but-unusable key is an error the caller must fix,
 * never silently ignored into a duplicate effect.
 */
export function normalizeIdempotencyKey(raw: string | undefined | null): NormalizedIdempotencyKey {
  if (raw === undefined || raw === null) return {};
  const key = raw.trim();
  if (!key) return {};
  if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) return { invalid: true };
  for (const ch of key) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return { invalid: true };
  }
  return { key };
}

export type ReserveOutcome =
  /** This request owns the key and must execute, then complete() or release(). */
  | { kind: 'reserved'; reservedAt: number; takeover: boolean }
  /** A completed receipt with the same body: replay it, do not execute. */
  | { kind: 'replay'; statusCode: number; responseJson: string }
  /** The key was already used with a different body. */
  | { kind: 'conflict' }
  /** The same operation is still executing under this key. */
  | { kind: 'in_progress'; retryAfterSeconds: number };

interface ReceiptRow {
  requestHash: string;
  state: 'reserved' | 'completed';
  statusCode: number | null;
  responseJson: string | null;
  reservedAt: number;
  expiresAt: number;
}

export class IdempotencyReceiptStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    runMigrations(this.db, 'idempotency', [
      {
        version: 1,
        name: 'baseline',
        up: (migrationDb) => {
          migrationDb.run(`
            CREATE TABLE IF NOT EXISTS idempotency_receipts (
              scope TEXT NOT NULL,
              idempotency_key TEXT NOT NULL,
              request_hash TEXT NOT NULL,
              state TEXT NOT NULL CHECK (state IN ('reserved', 'completed')),
              status_code INTEGER,
              response_json TEXT,
              chat_id TEXT,
              reserved_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              expires_at INTEGER NOT NULL,
              PRIMARY KEY (scope, idempotency_key)
            );
            CREATE INDEX IF NOT EXISTS idx_idempotency_receipts_expires
              ON idempotency_receipts (expires_at);
          `);
        },
      },
    ]);
  }

  /**
   * Claims (scope, key) for one execution, or reports why this request must
   * not execute. Runs in one immediate transaction so two processes
   * starting on the same file cannot both win the reservation.
   */
  reserve(input: {
    scope: string;
    key: string;
    requestHash: string;
    chatId?: string;
    now?: number;
  }): ReserveOutcome {
    const now = input.now ?? this.now();
    return sqliteTransaction(this.db, 'immediate', () => {
      this.pruneExpiredBatch(now);
      let row = this.read(input.scope, input.key);
      if (row && row.expiresAt <= now) {
        // A receipt past its window does not count: the same key after 24h
        // is a new operation.
        this.db.query('DELETE FROM idempotency_receipts WHERE scope = ? AND idempotency_key = ?')
          .run(input.scope, input.key);
        row = undefined;
      }
      if (!row) {
        this.db.query(`
          INSERT INTO idempotency_receipts
            (scope, idempotency_key, request_hash, state, status_code, response_json, chat_id, reserved_at, created_at, expires_at)
          VALUES (?, ?, ?, 'reserved', NULL, NULL, ?, ?, ?, ?)
        `).run(input.scope, input.key, input.requestHash, input.chatId ?? null, now, now, now + IDEMPOTENCY_TTL_MS);
        return { kind: 'reserved', reservedAt: now, takeover: false } as const;
      }
      if (row.state === 'completed') {
        if (row.requestHash !== input.requestHash) return { kind: 'conflict' } as const;
        if (row.statusCode === null || row.responseJson === null) {
          // A completed row without its response cannot authorize a replay;
          // err toward conflict, never toward re-executing blindly.
          return { kind: 'conflict' } as const;
        }
        return { kind: 'replay', statusCode: row.statusCode, responseJson: row.responseJson } as const;
      }
      const reservationLapsedAt = row.reservedAt + IDEMPOTENCY_RESERVATION_MS;
      if (now < reservationLapsedAt) {
        // Still in flight: the same body waits, a different body means the
        // key is wrong.
        if (row.requestHash !== input.requestHash) return { kind: 'conflict' } as const;
        return {
          kind: 'in_progress',
          retryAfterSeconds: Math.max(1, Math.ceil((reservationLapsedAt - now) / 1000)),
        } as const;
      }
      // The previous owner is presumed dead mid-effect: rewrite its row as
      // a fresh reservation. The reserved_at token moves, so the old owner
      // can no longer complete() over the new one if it turns out alive.
      const taken = this.db.query(`
        UPDATE idempotency_receipts
        SET request_hash = ?, chat_id = ?, reserved_at = ?, created_at = ?, expires_at = ?
        WHERE scope = ? AND idempotency_key = ? AND state = 'reserved' AND reserved_at = ?
      `).run(input.requestHash, input.chatId ?? null, now, now, now + IDEMPOTENCY_TTL_MS, input.scope, input.key, row.reservedAt);
      if (taken.changes !== 1) return { kind: 'in_progress', retryAfterSeconds: 1 } as const;
      return { kind: 'reserved', reservedAt: now, takeover: true } as const;
    });
  }

  /**
   * Stores the terminal response on the reservation this request owns.
   * Returns false when the reservation was taken over meanwhile: the
   * caller still returns its own response (the effect already happened;
   * answering an error would make the client retry and duplicate it),
   * and the new owner stores its receipt instead.
   */
  complete(input: {
    scope: string;
    key: string;
    reservedAt: number;
    statusCode: number;
    responseJson: string;
    now?: number;
  }): boolean {
    const now = input.now ?? this.now();
    const updated = this.db.query(`
      UPDATE idempotency_receipts
      SET state = 'completed', status_code = ?, response_json = ?, expires_at = ?
      WHERE scope = ? AND idempotency_key = ? AND state = 'reserved' AND reserved_at = ?
    `).run(input.statusCode, input.responseJson, now + IDEMPOTENCY_TTL_MS, input.scope, input.key, input.reservedAt);
    return updated.changes === 1;
  }

  /**
   * Frees a reservation whose effect failed, so the retry with the same
   * key executes instead of meeting in_progress from something that is no
   * longer happening. Only the owning reservation (reserved_at token) can
   * be released.
   */
  release(input: { scope: string; key: string; reservedAt: number }): void {
    this.db.query(`
      DELETE FROM idempotency_receipts
      WHERE scope = ? AND idempotency_key = ? AND state = 'reserved' AND reserved_at = ?
    `).run(input.scope, input.key, input.reservedAt);
  }

  /** Deletes expired receipts in one bounded batch; returns how many went. */
  pruneExpired(now: number = this.now(), limit: number = PRUNE_BATCH): number {
    const deleted = this.db.query(`
      DELETE FROM idempotency_receipts
      WHERE rowid IN (SELECT rowid FROM idempotency_receipts WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?)
    `).run(now, limit);
    return deleted.changes;
  }

  private pruneExpiredBatch(now: number): void {
    this.pruneExpired(now, PRUNE_BATCH);
  }

  /** Receipt counts by state, for operator surfaces. */
  counts(): { reserved: number; completed: number } {
    const rows = this.db.query<{ state: string; n: number }, []>(
      'SELECT state, COUNT(*) AS n FROM idempotency_receipts GROUP BY state',
    ).all();
    let reserved = 0;
    let completed = 0;
    for (const row of rows) {
      if (row.state === 'reserved') reserved = row.n;
      if (row.state === 'completed') completed = row.n;
    }
    return { reserved, completed };
  }

  private read(scope: string, key: string): ReceiptRow | undefined {
    const row = this.db.query<Record<string, unknown>, [string, string]>(`
      SELECT request_hash, state, status_code, response_json, reserved_at, expires_at
      FROM idempotency_receipts WHERE scope = ? AND idempotency_key = ?
    `).get(scope, key);
    if (!row) return undefined;
    const state = row.state;
    if (state !== 'reserved' && state !== 'completed') throw new TypeError('Invalid idempotency receipt state');
    return {
      requestHash: typeof row.request_hash === 'string' ? row.request_hash : '',
      state,
      statusCode: typeof row.status_code === 'number' ? row.status_code : null,
      responseJson: typeof row.response_json === 'string' ? row.response_json : null,
      reservedAt: typeof row.reserved_at === 'number' ? row.reserved_at : 0,
      expiresAt: typeof row.expires_at === 'number' ? row.expires_at : 0,
    };
  }
}
