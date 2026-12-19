import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../persistence/sqlite/migrations';
import { WEBHOOK_CLAIM_LEASE_MS, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_MAX_QUEUE_AGE_MS } from '../../crm/webhook-dispatcher';
import { DEFAULT_CHATWOOT_SETTINGS, type ChatwootSettings } from './chatwoot-types';

/**
 * #504: durable bridge state on the shared SQLite connection — settings,
 * chat↔conversation identity mapping, message↔message mapping (the loop
 * prevention ledger), the mirror outbox with the #453 claim-lease /
 * retry-ladder / dead-letter discipline, and the inbound webhook archive
 * (#468: archive → verify → accept, delivery-id dedupe).
 */

export interface ChatwootMapping {
  chatId: string;
  contactId?: number;
  conversationId?: number;
  lastStatus?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatwootMessageMapping {
  waMessageId: string;
  chatwootMessageId: number;
  chatId: string;
  origin: 'mirror' | 'chatwoot';
  createdAt: number;
}

export type ChatwootDeliveryState = 'pending' | 'failed' | 'delivered' | 'dead';

export interface ChatwootDelivery {
  id: string;
  idempotencyKey: string;
  event: string;
  chatId: string;
  payload: Record<string, unknown>;
  state: ChatwootDeliveryState;
  attemptCount: number;
  nextAttemptAt?: number;
  claimToken?: string;
  lastError?: string;
  enqueuedAt: number;
  deliveredAt?: number;
  updatedAt: number;
}

export interface ChatwootHealth {
  pending: number;
  failed: number;
  dead: number;
  delivered: number;
  mappings: number;
  lastSyncAt?: number;
  pausedReason?: string;
  lastError?: string;
}

export interface ChatwootBridgeState {
  pausedReason?: string;
  pausedAt?: number;
  lastError?: string;
  lastSyncAt?: number;
  botSenderId?: number;
}

export type ChatwootInboundState = 'received' | 'rejected' | 'processed' | 'ignored' | 'failed';

export interface ChatwootInboundRecord {
  id: string;
  deliveryKey: string;
  state: ChatwootInboundState;
  detail?: string;
  receivedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const INBOUND_RETENTION_MS = 30 * 24 * 3_600_000;

export class ChatwootStore {
  constructor(
    private readonly db: Database,
    private readonly brandId = 'default',
  ) {
    runMigrations(this.db, 'chatwoot', [
      {
        version: 1,
        name: 'chatwoot-bridge-baseline',
        up: (database) => {
          database.run(`
            CREATE TABLE IF NOT EXISTS chatwoot_settings (
              brand_id TEXT PRIMARY KEY,
              enabled INTEGER NOT NULL DEFAULT 0,
              base_url TEXT NOT NULL DEFAULT '',
              account_id INTEGER NOT NULL DEFAULT 0,
              inbox_id INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chatwoot_bridge_state (
              brand_id TEXT PRIMARY KEY,
              paused_reason TEXT,
              paused_at INTEGER,
              last_error TEXT,
              last_sync_at INTEGER,
              bot_sender_id INTEGER,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chatwoot_mappings (
              brand_id TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              contact_id INTEGER,
              conversation_id INTEGER,
              last_status TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY(brand_id, chat_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chatwoot_mappings_conversation
              ON chatwoot_mappings(brand_id, conversation_id);
            CREATE TABLE IF NOT EXISTS chatwoot_message_map (
              brand_id TEXT NOT NULL,
              wa_message_id TEXT NOT NULL,
              chatwoot_message_id INTEGER NOT NULL,
              chat_id TEXT NOT NULL,
              origin TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              PRIMARY KEY(brand_id, wa_message_id)
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_message_map_cw
              ON chatwoot_message_map(brand_id, chatwoot_message_id);
            CREATE TABLE IF NOT EXISTS chatwoot_outbox (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              idempotency_key TEXT NOT NULL,
              event TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              payload_json TEXT NOT NULL,
              state TEXT NOT NULL DEFAULT 'pending',
              attempt_count INTEGER NOT NULL DEFAULT 0,
              next_attempt_at INTEGER,
              claim_token TEXT,
              claim_until INTEGER,
              last_error TEXT,
              enqueued_at INTEGER NOT NULL,
              delivered_at INTEGER,
              updated_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_outbox_key
              ON chatwoot_outbox(brand_id, idempotency_key);
            CREATE INDEX IF NOT EXISTS idx_chatwoot_outbox_due
              ON chatwoot_outbox(brand_id, state, next_attempt_at);
            CREATE TABLE IF NOT EXISTS chatwoot_inbound (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              delivery_key TEXT NOT NULL,
              event TEXT,
              conversation_id INTEGER,
              chatwoot_message_id INTEGER,
              state TEXT NOT NULL DEFAULT 'received',
              detail TEXT,
              body_json TEXT,
              received_at INTEGER NOT NULL,
              processed_at INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_inbound_delivery
              ON chatwoot_inbound(brand_id, delivery_key);
          `);
        },
      },
    ]);
  }

