import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { openSecretJson, sealSecretJson, type McpSecretBox } from '../mcp/mcp-secret-box';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  isNormalizedEventType,
  isWebhookSourceType,
  WEBHOOK_SECRET_MASK,
  type NormalizedCommerceEvent,
  type NormalizedEventType,
  type OutboundEventJob,
  type SafeWebhookEndpointSummary,
  type WebhookEndpointRecord,
  type WebhookEventRulesMap,
  type WebhookQueueStats,
  type WebhookQueueStatus,
  type WebhookSourceType,
} from './inbound-webhook-types';
import { cloneDefaultEventRules } from './templates';

const QUEUE_STATUSES: readonly WebhookQueueStatus[] = [
  'pending',
  'processing',
  'sent',
  'cancelled',
  'failed',
];

function constantTimeTokenMatch(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function parseEventRules(raw: string): WebhookEventRulesMap {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return cloneDefaultEventRules();
    const out: WebhookEventRulesMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!isNormalizedEventType(key) || !isRecord(value)) continue;
      const delay = typeof value.delaySeconds === 'number' && Number.isFinite(value.delaySeconds)
        ? Math.max(0, Math.min(86_400 * 7, Math.floor(value.delaySeconds)))
        : 0;
      const mode = value.mode === 'ai_draft' ? 'ai_draft' : 'template';
      out[key] = {
        enabled: value.enabled !== false,
        delaySeconds: delay,
        mode,
        templateAr: typeof value.templateAr === 'string' ? value.templateAr : '',
        templateEn: typeof value.templateEn === 'string' ? value.templateEn : '',
      };
      if (typeof value.codTemplateAr === 'string') out[key].codTemplateAr = value.codTemplateAr;
      if (typeof value.codTemplateEn === 'string') out[key].codTemplateEn = value.codTemplateEn;
      if (typeof value.aiPrompt === 'string') out[key].aiPrompt = value.aiPrompt;
      if (typeof value.codConfirmEnabled === 'boolean') out[key].codConfirmEnabled = value.codConfirmEnabled;
    }
    return out;
  } catch (err) {
    logEvent('warn', 'webhook_event_rules_parse_failed', { error: describeError(err) });
    return cloneDefaultEventRules();
  }
}

function parseQueueStatus(raw: unknown): WebhookQueueStatus {
  if (typeof raw === 'string') {
    for (const s of QUEUE_STATUSES) {
      if (s === raw) return s;
    }
  }
  return 'failed';
}

function colText(value: unknown, fallback: string = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parseNormalizedPayload(raw: string): NormalizedCommerceEvent {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.externalId === 'string' && typeof parsed.customerPhone === 'string') {
      const eventType = isNormalizedEventType(parsed.eventType) ? parsed.eventType : 'custom';
      return {
        eventType,
        externalId: parsed.externalId,
        customerPhone: parsed.customerPhone,
        referenceNumber: typeof parsed.referenceNumber === 'string' ? parsed.referenceNumber : undefined,
        customerName: typeof parsed.customerName === 'string' ? parsed.customerName : undefined,
        currency: typeof parsed.currency === 'string' ? parsed.currency : undefined,
        totalAmount: typeof parsed.totalAmount === 'number' || typeof parsed.totalAmount === 'string'
          ? parsed.totalAmount
          : undefined,
        paymentMethod: typeof parsed.paymentMethod === 'string' ? parsed.paymentMethod : undefined,
        isCashOnDelivery: typeof parsed.isCashOnDelivery === 'boolean' ? parsed.isCashOnDelivery : undefined,
        itemsSummary: typeof parsed.itemsSummary === 'string' ? parsed.itemsSummary : undefined,
        checkoutOrTrackingUrl: typeof parsed.checkoutOrTrackingUrl === 'string'
          ? parsed.checkoutOrTrackingUrl
          : undefined,
        shippingAddress: typeof parsed.shippingAddress === 'string' ? parsed.shippingAddress : undefined,
        rawSummary: isRecord(parsed.rawSummary) ? parsed.rawSummary : undefined,
      };
    }
  } catch (err) {
    logEvent('warn', 'webhook_queue_payload_parse_failed', { error: describeError(err) });
  }
  return { eventType: 'custom', externalId: 'unknown', customerPhone: '' };
}

