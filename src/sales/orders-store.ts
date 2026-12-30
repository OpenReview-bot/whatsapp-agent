/**
 * #464: store orders — the bridge from an external store into the
 * conversation. Orders land here from signed store webhooks, retain the submitted phone as a candidate only. The owner verifies and
 * links a direct recipient before the order can enter a conversation.
 */
import type { Database } from 'bun:sqlite';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizePhoneToChatId } from '../crm/csv';
import { isRecord } from '../mcp/records';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { sqliteTransaction } from '../domain/sqlite-values';
import { rotateStoreCredentialKey, type StoreKeyRotationResult } from './store-key-rotation';
import { dataFilePath } from '../persistence/sqlite/data-files';
import {
  CAPTURED_PAYMENT_EVENT, PAYMENT_PREVIEW_LIMIT, PAYMENT_PREVIEW_WINDOW_MS,
  summarizePaymentRows, type PaymentEvidencePreview,
} from './payment-evidence';
import {
  isSalesOrderStatus,
  type OrderTimeline,
  type OrderTimelineEntry,
  type SalesOrder,
  type SalesOrderItem,
  type SalesOrderStatus,
  type StoreConnection,
  type StoreEventCounts,
  type StoreEventSummary,
} from './types';

/** Ignore reason recorded for id-only store deliveries; counted as credentials-needed. */
export const ID_ONLY_IGNORE_REASON = 'id-only delivery: fetching the order requires store API credentials';

/** #945: orders taken in the chat itself; no store connection may use this provider name. */
export const CHAT_ORDER_PROVIDER = 'whatsapp';

export interface StoreOrderInput {
  provider: string;
  /** #945: set only for a chat-taken order, which belongs to the chat it was taken in. */
  chatId?: string;
  externalId: string;
  /** #943: the customer-visible order number, kept beside the provider's resource id. */
  orderNumber?: string;
  status: SalesOrderStatus;
  totalCents: number;
  currency: string;
  customerName?: string;
  phone?: string;
  items: SalesOrderItem[];
}

export interface StoreWebhookEventRecord {
  id: string;
  brandId: string;
  provider: string;
  eventId: string;
  eventType: string;
  payloadJson: string;
  status: 'pending' | 'processed' | 'ignored' | 'failed';
  error?: string;
  receivedAt: number;
  processedAt?: number;
  /** #1050: drain attempts that ended in a passing store API failure. */
  attempts: number;
}

interface RawOrderRow {
  id: string;
  brand_id: string;
  provider: string;
  external_id: string;
  order_number: string | null;
  chat_id: string | null;
  phone: string | null;
  customer_name: string | null;
  status: string;
  total_cents: number;
  currency: string;
  items_json: string;
  parked: number;
  parked_reason: string | null;
  paid_at: number | null;
  created_at: number;
  updated_at: number;
}

function safeParseItems(raw: string): SalesOrderItem[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecord).map((entry) => ({
      sku: typeof entry.sku === 'string' ? entry.sku : undefined,
      name: typeof entry.name === 'string' ? entry.name : 'item',
      qty: typeof entry.qty === 'number' && Number.isSafeInteger(entry.qty) && entry.qty > 0 ? entry.qty : 1,
      priceCents: typeof entry.priceCents === 'number' && Number.isSafeInteger(entry.priceCents) && entry.priceCents >= 0 ? entry.priceCents : 0,
    })).slice(0, 100);
  } catch {
    return [];
  }
}

