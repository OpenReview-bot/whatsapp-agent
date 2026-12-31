import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { isRecord } from '../mcp/records';
import type { CaptureState, CaptureStep } from './chat-order-capture';

/**
 * #945: the live capture for each chat, so a restart mid-order picks up where the customer was, and
 * the delivery address of each order taken in the chat. Both sit beside the orders in the pipeline
 * file under their own migration stream. Both are the contact's data: they never enter logs, and
 * erasure removes them with the contact.
 */
type StateRow = { state_json: string };
type AddressRow = { address: string };

const STEPS: readonly CaptureStep[] = ['item', 'quantity', 'confirm', 'name', 'address'];
const isStep = (value: unknown): value is CaptureStep => STEPS.some((step) => step === value);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A stored state read back; anything malformed reads as no capture, so the turn routes normally. */
function parseState(json: string): CaptureState | null {
  const raw: unknown = JSON.parse(json);
  if (!isRecord(raw) || !isStep(raw.step)) return null;
  const misses = num(raw.misses);
  const startedAt = num(raw.startedAt);
  const updatedAt = num(raw.updatedAt);
  if (misses === undefined || startedAt === undefined || updatedAt === undefined) return null;
  const candidates = Array.isArray(raw.candidates) ? raw.candidates.filter((sku): sku is string => typeof sku === 'string') : undefined;
  const optional = {
    sku: str(raw.sku), candidates, quantity: num(raw.quantity), quotedUnitCents: num(raw.quotedUnitCents),
    quotedCurrency: str(raw.quotedCurrency), customerName: str(raw.customerName),
  };
  const present = Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined));
  return { step: raw.step, misses, startedAt, updatedAt, ...present };
}

export class ChatOrderCaptureStore {
  private readonly db: Database;

  constructor({ dbPath }: { dbPath: string }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.chat_order_capture', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS sales_chat_order_captures (
        brand_id TEXT NOT NULL, chat_id TEXT NOT NULL, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (brand_id, chat_id))`);
      db.run(`CREATE TABLE IF NOT EXISTS sales_chat_order_addresses (
        order_id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL, address TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    } }]);
  }

  get(brandId: string, chatId: string): CaptureState | null {
    const row = this.db.query<StateRow, [string, string]>('SELECT state_json FROM sales_chat_order_captures WHERE brand_id=? AND chat_id=?').get(brandId, chatId);
    return row ? parseState(row.state_json) : null;
  }

  /** Keeps the state, or clears it when the capture ended (null). */
  put(brandId: string, chatId: string, state: CaptureState | null): void {
    if (state === null) {
      this.db.query('DELETE FROM sales_chat_order_captures WHERE brand_id=? AND chat_id=?').run(brandId, chatId);
      return;
    }
    this.db.query(`INSERT INTO sales_chat_order_captures (brand_id, chat_id, state_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(brand_id, chat_id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at`)
      .run(brandId, chatId, JSON.stringify(state), state.updatedAt);
  }

  saveAddress(brandId: string, chatId: string, orderId: string, address: string, now = Date.now()): void {
    this.db.query('INSERT OR REPLACE INTO sales_chat_order_addresses (order_id, brand_id, chat_id, address, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(orderId, brandId, chatId, address, now);
  }

  addressFor(brandId: string, orderId: string): string | null {
    return this.db.query<AddressRow, [string, string]>('SELECT address FROM sales_chat_order_addresses WHERE brand_id=? AND order_id=?').get(brandId, orderId)?.address ?? null;
  }

  close(): void {
    this.db.close();
  }
}

/**
 * The order number a customer sees for an order taken in the chat: short and readable. #1132: it
 * comes from the capture itself (brand, chat and when the capture started), so recording the same
 * capture again yields the same number, and the orders store keeps one order for it. A later
 * capture by the same customer starts at another time and gets its own number.
 */
export function chatOrderNumber(capture: { brandId: string; chatId: string; startedAt: number }): string {
  const tag = createHash('sha256').update(JSON.stringify([capture.brandId, capture.chatId, capture.startedAt])).digest('hex').slice(0, 4);
  return `WA-${capture.startedAt.toString(36).toUpperCase()}-${tag.toUpperCase()}`;
}

