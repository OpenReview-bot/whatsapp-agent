/**
 * The durable side of the Salla webhook ledger (docs/salla/02 §5.3): claim due receipts under a
 * lease in arrival order, finish them, or schedule a retry on the backoff ladder until they are dead-lettered.
 *
 * A receipt is claimed when it is queued and due, or when a worker's lease on it expired (the
 * process stopped mid-work). Claiming bumps `attempts`, so a receipt that keeps crashing its
 * worker still reaches the dead-letter threshold.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import { redactSecrets } from '../security/token-vault';

export const RECEIPT_LEASE_MS = 60_000;
export const MAX_RECEIPT_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 300_000;
const MAX_ERROR_LENGTH = 300;

export interface ClaimedReceipt {
  deliveryKey: string;
  merchantId: string;
  eventName: string;
  /** The stored (masked) JSON payload. */
  rawPayload: string;
  /** Attempts including this one. */
  attempts: number;
}

interface ReceiptRow {
  delivery_key: string;
  merchant_id: string;
  event_name: string;
  raw_payload: string;
  attempts: number;
}

/** The wait before the next try after `attempts` tries: 2 s doubling, capped at 5 minutes. */
export function receiptBackoffMs(attempts: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts));
}

/** An error reason safe to store: secrets masked, one line, bounded. */
export function redactedReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const masked = redactSecrets(message);
  const text = typeof masked === 'string' ? masked : 'error';
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_LENGTH) || 'error';
}

export class SallaReceiptQueue {
  constructor(private readonly db: Database) {}

  /** Leases up to `limit` due receipts, oldest first. */
  claimDue(now: number, limit: number): ClaimedReceipt[] {
    const size = Math.max(1, Math.min(50, Math.trunc(limit)));
    return sqliteTransaction(this.db, 'immediate', () => {
      const rows = this.db.query<ReceiptRow, [number, number, number]>(`SELECT delivery_key, merchant_id, event_name, raw_payload, attempts
        FROM salla_webhook_receipts
        WHERE (status = 'queued' AND next_attempt_at_ms <= ?) OR (status = 'processing' AND lease_until_ms < ?)
        ORDER BY received_at_ms ASC, rowid ASC LIMIT ?`).all(now, now, size);
      const claim = this.db.query(`UPDATE salla_webhook_receipts SET status = 'processing', attempts = attempts + 1, lease_until_ms = ?
        WHERE delivery_key = ?`);
      return rows.map((row) => {
        claim.run(now + RECEIPT_LEASE_MS, row.delivery_key);
        return {
          deliveryKey: row.delivery_key, merchantId: row.merchant_id, eventName: row.event_name,
          rawPayload: row.raw_payload, attempts: row.attempts + 1,
        };
      });
    });
  }

  complete(deliveryKey: string, now: number, note?: string): void {
    this.db.query(`UPDATE salla_webhook_receipts SET status = 'completed', processed_at_ms = ?, lease_until_ms = NULL, last_error = ?
      WHERE delivery_key = ?`).run(now, note ?? null, deliveryKey);
  }

  /** Schedules a retry, or dead-letters the receipt once it has used its attempts. Returns the new status. */
  fail(receipt: Pick<ClaimedReceipt, 'deliveryKey' | 'attempts'>, error: unknown, now: number): 'queued' | 'dead' {
    const reason = redactedReason(error);
    if (receipt.attempts >= MAX_RECEIPT_ATTEMPTS) {
      this.db.query(`UPDATE salla_webhook_receipts SET status = 'dead', last_error = ?, lease_until_ms = NULL, processed_at_ms = ?
        WHERE delivery_key = ?`).run(reason, now, receipt.deliveryKey);
      return 'dead';
    }
    this.db.query(`UPDATE salla_webhook_receipts SET status = 'queued', last_error = ?, lease_until_ms = NULL, next_attempt_at_ms = ?
      WHERE delivery_key = ?`).run(reason, now + receiptBackoffMs(receipt.attempts), receipt.deliveryKey);
    return 'queued';
  }

  /** A receipt's state, for health views and tests. */
  state(deliveryKey: string): { status: string; attempts: number; lastError: string | null; nextAttemptAtMs: number } | undefined {
    const row = this.db.query<{ status: string; attempts: number; last_error: string | null; next_attempt_at_ms: number }, [string]>(
      'SELECT status, attempts, last_error, next_attempt_at_ms FROM salla_webhook_receipts WHERE delivery_key = ?',
    ).get(deliveryKey);
    return row ? { status: row.status, attempts: row.attempts, lastError: row.last_error, nextAttemptAtMs: row.next_attempt_at_ms } : undefined;
  }

  /** The earliest time a queued receipt is due, or undefined when none waits. */
  nextDueAt(): number | undefined {
    const row = this.db.query<{ due: number | null }, []>("SELECT MIN(next_attempt_at_ms) AS due FROM salla_webhook_receipts WHERE status = 'queued'").get();
    return row?.due ?? undefined;
  }
}

export class SallaRefreshLeases {
  constructor(private readonly db: Database) {}

  /** Takes the merchant's refresh lease for `holder`; false while another holder's lease is live. */
  acquire(merchantId: string, holder: string, now: number, ttlMs: number): boolean {
    const result = this.db.query(`INSERT INTO salla_refresh_leases (merchant_id, holder, expires_at_ms) VALUES (?, ?, ?)
      ON CONFLICT(merchant_id) DO UPDATE SET holder = excluded.holder, expires_at_ms = excluded.expires_at_ms
      WHERE salla_refresh_leases.expires_at_ms < ? OR salla_refresh_leases.holder = excluded.holder`)
      .run(merchantId, holder, now + ttlMs, now);
    return result.changes === 1;
  }

  release(merchantId: string, holder: string): void {
    this.db.query('DELETE FROM salla_refresh_leases WHERE merchant_id = ? AND holder = ?').run(merchantId, holder);
  }
}