function mapOrder(row: RawOrderRow): SalesOrder {
  return {
    id: row.id,
    brandId: row.brand_id,
    provider: row.provider,
    externalId: row.external_id,
    ...(row.order_number ? { orderNumber: row.order_number } : {}),
    chatId: row.chat_id ?? undefined,
    phone: row.phone ?? undefined,
    customerName: row.customer_name ?? undefined,
    status: isSalesOrderStatus(row.status) ? row.status : 'pending',
    totalCents: row.total_cents,
    currency: row.currency,
    items: safeParseItems(row.items_json),
    parked: row.parked === 1,
    parkedReason: row.parked_reason ?? undefined,
    paidAt: row.paid_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface RawEventRow {
  id: string;
  brand_id: string;
  provider: string;
  event_id: string;
  event_type: string;
  payload_json: string;
  status: string;
  error: string | null;
  received_at: number;
  processed_at: number | null;
  attempts?: number | null;
}

function mapEvent(row: RawEventRow): StoreWebhookEventRecord {
  return {
    id: row.id,
    brandId: row.brand_id,
    provider: row.provider,
    eventId: row.event_id,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    status: row.status === 'processed' || row.status === 'ignored' || row.status === 'failed' ? row.status : 'pending',
    error: row.error ?? undefined,
    receivedAt: row.received_at,
    processedAt: row.processed_at ?? undefined,
    attempts: row.attempts ?? 0,
  };
}

const PROVIDER_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Forward-only status order; cancelled/refunded are terminal overrides. */
const STATUS_RANK: Record<SalesOrderStatus, number> = {
  pending: 0, paid: 1, fulfilled: 2, shipped: 3, delivered: 4, cancelled: 5, refunded: 5,
};

export class ErasedStoreOrderError extends Error {}

export class SalesOrdersStore {
  private readonly db: Database;
  private readonly orderKeySecret: string;

  constructor({ dbPath = dataFilePath('salesPipeline') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.orders', [
      { version: 1, name: 'store-orders', up: (db) => {
        db.run('CREATE TABLE IF NOT EXISTS store_order_privacy_key (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), secret TEXT NOT NULL)');
        db.query('INSERT OR IGNORE INTO store_order_privacy_key (singleton, secret) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
        db.run('CREATE TABLE IF NOT EXISTS store_erased_order_keys (order_key TEXT PRIMARY KEY)');
        db.run(`
          CREATE TABLE IF NOT EXISTS store_connections (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            secret TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            UNIQUE (brand_id, provider)
          )
        `);
        db.run(`
          CREATE TABLE IF NOT EXISTS store_webhook_events (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            event_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            order_key TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            chat_id TEXT,
            phone TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            error TEXT,
            received_at INTEGER NOT NULL,
            processed_at INTEGER,
            UNIQUE (brand_id, provider, event_id)
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_store_webhook_events_pending ON store_webhook_events(status, received_at)');
        db.run(`
          CREATE TABLE IF NOT EXISTS sales_orders (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            external_id TEXT NOT NULL,
            order_key TEXT NOT NULL,
            chat_id TEXT,
            phone TEXT,
            customer_name TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            total_cents INTEGER NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'EGP',
            items_json TEXT NOT NULL DEFAULT '[]',
            parked INTEGER NOT NULL DEFAULT 0,
            parked_reason TEXT,
            paid_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (brand_id, provider, external_id)
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_sales_orders_chat ON sales_orders(brand_id, chat_id, updated_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_sales_orders_parked ON sales_orders(brand_id, parked, updated_at DESC)');
        db.run(`CREATE TRIGGER IF NOT EXISTS store_order_erased AFTER DELETE ON sales_orders
          BEGIN INSERT OR IGNORE INTO store_erased_order_keys (order_key) VALUES (OLD.order_key); END`);
        db.run(`CREATE TRIGGER IF NOT EXISTS store_order_event_erased AFTER DELETE ON store_webhook_events
          BEGIN INSERT OR IGNORE INTO store_erased_order_keys (order_key) VALUES (OLD.order_key); END`);
      } },
      { version: 2, name: 'payment-preview-event-lookup', up: (db) => {
        db.run(`CREATE INDEX IF NOT EXISTS idx_payment_preview_events
          ON store_webhook_events(brand_id, provider, event_type, status, received_at DESC, id DESC)`);
        db.run('CREATE INDEX IF NOT EXISTS idx_sales_orders_brand_order_key ON sales_orders(brand_id, provider, order_key)');
      } },
      // #464: write-only store API credentials beside the webhook secret; the
      // token is sealed (AES-256-GCM) before it is written.
      { version: 3, name: 'store-api-credentials', up: (db) => {
        db.run('ALTER TABLE store_connections ADD COLUMN api_store_id TEXT');
        db.run('ALTER TABLE store_connections ADD COLUMN api_token_sealed TEXT');
      } },
      // #943: the number the customer sees, so "order 1001" finds a Shopify order whose id is long.
      { version: 4, name: 'customer-order-number', up: (db) => {
        db.run('ALTER TABLE sales_orders ADD COLUMN order_number TEXT');
        db.run('CREATE INDEX IF NOT EXISTS idx_sales_orders_chat_number ON sales_orders(brand_id, chat_id, order_number)');
      } },
      // #1050: a passing store API failure waits and is tried again instead of failing for good.
      { version: 5, name: 'store-event-backoff', up: (db) => {
        db.run('ALTER TABLE store_webhook_events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
        db.run('ALTER TABLE store_webhook_events ADD COLUMN next_attempt_at INTEGER');
      } },
    ]);
    const key = this.db.query<{ secret: string }, []>('SELECT secret FROM store_order_privacy_key WHERE singleton = 1').get();
    if (!key) throw new Error('Store order privacy key missing');
    this.orderKeySecret = key.secret;
  }

  private orderKey(brandId: string, provider: string, externalId: string): string {
    return createHmac('sha256', this.orderKeySecret).update(JSON.stringify([brandId.trim(), provider, externalId.trim()])).digest('hex');
  }

  private orderWasErased(orderKey: string): boolean {
    return this.db.query<{ found: number }, [string]>('SELECT 1 AS found FROM store_erased_order_keys WHERE order_key = ?').get(orderKey) !== null;
  }

  // --- Store connections ---------------------------------------------------

  createStoreConnection(brandId: string, provider: string, secret: string): StoreConnection {
    const slug = provider.trim().toLowerCase();
    if (!brandId.trim() || !PROVIDER_SLUG.test(slug) || slug === CHAT_ORDER_PROVIDER) throw new Error('Invalid store provider');
    if (typeof secret !== 'string' || secret.length < 16 || secret.length > 512) {
      throw new Error('Store webhook secret must be 16-512 characters');
    }
    const id = `store_${randomUUID()}`;
    this.db.query(
      `INSERT INTO store_connections (id, brand_id, provider, secret, enabled, created_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(brand_id, provider) DO UPDATE SET secret=excluded.secret, enabled=1`
    ).run(id, brandId.trim(), slug, secret, Date.now());
    const created = this.listStoreConnections(brandId.trim()).find((c) => c.provider === slug);
    if (!created) throw new Error('Store connection was not persisted');
    return created;
  }

  listStoreConnections(brandId: string): StoreConnection[] {
    const rows = this.db.query<{ id: string; brand_id: string; provider: string; enabled: number; created_at: number; configured: number }, [string]>(
      `SELECT id, brand_id, provider, enabled, created_at,
         (api_store_id IS NOT NULL AND api_token_sealed IS NOT NULL) AS configured
       FROM store_connections WHERE brand_id=? ORDER BY provider ASC LIMIT 50`
    ).all(brandId);
    return rows.map((row) => ({
      id: row.id, brandId: row.brand_id, provider: row.provider,
      enabled: row.enabled === 1, createdAt: row.created_at,
      apiCredentialsConfigured: row.configured === 1,
    }));
  }

  /** #464: stores the API store id and an already-sealed token on an existing connection. */
  setStoreApiCredentials(brandId: string, provider: string, storeId: string, sealedToken: string): boolean {
    const res = this.db.query('UPDATE store_connections SET api_store_id=?, api_token_sealed=? WHERE brand_id=? AND provider=?')
      .run(storeId, sealedToken, brandId.trim(), provider.trim().toLowerCase());
    return res.changes === 1;
  }

  /** #914: re-seal every stored store token from one key to another; see store-key-rotation.ts. */
  rotateStoreApiCredentialKeys(input: { previousKey: Buffer; nextKey: Buffer; dryRun: boolean }): StoreKeyRotationResult {
    return rotateStoreCredentialKey({ db: this.db, ...input });
  }

  clearStoreApiCredentials(brandId: string, provider: string): boolean {
    const res = this.db.query('UPDATE store_connections SET api_store_id=NULL, api_token_sealed=NULL WHERE brand_id=? AND provider=?')
      .run(brandId.trim(), provider.trim().toLowerCase());
    return res.changes === 1;
  }

  /** Internal: the store id and sealed token. Never serialized to API responses. */
  getStoreApiCredentials(brandId: string, provider: string): { storeId: string; sealedToken: string } | null {
    const row = this.db.query<{ api_store_id: string | null; api_token_sealed: string | null }, [string, string]>(
      'SELECT api_store_id, api_token_sealed FROM store_connections WHERE brand_id=? AND provider=? AND enabled=1 LIMIT 1'
    ).get(brandId, provider.trim().toLowerCase());
    return row?.api_store_id && row.api_token_sealed ? { storeId: row.api_store_id, sealedToken: row.api_token_sealed } : null;
  }

  deleteStoreConnection(brandId: string, provider: string): boolean {
    const res = this.db.query('DELETE FROM store_connections WHERE brand_id=? AND provider=?')
      .run(brandId, provider.trim().toLowerCase());
    return res.changes === 1;
  }

  /** Internal: the HMAC secret for verification. Never serialized to API responses. */
  getStoreConnectionSecret(brandId: string, provider: string): string | null {
    const row = this.db.query<{ secret: string }, [string, string]>(
      'SELECT secret FROM store_connections WHERE brand_id=? AND provider=? AND enabled=1 LIMIT 1'
    ).get(brandId, provider.trim().toLowerCase());
    return row?.secret ?? null;
  }

  // --- Webhook event log (idempotent) --------------------------------------

  /**
   * Logs one verified webhook delivery. The (brand, provider, eventId)
   * uniqueness makes replays idempotent: a duplicate returns the original
   * record and is never processed twice.
   */
  recordWebhookEvent(input: {
    brandId: string;
    provider: string;
    eventId: string;
    eventType: string;
    externalId: string;
    payloadJson: string;
    chatId?: string;
    phone?: string;
  }): { duplicate: boolean; id?: string } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const orderKey = this.orderKey(input.brandId, input.provider, input.externalId);
      if (this.orderWasErased(orderKey)) return { duplicate: true };
      const id = `evt_${randomUUID()}`;
      const result = this.db.query(
        `INSERT INTO store_webhook_events (id, brand_id, provider, event_id, event_type, order_key, payload_json, chat_id, phone, status, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
         ON CONFLICT(brand_id, provider, event_id) DO NOTHING`
      ).run(id, input.brandId, input.provider, input.eventId, input.eventType, orderKey, input.payloadJson, input.chatId ?? null, input.phone ?? null, Date.now());
      return result.changes === 0 ? { duplicate: true } : { duplicate: false, id };
    });
  }

  listPendingEvents(limit = 50, now = Date.now()): StoreWebhookEventRecord[] {
    const bounded = Math.max(1, Math.min(limit, 200));
    const rows = this.db.query<RawEventRow, [number, number]>(
      "SELECT * FROM store_webhook_events WHERE status='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY received_at ASC LIMIT ?"
    ).all(now, bounded);
    return rows.map(mapEvent);
  }

  /** #1050: keep the event pending and try it again at `nextAttemptAt`. */
  deferEvent(id: string, error: string, nextAttemptAt: number): void {
    this.db.query("UPDATE store_webhook_events SET attempts=attempts+1, error=?, next_attempt_at=? WHERE id=? AND status='pending'")
      .run(error.slice(0, 300), nextAttemptAt, id);
  }

  markEventProcessed(id: string, status: 'processed' | 'ignored' | 'failed', error?: string): void {
    this.db.query('UPDATE store_webhook_events SET status=?, error=?, processed_at=? WHERE id=?')
      .run(status, error?.slice(0, 300) ?? null, Date.now(), id);
  }

  private mapEventSummary(row: RawEventRow): StoreEventSummary {
    const event = mapEvent(row);
    return {
      id: event.id,
      provider: event.provider,
      eventId: event.eventId,
      eventType: event.eventType,
      status: event.status,
      error: event.error,
      receivedAt: event.receivedAt,
      processedAt: event.processedAt,
    };
  }

  /** Owner-facing delivery log: metadata only, newest first; payloads never leave the store. */
  listStoreEvents(brandId: string, options: { provider?: string; limit?: number } = {}): StoreEventSummary[] {
    const bounded = Math.max(1, Math.min(options.limit ?? 50, 200));
    const rows = options.provider
      ? this.db.query<RawEventRow, [string, string, number]>(
          'SELECT * FROM store_webhook_events WHERE brand_id=? AND provider=? ORDER BY received_at DESC, id DESC LIMIT ?'
        ).all(brandId, options.provider, bounded)
      : this.db.query<RawEventRow, [string, number]>(
          'SELECT * FROM store_webhook_events WHERE brand_id=? ORDER BY received_at DESC, id DESC LIMIT ?'
        ).all(brandId, bounded);
    return rows.map((row) => this.mapEventSummary(row));
  }

  getStoreEvent(brandId: string, id: string): StoreEventSummary | null {
    const row = this.db.query<RawEventRow, [string, string]>(
      'SELECT * FROM store_webhook_events WHERE brand_id=? AND id=? LIMIT 1'
    ).get(brandId, id);
    return row ? this.mapEventSummary(row) : null;
  }

  storeEventSummary(brandId: string): StoreEventCounts {
    const rows = this.db.query<{ status: string; n: number }, [string]>(
      'SELECT status, COUNT(*) AS n FROM store_webhook_events WHERE brand_id=? GROUP BY status'
    ).all(brandId);
    const byStatus: StoreEventCounts['byStatus'] = { pending: 0, processed: 0, ignored: 0, failed: 0 };
    for (const row of rows) {
      if (row.status === 'pending' || row.status === 'processed' || row.status === 'ignored' || row.status === 'failed') {
        byStatus[row.status] = row.n;
      }
    }
    const idOnly = this.db.query<{ n: number }, [string, string]>(
      "SELECT COUNT(*) AS n FROM store_webhook_events WHERE brand_id=? AND status='ignored' AND error=?"
    ).get(brandId, ID_ONLY_IGNORE_REASON);
    const last = this.db.query<{ at: number | null }, [string]>(
      'SELECT MAX(received_at) AS at FROM store_webhook_events WHERE brand_id=?'
    ).get(brandId);
    return { byStatus, idOnlyIgnored: idOnly?.n ?? 0, lastEventAt: last?.at ?? undefined };
  }

  /** Re-queues one failed delivery for the drain; only a failed event can be retried. */
  retryStoreEvent(brandId: string, id: string): boolean {
    const res = this.db.query(
      "UPDATE store_webhook_events SET status='pending', error=NULL, processed_at=NULL, attempts=0, next_attempt_at=NULL WHERE brand_id=? AND id=? AND status='failed'"
    ).run(brandId, id);
    return res.changes === 1;
  }

  /**
   * Chronological order history: the store deliveries that built the order
   * (matched by the privacy order key) plus the order's own milestones.
   */
  orderTimeline(brandId: string, orderId: string): OrderTimeline | null {
    const order = this.getOrder(brandId, orderId);
    if (!order) return null;
    const keyRow = this.db.query<{ order_key: string }, [string, string]>(
      'SELECT order_key FROM sales_orders WHERE brand_id=? AND id=? LIMIT 1'
    ).get(brandId, orderId);
    const entries: OrderTimelineEntry[] = [{ kind: 'order_created', at: order.createdAt, status: order.status }];
    if (keyRow) {
      const rows = this.db.query<RawEventRow, [string, string, string]>(
        'SELECT * FROM store_webhook_events WHERE brand_id=? AND provider=? AND order_key=? ORDER BY received_at ASC, id ASC LIMIT 100'
      ).all(brandId, order.provider, keyRow.order_key);
      for (const row of rows) {
        const event = mapEvent(row);
        entries.push({
          kind: 'store_event',
          at: event.processedAt ?? event.receivedAt,
          eventType: event.eventType,
          status: event.status,
          error: event.error,
        });
      }
    }
    if (order.paidAt !== undefined) entries.push({ kind: 'payment_confirmed', at: order.paidAt, status: order.status });
    if (order.updatedAt > order.createdAt && order.updatedAt !== order.paidAt) {
      entries.push({ kind: 'order_updated', at: order.updatedAt, status: order.status });
    }
    entries.sort((a, b) => a.at - b.at);
    return { order, entries };
  }

  // --- Orders ---------------------------------------------------------------

  /**
   * Inserts or advances an order. Provider events never assign a recipient
   * or rewrite the original order terms. The first terminal status wins.
   */
  upsertOrder(brandId: string, input: StoreOrderInput): { order: SalesOrder; created: boolean; previousStatus?: SalesOrderStatus } {
    if (!brandId.trim() || !input.externalId.trim()) throw new Error('Brand ID and order external id are required');
    if (!Number.isSafeInteger(input.totalCents) || input.totalCents < 0) throw new Error('Order total must be a non-negative integer in minor units');
    return sqliteTransaction(this.db, 'immediate', () => {
      const now = Date.now();
      const orderKey = this.orderKey(brandId, input.provider, input.externalId);
      if (this.orderWasErased(orderKey)) throw new ErasedStoreOrderError();
      const existing = this.getOrderByExternalId(brandId, input.provider, input.externalId);
      const matched = input.phone ? normalizePhoneToChatId(input.phone) : null;
      // Store events never name a recipient; only an order taken in the chat carries its own chat.
      const chatId = existing?.chatId ?? (input.provider === CHAT_ORDER_PROVIDER ? input.chatId : undefined);
      const parked = !chatId;

      if (!existing) {
        const id = `ord_${randomUUID()}`;
        this.db.query(
          `INSERT INTO sales_orders (
            id, brand_id, provider, external_id, order_number, order_key, chat_id, phone, customer_name, status,
            total_cents, currency, items_json, parked, parked_reason, paid_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id, brandId.trim(), input.provider, input.externalId.trim(), input.orderNumber?.trim().slice(0, 64) || null, orderKey,
          chatId ?? null, matched?.phone ?? input.phone ?? null, input.customerName?.trim().slice(0, 160) ?? null,
          input.status, input.totalCents, (input.currency || 'EGP').trim().toUpperCase().slice(0, 8),
          JSON.stringify(input.items.slice(0, 100)), parked ? 1 : 0, parked ? (matched ? 'needs_owner_confirmation' : 'unknown_phone') : null,
          STATUS_RANK[input.status] >= STATUS_RANK.paid && STATUS_RANK[input.status] < STATUS_RANK.cancelled ? now : null, now, now
        );
        const order = this.getOrder(brandId, id);
        if (!order) throw new Error('Order was not persisted');
        return { order, created: true };
      }

      if (input.orderNumber?.trim() && !existing.orderNumber) {
        this.db.query('UPDATE sales_orders SET order_number=? WHERE id=?').run(input.orderNumber.trim().slice(0, 64), existing.id);
      }
      if (STATUS_RANK[input.status] <= STATUS_RANK[existing.status]) {
        return { order: this.getOrder(brandId, existing.id) ?? existing, created: false, previousStatus: existing.status };
      }
      const paidAt = existing.paidAt ?? (STATUS_RANK[input.status] >= STATUS_RANK.paid && STATUS_RANK[input.status] < STATUS_RANK.cancelled ? now : undefined);
      this.db.query('UPDATE sales_orders SET status=?, paid_at=?, updated_at=? WHERE id=?')
        .run(input.status, paidAt ?? null, now, existing.id);
      const order = this.getOrder(brandId, existing.id);
      if (!order) throw new Error('Order was not persisted');
      return { order, created: false, previousStatus: existing.status };
    });
  }

  getOrder(brandId: string, id: string): SalesOrder | null {
    const row = this.db.query<RawOrderRow, [string, string]>(
      'SELECT * FROM sales_orders WHERE brand_id=? AND id=? LIMIT 1'
    ).get(brandId, id);
    return row ? mapOrder(row) : null;
  }

  getOrderByExternalId(brandId: string, provider: string, externalId: string): SalesOrder | null {
    const row = this.db.query<RawOrderRow, [string, string, string]>(
      'SELECT * FROM sales_orders WHERE brand_id=? AND provider=? AND external_id=? LIMIT 1'
    ).get(brandId, provider, externalId);
    return row ? mapOrder(row) : null;
  }

  listOrders(brandId: string, options: { chatId?: string; parked?: boolean; limit?: number } = {}): SalesOrder[] {
    const bounded = Math.max(1, Math.min(options.limit ?? 50, 500));
    const conditions = ['brand_id=?'];
    const params: Array<string | number> = [brandId];
    if (options.chatId) { conditions.push('chat_id=?'); params.push(options.chatId); }
    if (options.parked !== undefined) { conditions.push('parked=?'); params.push(options.parked ? 1 : 0); }
    const rows = this.db.query<RawOrderRow, Array<string | number>>(
      `SELECT * FROM sales_orders WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`
    ).all(...params, bounded);
    return rows.map(mapOrder);
  }

  paymentEvidencePreview(brandId: string, now = Date.now()): PaymentEvidencePreview {
    if (!brandId.trim() || !Number.isSafeInteger(now) || now < 0) throw new TypeError('Invalid payment preview scope');
    interface EvidenceRow {
      orderKey: string; at: number | null; linked: number;
      amount: number; currency: string; orderAmount: number; orderCurrency: string;
    }
    const cutoff = now - PAYMENT_PREVIEW_WINDOW_MS;
    const rows = this.db.query<EvidenceRow, [string, string, number, number, number]>(
      `WITH recent AS (
         SELECT brand_id, order_key,
           CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END AS safe_payload
         FROM store_webhook_events
         WHERE brand_id=? AND provider='generic' AND event_type=? AND status='processed'
           AND received_at BETWEEN ? AND ?
         ORDER BY received_at DESC,id DESC LIMIT ?
       )
       SELECT r.order_key AS orderKey, json_extract(r.safe_payload,'$.capturedPaymentAtMs') AS at,
         (o.chat_id IS NOT NULL AND o.parked=0) AS linked,
         json_extract(r.safe_payload,'$.total_cents') AS amount, json_extract(r.safe_payload,'$.currency') AS currency,
         o.total_cents AS orderAmount, o.currency AS orderCurrency
       FROM recent r LEFT JOIN sales_orders o
         ON o.brand_id=r.brand_id AND o.provider='generic' AND o.order_key=r.order_key
         AND o.status IN ('paid','fulfilled','shipped','delivered')`,
    ).all(brandId, CAPTURED_PAYMENT_EVENT, cutoff, now, PAYMENT_PREVIEW_LIMIT + 1);
    const eligible = rows.slice(0, PAYMENT_PREVIEW_LIMIT).flatMap((row) =>
      typeof row.at === 'number' && Number.isSafeInteger(row.at) && row.at > cutoff && row.at <= now
      && typeof row.orderAmount === 'number'
        ? [{ ...row, at: row.at, linked: row.linked === 1 }] : []);
    return summarizePaymentRows(eligible, rows.length > PAYMENT_PREVIEW_LIMIT);
  }

  latestOrderForChat(brandId: string, chatId: string): SalesOrder | null {
    return this.listOrders(brandId, { chatId, limit: 1 })[0] ?? null;
  }

  /**
   * #943: one of this chat's own orders by the number the customer gives: the store's order
   * number or its id. Another chat's order and a number that does not exist both come back null,
   * so the answer never shows which is which.
   */
  orderForChatByExternalId(brandId: string, chatId: string, externalId: string): SalesOrder | null {
    if (!chatId.trim() || !externalId.trim()) return null;
    const row = this.db.query<RawOrderRow, [string, string, string, string]>(
      'SELECT * FROM sales_orders WHERE brand_id=? AND chat_id=? AND (order_number=? OR external_id=?) ORDER BY updated_at DESC LIMIT 1'
    ).get(brandId, chatId, externalId, externalId);
    return row ? mapOrder(row) : null;
  }

  parkedOrderCount(brandId: string): number {
    const row = this.db.query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM sales_orders WHERE brand_id=? AND parked=1'
    ).get(brandId);
    return row?.n ?? 0;
  }

  /** Triage: attach a parked order to a contact by chat id or phone. */
  assignOrderToChat(brandId: string, orderId: string, chatIdOrPhone: string): SalesOrder | null {
    const input = chatIdOrPhone.trim();
    const direct = /^(?:\+([1-9]\d{7,14})|([1-9]\d{7,14})@s\.whatsapp\.net)$/.exec(input);
    const digits = direct?.[1] ?? direct?.[2];
    if (!digits) throw new Error('Use a verified international phone number or a direct phone JID');
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getOrder(brandId, orderId);
      if (!existing) return null;
      const chatId = `${digits}@s.whatsapp.net`;
      if (!existing.parked && existing.chatId !== chatId) throw new Error('Order is already linked to a verified recipient');
      if (existing.parked) {
        this.db.query('UPDATE sales_orders SET chat_id=?, phone=?, parked=0, parked_reason=NULL, updated_at=? WHERE id=? AND brand_id=?')
          .run(chatId, `+${digits}`, Date.now(), orderId, brandId);
      }
      return this.getOrder(brandId, orderId);
    });
  }

  close(): void {
    this.db.close();
  }
}
