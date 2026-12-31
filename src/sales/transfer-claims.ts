/**
 * #1131 slice 1: prepaid transfer claims for orders taken in the chat.
 *
 * A customer who paid by bank or wallet transfer sends the transfer's
 * reference. That only ever puts the order in "payment submitted": nothing
 * the customer sends marks an order paid. The owner verifies a claim by
 * typing the amount they received and the reference they see on their own
 * statement; only when both match does the order move to paid, through the
 * orders store's forward-only status. One reference can pay one order:
 * a second order claiming a reference already claimed or used is held for
 * the owner as a conflict. The reference is kept for the owner beside the
 * claim and as a keyed hash for the duplicate check; it never enters a log
 * or a notice. A reference that paid an order is also kept as a keyed hash
 * with no contact fields, so erasing the customer never frees it to pay a
 * second order. Off unless the owner turns it on.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Database } from 'bun:sqlite';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import type { SalesOrdersStore } from './orders-store';

export const TRANSFER_CLAIMS_FLAG = 'WA_CHAT_ORDER_TRANSFER_CLAIMS';
export const transferClaimsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env[TRANSFER_CLAIMS_FLAG] === '1';

export type TransferClaimStatus = 'submitted' | 'conflict' | 'verified' | 'rejected';

export interface TransferClaim {
  orderId: string;
  brandId: string;
  chatId: string;
  /** What the customer sent, for the owner to compare with their statement. */
  reference: string;
  status: TransferClaimStatus;
  submittedAt: number;
  decidedAt: number | null;
}

export class TransferClaimError extends Error {
  constructor(
    readonly code: 'invalid_reference' | 'no_claim' | 'not_pending' | 'not_payable' | 'amount_mismatch' | 'reference_mismatch' | 'already_used' | 'no_order',
    message: string,
  ) {
    super(message);
  }
}

/**
 * A transfer reference as banks and wallets print it, read the same however it was spaced or
 * dashed: 4 to 40 letters and digits, at least one of them a digit.
 */
export function normalizeReference(input: string): string | undefined {
  const compact = input.normalize('NFKC').replace(/[\s_-]+/g, '').toUpperCase();
  return /^[A-Z0-9]{4,40}$/.test(compact) && /[0-9]/.test(compact) ? compact : undefined;
}

interface Row {
  order_id: string; brand_id: string; chat_id: string; reference: string; reference_hash: string;
  status: TransferClaimStatus; submitted_at: number; decided_at: number | null;
}

const toClaim = (row: Row): TransferClaim => ({
  orderId: row.order_id, brandId: row.brand_id, chatId: row.chat_id, reference: row.reference,
  status: row.status, submittedAt: row.submitted_at, decidedAt: row.decided_at,
});

export class TransferClaimStore {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly secret: string;