function mapEndpointRow(row: Record<string, unknown>): WebhookEndpointRecord {
  const sourceType = isWebhookSourceType(row.source_type) ? row.source_type : 'generic';
  return {
    id: colText(row.id),
    name: colText(row.name),
    sourceType,
    secretToken: colText(row.secret_token),
    hmacSecretEnc: typeof row.hmac_secret_enc === 'string' ? row.hmac_secret_enc : null,
    eventRules: parseEventRules(colText(row.event_rules_json, '{}')),
    enabled: Number(row.enabled ?? 1) === 1,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function mapQueueRow(row: Record<string, unknown>): OutboundEventJob {
  const eventType = isNormalizedEventType(row.event_type) ? row.event_type : 'custom';
  return {
    id: colText(row.id),
    endpointId: colText(row.endpoint_id),
    idempotencyKey: colText(row.idempotency_key),
    phoneE164: colText(row.phone_e164),
    eventType,
    normalizedPayload: parseNormalizedPayload(colText(row.normalized_payload_json, '{}')),
    renderedMessage: typeof row.rendered_message === 'string' ? row.rendered_message : null,
    scheduledAt: Number(row.scheduled_at ?? 0),
    status: parseQueueStatus(row.status),
    attempts: Number(row.attempts ?? 0),
    lastError: typeof row.last_error === 'string' ? row.last_error : null,
    createdAt: Number(row.created_at ?? 0),
    sentAt: typeof row.sent_at === 'number' ? row.sent_at : null,
  };
}

function toSafeSummary(record: WebhookEndpointRecord): SafeWebhookEndpointSummary {
  const hasHmacSecret = Boolean(record.hmacSecretEnc);
  const summary: SafeWebhookEndpointSummary = {
    id: record.id,
    name: record.name,
    sourceType: record.sourceType,
    maskedSecretToken: WEBHOOK_SECRET_MASK,
    tokenSuffix: record.secretToken.slice(-6),
    hasHmacSecret,
    eventRules: record.eventRules,
    enabled: record.enabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (hasHmacSecret) summary.maskedHmacSecret = WEBHOOK_SECRET_MASK;
  return summary;
}

export class InboundWebhookStore {
  constructor(
    private readonly db: Database,
    private readonly secretBox: McpSecretBox,
  ) {
    runMigrations(this.db, 'inbound_event_webhooks', [
      {
        version: 1,
        name: 'create_webhook_endpoints_and_outbound_event_queue',
        up: (database) => {
          database.exec(`
            CREATE TABLE IF NOT EXISTS webhook_endpoints (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              source_type TEXT NOT NULL,
              secret_token TEXT NOT NULL UNIQUE,
              hmac_secret_enc TEXT,
              event_rules_json TEXT NOT NULL,
              enabled INTEGER NOT NULL DEFAULT 1,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbound_event_queue (
              id TEXT PRIMARY KEY,
              endpoint_id TEXT NOT NULL,
              idempotency_key TEXT NOT NULL UNIQUE,
              phone_e164 TEXT NOT NULL,
              event_type TEXT NOT NULL,
              normalized_payload_json TEXT NOT NULL,
              rendered_message TEXT,
              scheduled_at INTEGER NOT NULL,
              status TEXT NOT NULL DEFAULT 'pending',
              attempts INTEGER NOT NULL DEFAULT 0,
              last_error TEXT,
              created_at INTEGER NOT NULL,
              sent_at INTEGER,
              FOREIGN KEY (endpoint_id) REFERENCES webhook_endpoints(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_outbound_event_queue_due
              ON outbound_event_queue(status, scheduled_at);
            CREATE INDEX IF NOT EXISTS idx_outbound_event_queue_phone_type
              ON outbound_event_queue(phone_e164, event_type, status);
            CREATE INDEX IF NOT EXISTS idx_outbound_event_queue_endpoint
              ON outbound_event_queue(endpoint_id, created_at DESC);
          `);
        },
      },
    ]);
  }

  private sealHmac(endpointId: string, secret: string): string {
    return sealSecretJson(this.secretBox, `${endpointId}:webhook_hmac`, { hmacSecret: secret });
  }

  openHmacSecret(record: WebhookEndpointRecord): string | undefined {
    if (!record.hmacSecretEnc) return undefined;
    const opened = openSecretJson(this.secretBox, `${record.id}:webhook_hmac`, record.hmacSecretEnc);
    if (isRecord(opened) && typeof opened.hmacSecret === 'string') return opened.hmacSecret;
    return undefined;
  }

  createEndpoint(input: {
    name: string;
    sourceType: WebhookSourceType;
    hmacSecret?: string;
    eventRules?: WebhookEventRulesMap;
    enabled?: boolean;
    now?: number;
  }): { summary: SafeWebhookEndpointSummary; secretToken: string } {
    const id = randomUUID();
    const now = input.now ?? Date.now();
    const secretToken = randomBytes(24).toString('hex');
    const hmacTrimmed = input.hmacSecret?.trim();
    const hmacSecretEnc = hmacTrimmed ? this.sealHmac(id, hmacTrimmed) : null;
    const eventRules = input.eventRules ?? cloneDefaultEventRules();
    const enabled = input.enabled !== false;

    this.db.run(
      `INSERT INTO webhook_endpoints
       (id, name, source_type, secret_token, hmac_secret_enc, event_rules_json, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [id, input.name.trim(), input.sourceType, secretToken, hmacSecretEnc, JSON.stringify(eventRules), enabled ? 1 : 0, now, now],
    );
    const created = this.getEndpointById(id);
    if (!created) throw new Error('Failed to load created webhook endpoint');
    return { summary: toSafeSummary(created), secretToken };
  }

  listEndpoints(): SafeWebhookEndpointSummary[] {
    const rows = this.db.query('SELECT * FROM webhook_endpoints ORDER BY created_at DESC;').all();
    return rows.filter(isRecord).map((row) => toSafeSummary(mapEndpointRow(row)));
  }

  getEndpointById(id: string): WebhookEndpointRecord | undefined {
    const row = this.db.query('SELECT * FROM webhook_endpoints WHERE id = ?;').get(id);
    return isRecord(row) ? mapEndpointRow(row) : undefined;
  }

  findEndpointByToken(token: string): WebhookEndpointRecord | undefined {
    const trimmed = token.trim();
    if (!trimmed) return undefined;
    const row = this.db.query('SELECT * FROM webhook_endpoints WHERE secret_token = ?;').get(trimmed);
    if (!isRecord(row)) return undefined;
    const record = mapEndpointRow(row);
    return constantTimeTokenMatch(record.secretToken, trimmed) ? record : undefined;
  }

  updateEndpoint(
    id: string,
    patch: {
      name?: string;
      hmacSecret?: string | null;
      eventRules?: WebhookEventRulesMap;
      enabled?: boolean;
      now?: number;
    },
  ): SafeWebhookEndpointSummary | undefined {
    const existing = this.getEndpointById(id);
    if (!existing) return undefined;
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    const eventRules = patch.eventRules ?? existing.eventRules;
    const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    let hmacSecretEnc = existing.hmacSecretEnc;
    if (patch.hmacSecret === null || patch.hmacSecret === '') {
      hmacSecretEnc = null;
    } else if (typeof patch.hmacSecret === 'string' && patch.hmacSecret.trim()) {
      hmacSecretEnc = this.sealHmac(id, patch.hmacSecret.trim());
    }
    const now = patch.now ?? Date.now();
    this.db.run(
      `UPDATE webhook_endpoints
       SET name = ?, hmac_secret_enc = ?, event_rules_json = ?, enabled = ?, updated_at = ?
       WHERE id = ?;`,
      [name, hmacSecretEnc, JSON.stringify(eventRules), enabled ? 1 : 0, now, id],
    );
    const updated = this.getEndpointById(id);
    return updated ? toSafeSummary(updated) : undefined;
  }

  rotateToken(id: string, now: number = Date.now()): { summary: SafeWebhookEndpointSummary; secretToken: string } | undefined {
    const existing = this.getEndpointById(id);
    if (!existing) return undefined;
    const secretToken = randomBytes(24).toString('hex');
    this.db.run('UPDATE webhook_endpoints SET secret_token = ?, updated_at = ? WHERE id = ?;', [secretToken, now, id]);
    const updated = this.getEndpointById(id);
    if (!updated) return undefined;
    return { summary: toSafeSummary(updated), secretToken };
  }

  deleteEndpoint(id: string): boolean {
    const res = this.db.run('DELETE FROM webhook_endpoints WHERE id = ?;', [id]);
    return res.changes > 0;
  }

  enqueueEvent(input: {
    endpointId: string;
    idempotencyKey: string;
    phoneE164: string;
    eventType: NormalizedEventType;
    normalizedPayload: NormalizedCommerceEvent;
    renderedMessage: string | null;
    scheduledAt: number;
    now?: number;
  }): { job: OutboundEventJob; duplicate: boolean; cancelledAbandonedCount: number } {
    const now = input.now ?? Date.now();
    const tx = this.db.transaction(() => {
      let cancelledAbandonedCount = 0;
      if (input.eventType === 'order.created') {
        const cancelled = this.db.run(
          `UPDATE outbound_event_queue
           SET status = 'cancelled', last_error = 'auto_cancelled_order_created'
           WHERE phone_e164 = ? AND event_type = 'cart.abandoned' AND status = 'pending';`,
          [input.phoneE164],
        );
        cancelledAbandonedCount = cancelled.changes;
      }
      const id = randomUUID();
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO outbound_event_queue
         (id, endpoint_id, idempotency_key, phone_e164, event_type, normalized_payload_json,
          rendered_message, scheduled_at, status, attempts, last_error, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, NULL);`,
        [
          id,
          input.endpointId,
          input.idempotencyKey,
          input.phoneE164,
          input.eventType,
          JSON.stringify(input.normalizedPayload),
          input.renderedMessage,
          input.scheduledAt,
          now,
        ],
      );
      const duplicate = inserted.changes === 0;
      const row = this.db
        .query('SELECT * FROM outbound_event_queue WHERE idempotency_key = ?;')
        .get(input.idempotencyKey);
      if (!isRecord(row)) throw new Error('Failed to load enqueued webhook job');
      return { job: mapQueueRow(row), duplicate, cancelledAbandonedCount };
    });
    return tx();
  }

  hasDueJob(now: number = Date.now()): boolean {
    const row = this.db.query(
      `SELECT 1 AS found FROM outbound_event_queue
       WHERE status = 'pending' AND scheduled_at <= ?
       LIMIT 1;`,
    ).get(now);
    return Boolean(row);
  }

  claimNextDueJob(now: number = Date.now()): OutboundEventJob | undefined {
    const tx = this.db.transaction(() => {
      const row = this.db.query(
        `SELECT * FROM outbound_event_queue
         WHERE status = 'pending' AND scheduled_at <= ?
         ORDER BY scheduled_at ASC, created_at ASC
         LIMIT 1;`,
      ).get(now);
      if (!isRecord(row)) return undefined;
      const id = String(row.id);
      this.db.run(
        `UPDATE outbound_event_queue
         SET status = 'processing', attempts = attempts + 1
         WHERE id = ? AND status = 'pending';`,
        [id],
      );
      const updated = this.db.query('SELECT * FROM outbound_event_queue WHERE id = ?;').get(id);
      return isRecord(updated) ? mapQueueRow(updated) : undefined;
    });
    return tx();
  }

  markSent(id: string, renderedMessage: string, sentAt: number = Date.now()): void {
    this.db.run(
      `UPDATE outbound_event_queue
       SET status = 'sent', rendered_message = ?, sent_at = ?, last_error = NULL
       WHERE id = ?;`,
      [renderedMessage, sentAt, id],
    );
  }

  markRetry(id: string, nextScheduledAt: number, error: string): void {
    this.db.run(
      `UPDATE outbound_event_queue
       SET status = 'pending', scheduled_at = ?, last_error = ?
       WHERE id = ?;`,
      [nextScheduledAt, error.slice(0, 500), id],
    );
  }

  markFailed(id: string, error: string): void {
    this.db.run(
      `UPDATE outbound_event_queue
       SET status = 'failed', last_error = ?
       WHERE id = ?;`,
      [error.slice(0, 500), id],
    );
  }

  cancelJob(id: string): boolean {
    const res = this.db.run(
      `UPDATE outbound_event_queue
       SET status = 'cancelled', last_error = 'cancelled_by_owner'
       WHERE id = ? AND status IN ('pending', 'failed');`,
      [id],
    );
    return res.changes > 0;
  }

  retryJobNow(id: string, now: number = Date.now()): boolean {
    const res = this.db.run(
      `UPDATE outbound_event_queue
       SET status = 'pending', scheduled_at = ?, last_error = NULL, attempts = 0
       WHERE id = ? AND status IN ('failed', 'cancelled');`,
      [now, id],
    );
    return res.changes > 0;
  }

  listQueue(limit: number = 50): OutboundEventJob[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .query('SELECT * FROM outbound_event_queue ORDER BY created_at DESC LIMIT ?;')
      .all(bounded);
    return rows.filter(isRecord).map(mapQueueRow);
  }

  getQueueStats(endpointId?: string): WebhookQueueStats {
    const rows = endpointId
      ? this.db
          .query('SELECT status, COUNT(*) as count FROM outbound_event_queue WHERE endpoint_id = ? GROUP BY status;')
          .all(endpointId)
      : this.db
          .query('SELECT status, COUNT(*) as count FROM outbound_event_queue GROUP BY status;')
          .all();
    const stats: WebhookQueueStats = { pending: 0, processing: 0, sent: 0, cancelled: 0, failed: 0, total: 0 };
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const status = parseQueueStatus(row.status);
      const count = Number(row.count ?? 0);
      stats[status] = count;
      stats.total += count;
    }
    return stats;
  }
}