  // --- Settings + bridge state ---

  getSettings(): ChatwootSettings {
    const row = this.db
      .query<{ enabled: number; base_url: string; account_id: number; inbox_id: number }, [string]>(
        'SELECT enabled, base_url, account_id, inbox_id FROM chatwoot_settings WHERE brand_id = ? LIMIT 1',
      )
      .get(this.brandId);
    if (!row) return { ...DEFAULT_CHATWOOT_SETTINGS };
    return { enabled: row.enabled === 1, baseUrl: row.base_url, accountId: row.account_id, inboxId: row.inbox_id };
  }

  saveSettings(settings: ChatwootSettings, now = Date.now()): ChatwootSettings {
    this.db
      .query(
        `INSERT INTO chatwoot_settings(brand_id, enabled, base_url, account_id, inbox_id, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(brand_id) DO UPDATE SET enabled = excluded.enabled, base_url = excluded.base_url,
           account_id = excluded.account_id, inbox_id = excluded.inbox_id, updated_at = excluded.updated_at`,
      )
      .run(this.brandId, settings.enabled ? 1 : 0, settings.baseUrl, settings.accountId, settings.inboxId, now);
    // A settings change is the operator fixing the bridge: clear an auth pause.
    this.setPaused(undefined, now);
    return this.getSettings();
  }

  getState(): ChatwootBridgeState {
    const row = this.db
      .query<{ paused_reason: string | null; paused_at: number | null; last_error: string | null; last_sync_at: number | null; bot_sender_id: number | null }, [string]>(
        'SELECT paused_reason, paused_at, last_error, last_sync_at, bot_sender_id FROM chatwoot_bridge_state WHERE brand_id = ? LIMIT 1',
      )
      .get(this.brandId);
    if (!row) return {};
    return {
      pausedReason: row.paused_reason ?? undefined,
      pausedAt: row.paused_at ?? undefined,
      lastError: row.last_error ?? undefined,
      lastSyncAt: row.last_sync_at ?? undefined,
      botSenderId: row.bot_sender_id ?? undefined,
    };
  }