  constructor({ dbPath, now = Date.now }: { dbPath: string; now?: () => number }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    this.now = now;
    migrateOwnedDatabase(this.db, 'sales.transfer_claims', [{ version: 1, name: 'baseline', up: (db) => {
      db.run('CREATE TABLE IF NOT EXISTS sales_transfer_claim_key (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), secret TEXT NOT NULL)');
      db.query('INSERT OR IGNORE INTO sales_transfer_claim_key (singleton, secret) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
      db.run(`CREATE TABLE IF NOT EXISTS sales_transfer_claims (
        order_id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL, reference TEXT NOT NULL,
        reference_hash TEXT NOT NULL, status TEXT NOT NULL, submitted_at INTEGER NOT NULL, decided_at INTEGER)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_sales_transfer_claims_hash ON sales_transfer_claims(brand_id, reference_hash)');
      // A reference that paid an order, as a keyed hash with no contact fields: it outlives erasure.
      db.run('CREATE TABLE IF NOT EXISTS sales_transfer_references_used (brand_id TEXT NOT NULL, reference_hash TEXT NOT NULL, PRIMARY KEY (brand_id, reference_hash))');
    } }]);
    const key = this.db.query<{ secret: string }, []>('SELECT secret FROM sales_transfer_claim_key WHERE singleton = 1').get();
    if (!key) throw new Error('Transfer claim key missing');
    this.secret = key.secret;
  }

  private referenceHash(brandId: string, reference: string): string {
    return createHmac('sha256', this.secret).update(JSON.stringify([brandId, reference])).digest('hex');
  }

  private referenceUsed(brandId: string, hash: string): boolean {
    return this.db.query('SELECT 1 FROM sales_transfer_references_used WHERE brand_id = ? AND reference_hash = ?').get(brandId, hash) !== null;
  }

  get(brandId: string, orderId: string): TransferClaim | null {
    const row = this.db.query<Row, [string, string]>('SELECT * FROM sales_transfer_claims WHERE brand_id = ? AND order_id = ?').get(brandId, orderId);
    return row ? toClaim(row) : null;
  }

  /** Claims waiting on the owner, oldest first: submitted ones and conflicts. */
  pending(brandId: string): TransferClaim[] {
    return this.db.query<Row, [string]>(
      "SELECT * FROM sales_transfer_claims WHERE brand_id = ? AND status IN ('submitted', 'conflict') ORDER BY submitted_at, order_id",
    ).all(brandId).map(toClaim);
  }

  /**
   * Records what the customer sent for one order. A new reference for an order replaces an earlier
   * undecided one; a decided claim stays as it is. A reference another order already claimed or used
   * is held as a conflict for the owner.
   */
  submit(input: { brandId: string; chatId: string; orderId: string; reference: string }): TransferClaim {
    const reference = normalizeReference(input.reference);
    if (!reference) throw new TransferClaimError('invalid_reference', 'A transfer reference is 4 to 40 letters and digits, with at least one digit');
    const existing = this.get(input.brandId, input.orderId);
    if (existing && (existing.status === 'verified' || existing.status === 'rejected')) return existing;
    const hash = this.referenceHash(input.brandId, reference);
    const elsewhere = this.db.query<{ n: number }, [string, string, string]>(
      "SELECT COUNT(*) AS n FROM sales_transfer_claims WHERE brand_id = ? AND reference_hash = ? AND order_id <> ? AND status <> 'rejected'",
    ).get(input.brandId, hash, input.orderId)?.n ?? 0;
    const status: TransferClaimStatus = elsewhere > 0 || this.referenceUsed(input.brandId, hash) ? 'conflict' : 'submitted';
    this.db.query(`INSERT INTO sales_transfer_claims (order_id, brand_id, chat_id, reference, reference_hash, status, submitted_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(order_id) DO UPDATE SET reference = excluded.reference, reference_hash = excluded.reference_hash,
        status = excluded.status, submitted_at = excluded.submitted_at`)
      .run(input.orderId, input.brandId, input.chatId, reference, hash, status, this.now());
    const claim = this.get(input.brandId, input.orderId);
    if (!claim) throw new Error('Transfer claim was not stored');
    return claim;
  }

  /**
   * The owner's check: the amount they received, in minor units, and the reference on their own
   * statement. Both must match the order and the claim, the order must still be waiting for its
   * payment, and the reference must not have paid another order; only then is the order marked
   * paid. Anything else leaves it as it was. The claim and the used reference are written first,
   * in one transaction; if marking the order then fails, checking again finishes it.
   */
  verify(
    orders: Pick<SalesOrdersStore, 'getOrder' | 'upsertOrder'>,
    input: { brandId: string; orderId: string; amountCents: number; reference: string },
  ): TransferClaim {
    const claim = this.get(input.brandId, input.orderId);
    if (!claim) throw new TransferClaimError('no_claim', 'This order has no transfer claim');
    const order = orders.getOrder(input.brandId, input.orderId);
    if (!order || order.chatId !== claim.chatId) throw new TransferClaimError('no_order', 'The order for this claim is gone');
    const finishing = claim.status === 'verified' && order.status === 'pending';
    if (claim.status !== 'submitted' && claim.status !== 'conflict' && !finishing) {
      throw new TransferClaimError('not_pending', `This claim is already ${claim.status}`);
    }
    if (order.status !== 'pending') throw new TransferClaimError('not_payable', `This order is ${order.status} and takes no payment`);
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents !== order.totalCents) {
      throw new TransferClaimError('amount_mismatch', 'The amount received does not match the order total');
    }
    const typed = normalizeReference(input.reference);
    if (!typed || typed !== claim.reference) throw new TransferClaimError('reference_mismatch', 'The reference does not match the one the customer sent');
    if (!finishing) {
      const hash = this.referenceHash(input.brandId, typed);
      const now = this.now();
      this.db.transaction(() => {
        if (this.referenceUsed(input.brandId, hash)) throw new TransferClaimError('already_used', 'This reference already paid another order');
        this.db.query('INSERT INTO sales_transfer_references_used (brand_id, reference_hash) VALUES (?, ?)').run(input.brandId, hash);
        this.db.query("UPDATE sales_transfer_claims SET status = 'verified', decided_at = ? WHERE brand_id = ? AND order_id = ?").run(now, input.brandId, input.orderId);
      })();
    }
    const { order: updated } = orders.upsertOrder(input.brandId, {
      provider: order.provider, externalId: order.externalId, orderNumber: order.orderNumber, chatId: order.chatId, status: 'paid',
      totalCents: order.totalCents, currency: order.currency, customerName: order.customerName, items: order.items,
    });
    if (updated.status !== 'paid') throw new Error(`The order stayed ${updated.status}; check the claim again to finish it`);
    return this.get(input.brandId, input.orderId) ?? claim;
  }

  /** The owner turns a claim down; the order stays as it was. */
  reject(brandId: string, orderId: string): TransferClaim {
    const claim = this.get(brandId, orderId);
    if (!claim) throw new TransferClaimError('no_claim', 'This order has no transfer claim');
    if (claim.status !== 'submitted' && claim.status !== 'conflict') throw new TransferClaimError('not_pending', `This claim is already ${claim.status}`);
    this.db.query("UPDATE sales_transfer_claims SET status = 'rejected', decided_at = ? WHERE brand_id = ? AND order_id = ?").run(this.now(), brandId, orderId);
    return this.get(brandId, orderId) ?? claim;
  }

  close(): void {
    this.db.close();
  }
}
