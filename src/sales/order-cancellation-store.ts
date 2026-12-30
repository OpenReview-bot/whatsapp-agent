import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import type { OrderTimeline, OrderTimelineEntry } from './types';

/**
 * #944: one cancellation request per order, kept beside the orders in the pipeline file under its
 * own migration stream. Approving only marks the request; the order itself changes when the store
 * or the owner cancels it.
 */
export type CancellationRequestState = 'pending' | 'approved' | 'rejected';

export interface CancellationRequest {
  id: string;
  brandId: string;
  orderId: string;
  chatId: string;
  refundNeeded: boolean;
  state: CancellationRequestState;
  createdAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
  /** When the owner notice for this request went out; absent until it has. */
  notifiedAt?: number;
}

type Row = {
  id: string; brand_id: string; order_id: string; chat_id: string; refund_needed: number; state: string;
  created_at: number; resolved_at: number | null; resolved_by: string | null; notified_at: number | null;
};

const mapRow = (row: Row): CancellationRequest => ({
  id: row.id, brandId: row.brand_id, orderId: row.order_id, chatId: row.chat_id, refundNeeded: row.refund_needed === 1,
  state: row.state === 'approved' || row.state === 'rejected' ? row.state : 'pending',
  createdAt: row.created_at,
  ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  ...(row.resolved_by !== null ? { resolvedBy: row.resolved_by } : {}),
  ...(row.notified_at !== null ? { notifiedAt: row.notified_at } : {}),
});

export class OrderCancellationStore {
  private readonly db: Database;

  constructor({ dbPath }: { dbPath: string }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.order_cancellations', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS sales_order_cancellation_requests (
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, order_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        refund_needed INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL, resolved_at INTEGER, resolved_by TEXT,
        -- The owner notice is tracked apart from the request, so one that did not go out is retried.
        notified_at INTEGER,
        UNIQUE (brand_id, order_id))`);
      db.run('CREATE INDEX IF NOT EXISTS idx_order_cancellations_state ON sales_order_cancellation_requests(brand_id, state, created_at DESC)');
    } }]);
  }

  /** Records the request once; asking again returns the request already on file. */
  request(input: { brandId: string; orderId: string; chatId: string; refundNeeded: boolean; now?: number }): { request: CancellationRequest; created: boolean } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.forOrder(input.brandId, input.orderId);
      if (existing) {
        // An order that was paid after the first ask now needs a refund.
        if (input.refundNeeded && !existing.refundNeeded && existing.state === 'pending') {
          this.db.query('UPDATE sales_order_cancellation_requests SET refund_needed=1 WHERE id=?').run(existing.id);
          return { request: { ...existing, refundNeeded: true }, created: false };
        }
        return { request: existing, created: false };
      }
      const id = `ocr_${randomUUID()}`;
      const now = input.now ?? Date.now();
      this.db.query(`INSERT INTO sales_order_cancellation_requests (id, brand_id, order_id, chat_id, refund_needed, state, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`).run(id, input.brandId, input.orderId, input.chatId, input.refundNeeded ? 1 : 0, now);
      const created = this.forOrder(input.brandId, input.orderId);
      if (!created) throw new Error('Cancellation request was not stored');
      return { request: created, created: true };
    });
  }

  forOrder(brandId: string, orderId: string): CancellationRequest | null {
    const row = this.db.query<Row, [string, string]>('SELECT * FROM sales_order_cancellation_requests WHERE brand_id=? AND order_id=? LIMIT 1').get(brandId, orderId);
    return row ? mapRow(row) : null;
  }

  list(brandId: string, state?: CancellationRequestState): CancellationRequest[] {
    const rows = state
      ? this.db.query<Row, [string, string]>('SELECT * FROM sales_order_cancellation_requests WHERE brand_id=? AND state=? ORDER BY created_at DESC LIMIT 200').all(brandId, state)
      : this.db.query<Row, [string]>('SELECT * FROM sales_order_cancellation_requests WHERE brand_id=? ORDER BY created_at DESC LIMIT 200').all(brandId);
    return rows.map(mapRow);
  }

  /**
   * The owner's decision on a pending request; a decided request keeps its first decision.
   * decidedNow tells this call's decision apart from a repeat of an earlier one.
   */
  resolve(input: { brandId: string; id: string; decision: 'approved' | 'rejected'; actor: string; now?: number }): (CancellationRequest & { decidedNow: boolean }) | null {
    return sqliteTransaction(this.db, 'immediate', () => {
      const { changes } = this.db.query(`UPDATE sales_order_cancellation_requests SET state=?, resolved_at=?, resolved_by=?
        WHERE brand_id=? AND id=? AND state='pending'`).run(input.decision, input.now ?? Date.now(), input.actor.slice(0, 128), input.brandId, input.id);
      const row = this.db.query<Row, [string, string]>('SELECT * FROM sales_order_cancellation_requests WHERE brand_id=? AND id=? LIMIT 1').get(input.brandId, input.id);
      return row ? { ...mapRow(row), decidedNow: changes === 1 } : null;
    });
  }

  /** Pending requests, of any brand, whose owner notice never went out; oldest first. */
  unnotifiedPending(limit = 50): CancellationRequest[] {
    return this.db.query<Row, [number]>(`SELECT * FROM sales_order_cancellation_requests
      WHERE state='pending' AND notified_at IS NULL ORDER BY created_at ASC LIMIT ?`).all(limit).map(mapRow);
  }

  /** Marks the owner notice as sent; a request whose notice failed stays unmarked and is retried. */
  markNotified(id: string, now = Date.now()): void {
    this.db.query('UPDATE sales_order_cancellation_requests SET notified_at=? WHERE id=? AND notified_at IS NULL').run(now, id);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * #944: a request's place in its order's timeline: when the customer asked and, once decided, what
 * the owner chose. Merged into the store's own entries in time order.
 */
export function withCancellationEntries(timeline: OrderTimeline, request: CancellationRequest | null): OrderTimeline {
  if (!request) return timeline;
  const entries: OrderTimelineEntry[] = [...timeline.entries, { kind: 'cancellation_requested', at: request.createdAt }];
  if (request.state !== 'pending' && request.resolvedAt !== undefined) {
    entries.push({ kind: request.state === 'approved' ? 'cancellation_approved' : 'cancellation_rejected', at: request.resolvedAt });
  }
  return { ...timeline, entries: entries.toSorted((a, b) => a.at - b.at) };
}