  private upsertState(now: number): void {
    this.db
      .query(
        `INSERT INTO chatwoot_bridge_state(brand_id, updated_at) VALUES(?, ?)
         ON CONFLICT(brand_id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(this.brandId, now);
  }

  setPaused(reason: string | undefined, now = Date.now(), lastError?: string): void {
    this.upsertState(now);
    this.db
      .query('UPDATE chatwoot_bridge_state SET paused_reason = ?, paused_at = ?, last_error = ?, updated_at = ? WHERE brand_id = ?')
      .run(reason ?? null, reason ? now : null, lastError ?? null, now, this.brandId);
  }

  recordError(error: string, now = Date.now()): void {
    this.upsertState(now);
    this.db.query('UPDATE chatwoot_bridge_state SET last_error = ?, updated_at = ? WHERE brand_id = ?').run(error.slice(0, 500), now, this.brandId);
  }

  markSynced(now = Date.now()): void {
    this.upsertState(now);
    this.db.query('UPDATE chatwoot_bridge_state SET last_sync_at = ?, updated_at = ? WHERE brand_id = ?').run(now, now, this.brandId);
  }

  setBotSenderId(senderId: number, now = Date.now()): void {
    this.upsertState(now);
    this.db.query('UPDATE chatwoot_bridge_state SET bot_sender_id = ?, updated_at = ? WHERE brand_id = ?').run(senderId, now, this.brandId);
  }

  // --- Identity mapping ---

  getMapping(chatId: string): ChatwootMapping | undefined {
    const row = this.db
      .query<{ chat_id: string; contact_id: number | null; conversation_id: number | null; last_status: string | null; created_at: number; updated_at: number }, [string, string]>(
        'SELECT chat_id, contact_id, conversation_id, last_status, created_at, updated_at FROM chatwoot_mappings WHERE brand_id = ? AND chat_id = ? LIMIT 1',
      )
      .get(this.brandId, chatId);
    if (!row) return undefined;
    return {
      chatId: row.chat_id,
      contactId: row.contact_id ?? undefined,
      conversationId: row.conversation_id ?? undefined,
      lastStatus: row.last_status ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getMappingByConversation(conversationId: number): ChatwootMapping | undefined {
    const row = this.db
      .query<{ chat_id: string }, [string, number]>(
        'SELECT chat_id FROM chatwoot_mappings WHERE brand_id = ? AND conversation_id = ? LIMIT 1',
      )
      .get(this.brandId, conversationId);
    return row ? this.getMapping(row.chat_id) : undefined;
  }

  upsertMapping(
    chatId: string,
    patch: { contactId?: number; conversationId?: number; lastStatus?: string },
    now = Date.now(),
  ): ChatwootMapping {
    this.db
      .query(
        `INSERT INTO chatwoot_mappings(brand_id, chat_id, contact_id, conversation_id, last_status, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(brand_id, chat_id) DO UPDATE SET
           contact_id = COALESCE(excluded.contact_id, chatwoot_mappings.contact_id),
           conversation_id = COALESCE(excluded.conversation_id, chatwoot_mappings.conversation_id),
           last_status = COALESCE(excluded.last_status, chatwoot_mappings.last_status),
           updated_at = excluded.updated_at`,
      )
      .run(this.brandId, chatId, patch.contactId ?? null, patch.conversationId ?? null, patch.lastStatus ?? null, now, now);
    const mapping = this.getMapping(chatId);
    if (!mapping) throw new Error('Chatwoot mapping upsert failed');
    return mapping;
  }

  clearConversation(chatId: string, now = Date.now()): void {
    this.db
      .query('UPDATE chatwoot_mappings SET conversation_id = NULL, last_status = NULL, updated_at = ? WHERE brand_id = ? AND chat_id = ?')
      .run(now, this.brandId, chatId);
  }

  // --- Message mapping (loop-prevention ledger) ---

  recordMessageMapping(waMessageId: string, chatwootMessageId: number, chatId: string, origin: 'mirror' | 'chatwoot', now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO chatwoot_message_map(brand_id, wa_message_id, chatwoot_message_id, chat_id, origin, created_at)
         VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(brand_id, wa_message_id) DO NOTHING`,
      )
      .run(this.brandId, waMessageId, chatwootMessageId, chatId, origin, now);
  }

  findByWaMessageId(waMessageId: string): ChatwootMessageMapping | undefined {
    const row = this.db
      .query<{ wa_message_id: string; chatwoot_message_id: number; chat_id: string; origin: string; created_at: number }, [string, string]>(
        'SELECT wa_message_id, chatwoot_message_id, chat_id, origin, created_at FROM chatwoot_message_map WHERE brand_id = ? AND wa_message_id = ? LIMIT 1',
      )
      .get(this.brandId, waMessageId);
    if (!row) return undefined;
    return { waMessageId: row.wa_message_id, chatwootMessageId: row.chatwoot_message_id, chatId: row.chat_id, origin: row.origin === 'chatwoot' ? 'chatwoot' : 'mirror', createdAt: row.created_at };
  }

  findByChatwootMessageId(chatwootMessageId: number): ChatwootMessageMapping | undefined {
    const row = this.db
      .query<{ wa_message_id: string }, [string, number]>(
        'SELECT wa_message_id FROM chatwoot_message_map WHERE brand_id = ? AND chatwoot_message_id = ? LIMIT 1',
      )
      .get(this.brandId, chatwootMessageId);
    return row ? this.findByWaMessageId(row.wa_message_id) : undefined;
  }

  // --- Mirror outbox ---

  /** Durable enqueue; returns false when the idempotency key already exists. */
  enqueueOutbox(input: { idempotencyKey: string; event: string; chatId: string; payload: Record<string, unknown> }, now = Date.now()): boolean {
    const res = this.db
      .query(
        `INSERT INTO chatwoot_outbox(id, brand_id, idempotency_key, event, chat_id, payload_json, state, attempt_count, next_attempt_at, enqueued_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?) ON CONFLICT(brand_id, idempotency_key) DO NOTHING`,
      )
      .run(randomUUID(), this.brandId, input.idempotencyKey, input.event, input.chatId, JSON.stringify(input.payload), now, now, now);
    return res.changes > 0;
  }

  private toDelivery(row: Record<string, unknown>): ChatwootDelivery {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      event: String(row.event),
      chatId: String(row.chat_id),
      payload: parsePayload(row.payload_json),
      state: row.state === 'failed' || row.state === 'delivered' || row.state === 'dead' ? row.state : 'pending',
      attemptCount: Number(row.attempt_count ?? 0),
      nextAttemptAt: row.next_attempt_at !== null && row.next_attempt_at !== undefined ? Number(row.next_attempt_at) : undefined,
      claimToken: typeof row.claim_token === 'string' ? row.claim_token : undefined,
      lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
      enqueuedAt: Number(row.enqueued_at ?? row.updated_at ?? 0),
      deliveredAt: row.delivered_at !== null && row.delivered_at !== undefined ? Number(row.delivered_at) : undefined,
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  /**
   * Claim the oldest due row under a lease; the attempt counts at claim
   * time (#453 discipline). Per-chat FIFO: a row is claimable only when
   * no earlier undelivered row for the same chat is still in flight, so
   * a retrying message can never be overtaken by its successor in the
   * mirrored transcript. Dead rows do not block the chat.
   */
  claimDue(now = Date.now()): ChatwootDelivery | null {
    const token = randomUUID();
    this.db
      .query(
        `UPDATE chatwoot_outbox
         SET claim_token = ?, claim_until = ?, attempt_count = attempt_count + 1, updated_at = ?
         WHERE id IN (
           SELECT d.id FROM chatwoot_outbox d
           WHERE d.brand_id = ? AND d.state IN ('pending', 'failed')
             AND d.next_attempt_at <= ? AND d.attempt_count < ?
             AND d.enqueued_at >= ?
             AND (d.claim_until IS NULL OR d.claim_until < ?)
             AND NOT EXISTS (
               SELECT 1 FROM chatwoot_outbox earlier
               WHERE earlier.brand_id = d.brand_id AND earlier.chat_id = d.chat_id
                 AND earlier.state IN ('pending', 'failed')
                 AND (earlier.enqueued_at < d.enqueued_at
                   OR (earlier.enqueued_at = d.enqueued_at AND earlier.id < d.id))
             )
           ORDER BY d.next_attempt_at ASC, d.id ASC LIMIT 1
         )`,
      )
      .run(token, now + WEBHOOK_CLAIM_LEASE_MS, now, this.brandId, now, WEBHOOK_MAX_ATTEMPTS, now - WEBHOOK_MAX_QUEUE_AGE_MS, now);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        'SELECT * FROM chatwoot_outbox WHERE brand_id = ? AND claim_token = ? ORDER BY next_attempt_at ASC LIMIT 1',
      )
      .get(this.brandId, token);
    return row ? this.toDelivery(row) : null;
  }

  settleDelivered(id: string, claimToken: string, now = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'delivered', next_attempt_at = NULL, claim_token = NULL, claim_until = NULL,
           last_error = NULL, delivered_at = ?, updated_at = ?
         WHERE brand_id = ? AND id = ? AND claim_token = ?`,
      )
      .run(now, now, this.brandId, id, claimToken);
    return res.changes > 0;
  }

  settleFailed(id: string, claimToken: string, input: { state: 'failed' | 'dead'; nextAttemptAt?: number; error: string }, now = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = ?, next_attempt_at = ?, claim_token = NULL, claim_until = NULL,
           last_error = ?, updated_at = ?
         WHERE brand_id = ? AND id = ? AND claim_token = ?`,
      )
      .run(input.state, input.nextAttemptAt ?? null, input.error.slice(0, 500), now, this.brandId, id, claimToken);
    return res.changes > 0;
  }

  /** Release a claim without settling (bridge paused mid-sweep). */
  releaseClaim(id: string, claimToken: string, now = Date.now()): void {
    this.db
      .query('UPDATE chatwoot_outbox SET claim_token = NULL, claim_until = NULL, next_attempt_at = ?, updated_at = ? WHERE brand_id = ? AND id = ? AND claim_token = ?')
      .run(now, now, this.brandId, id, claimToken);
  }

  expireStale(now = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'dead', next_attempt_at = NULL, claim_token = NULL, claim_until = NULL,
           last_error = CASE WHEN attempt_count >= ? THEN 'Retry attempts were exhausted before delivery could be confirmed' ELSE 'Queued for over 24h without delivery' END,
           updated_at = ?
         WHERE brand_id = ? AND state IN ('pending', 'failed')
           AND (enqueued_at < ? OR attempt_count >= ?)
           AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(WEBHOOK_MAX_ATTEMPTS, now, this.brandId, now - WEBHOOK_MAX_QUEUE_AGE_MS, WEBHOOK_MAX_ATTEMPTS, now);
    return res.changes;
  }

  health(_now = Date.now()): ChatwootHealth {
    const counts = this.db
      .query<{ state: string; n: number }, [string]>(
        'SELECT state, COUNT(*) AS n FROM chatwoot_outbox WHERE brand_id = ? GROUP BY state',
      )
      .all(this.brandId);
    const byState = new Map(counts.map((c) => [c.state, c.n]));
    const mappings = this.db
      .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM chatwoot_mappings WHERE brand_id = ?')
      .get(this.brandId)?.n ?? 0;
    const state = this.getState();
    return {
      pending: byState.get('pending') ?? 0,
      failed: byState.get('failed') ?? 0,
      dead: byState.get('dead') ?? 0,
      delivered: byState.get('delivered') ?? 0,
      mappings,
      lastSyncAt: state.lastSyncAt,
      pausedReason: state.pausedReason,
      lastError: state.lastError,
    };
  }

  listDeliveries(limit = 50): ChatwootDelivery[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, number]>(
        'SELECT * FROM chatwoot_outbox WHERE brand_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?',
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 200));
    return rows.map((r) => this.toDelivery(r));
  }

  getDelivery(id: string): ChatwootDelivery | undefined {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>('SELECT * FROM chatwoot_outbox WHERE brand_id = ? AND id = ? LIMIT 1')
      .get(this.brandId, id);
    return row ? this.toDelivery(row) : undefined;
  }

  /** Fresh attempt chain under the same delivery id (idempotency key unchanged). */
  redrive(id: string, now = Date.now()): ChatwootDelivery | null {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'pending', attempt_count = 0, next_attempt_at = ?, claim_token = NULL,
           claim_until = NULL, enqueued_at = ?, delivered_at = NULL, last_error = NULL, updated_at = ?
         WHERE brand_id = ? AND id = ? AND state IN ('dead', 'failed') AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(now, now, now, this.brandId, id, now);
    if (res.changes === 0) return null;
    return this.getDelivery(id) ?? null;
  }

  redriveAllDead(now = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'pending', attempt_count = 0, next_attempt_at = ?, claim_token = NULL,
           claim_until = NULL, enqueued_at = ?, delivered_at = NULL, last_error = NULL, updated_at = ?
         WHERE brand_id = ? AND state = 'dead' AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(now, now, now, this.brandId, now);
    return res.changes;
  }

  // --- Inbound webhook archive ---

  /**
   * Archive-first (#468): the delivery is recorded before verification so
   * a redelivery dedupes on the delivery key. Returns the existing record
   * with `duplicate: true` when this delivery was already settled.
   */
  recordInbound(
    input: { deliveryKey: string; event?: string; conversationId?: number; chatwootMessageId?: number; bodyJson: string },
    now = Date.now(),
  ): { record: ChatwootInboundRecord; duplicate: boolean } {
    const id = randomUUID();
    const res = this.db
      .query(
        `INSERT INTO chatwoot_inbound(id, brand_id, delivery_key, event, conversation_id, chatwoot_message_id, state, body_json, received_at)
         VALUES(?, ?, ?, ?, ?, ?, 'received', ?, ?) ON CONFLICT(brand_id, delivery_key) DO NOTHING`,
      )
      .run(id, this.brandId, input.deliveryKey, input.event ?? null, input.conversationId ?? null, input.chatwootMessageId ?? null, input.bodyJson.slice(0, 65_536), now);
    const row = this.db
      .query<{ id: string; delivery_key: string; state: string; detail: string | null; received_at: number }, [string, string]>(
        'SELECT id, delivery_key, state, detail, received_at FROM chatwoot_inbound WHERE brand_id = ? AND delivery_key = ? LIMIT 1',
      )
      .get(this.brandId, input.deliveryKey);
    if (!row) throw new Error('Chatwoot inbound archive failed');
    const record: ChatwootInboundRecord = {
      id: row.id,
      deliveryKey: row.delivery_key,
      state: row.state === 'rejected' || row.state === 'processed' || row.state === 'ignored' || row.state === 'failed' ? row.state : 'received',
      detail: row.detail ?? undefined,
      receivedAt: row.received_at,
    };
    // A settled delivery (processed/ignored) dedupes; a failed one may be
    // reprocessed on redelivery (the send ledger still prevents doubles).
    const duplicate = res.changes === 0 && (record.state === 'processed' || record.state === 'ignored');
    return { record, duplicate };
  }

  settleInbound(id: string, state: Exclude<ChatwootInboundState, 'received'>, detail: string | undefined, now = Date.now()): void {
    this.db
      .query('UPDATE chatwoot_inbound SET state = ?, detail = ?, processed_at = ? WHERE brand_id = ? AND id = ?')
      .run(state, detail?.slice(0, 500) ?? null, now, this.brandId, id);
  }

  pruneInbound(now = Date.now()): number {
    const res = this.db
      .query(
        `DELETE FROM chatwoot_inbound WHERE brand_id = ? AND state IN ('processed', 'ignored', 'rejected', 'failed') AND received_at < ?`,
      )
      .run(this.brandId, now - INBOUND_RETENTION_MS);
    return res.changes;
  }
}
