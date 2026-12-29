import { randomUUID } from 'node:crypto';
import {
  classifyWebhookFailure,
  deliverWebhookEvent,
  generateWebhookSecret,
  isWebhookEvent,
  nextWebhookRetryDelayMs,
  WEBHOOK_BREAKER_THRESHOLD,
  WEBHOOK_CLAIM_LEASE_MS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_MAX_QUEUE_AGE_MS,
} from './webhook-dispatcher';
import type {
  WebhookAlert,
  WebhookAlertKind,
  WebhookAlertSummary,
  WebhookDeliveryLog,
  WebhookDeliveryState,
  WebhookEndpoint,
  WebhookEventName,
} from './types';
import {
  buildCatalogEnvelope,
  isCatalogEnvelope,
  isCatalogEvent,
  validateCatalogData,
  type CatalogEnvelope,
  type CatalogSource,
} from '../domain/event-catalog';
import { hashChatId, logEvent } from '../observability/safe-log';
import {
  type WebhookDrainOptions,
  type WebhookDrainSummary,
  decodeStringArray,
  deliveryStateOf,
  isRecord,
  optStr,
  parseJsonUnknown,
} from './crm-store-rows';
import { CrmStoreCustomFields } from './crm-store-custom-fields';

/** Outbound webhooks of the CRM store: endpoints, durable deliveries, alerts and the drain. */
export class CrmStoreWebhooks extends CrmStoreCustomFields {
  // --- Outbound Webhooks ---

  protected endpointFromRow(r: Record<string, unknown>): WebhookEndpoint {
    return {
      id: String(r.id),
      url: String(r.url),
      events: decodeStringArray(String(r.events_json)).filter(isWebhookEvent),
      enabled: Number(r.enabled) === 1,
      failureCount: Number(r.failure_count ?? 0),
      paused: r.paused_at !== null && r.paused_at !== undefined,
      pausedReason: optStr(r.paused_reason),
      pausedAt: r.paused_at !== null && r.paused_at !== undefined ? Number(r.paused_at) : undefined,
      lastTriggeredAt: r.last_triggered_at !== null && r.last_triggered_at !== undefined ? Number(r.last_triggered_at) : undefined,
      lastSuccessAt: r.last_success_at !== null && r.last_success_at !== undefined ? Number(r.last_success_at) : undefined,
      createdAt: Number(r.created_at),
    };
  }

  listWebhooks(): WebhookEndpoint[] {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT id, url, events_json, enabled, failure_count, paused_at, paused_reason, last_triggered_at, last_success_at, created_at
         FROM crm_webhook_endpoints WHERE brand_id = ? ORDER BY created_at DESC LIMIT 100`,
      )
      .all(this.brandId);
    return rows.map((r) => this.endpointFromRow(r));
  }

  getWebhook(id: string): WebhookEndpoint | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, url, events_json, enabled, failure_count, paused_at, paused_reason, last_triggered_at, last_success_at, created_at
         FROM crm_webhook_endpoints WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, id);
    return row ? this.endpointFromRow(row) : null;
  }

  createWebhook(url: string, events: WebhookEventName[]): { endpoint: WebhookEndpoint; secret: string } {
    const id = randomUUID();
    const secret = generateWebhookSecret();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO crm_webhook_endpoints(id, brand_id, url, secret, events_json, enabled, failure_count, created_at)
         VALUES(?, ?, ?, ?, ?, 1, 0, ?)`,
      )
      .run(id, this.brandId, url, secret, JSON.stringify(events), now);
    return {
      endpoint: {
        id,
        url,
        events,
        enabled: true,
        failureCount: 0,
        paused: false,
        createdAt: now,
      },
      secret,
    };
  }

  /** #492: replace an endpoint's catalog subscriptions in place. */
  updateWebhookEvents(id: string, events: WebhookEventName[]): WebhookEndpoint | null {
    const res = this.db
      .query(`UPDATE crm_webhook_endpoints SET events_json = ? WHERE brand_id = ? AND id = ?`)
      .run(JSON.stringify(events), this.brandId, id);
    if (res.changes === 0) return null;
    return this.getWebhook(id);
  }

  deleteWebhook(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.query(`DELETE FROM crm_webhook_deliveries WHERE brand_id = ? AND endpoint_id = ?`).run(this.brandId, id);
      this.db.query(`DELETE FROM crm_webhook_alerts WHERE brand_id = ? AND endpoint_id = ?`).run(this.brandId, id);
      const res = this.db.query(`DELETE FROM crm_webhook_endpoints WHERE brand_id = ? AND id = ?`).run(this.brandId, id);
      return res.changes > 0;
    });
    return tx();
  }

  protected deliveryFromRow(r: Record<string, unknown>): WebhookDeliveryLog {
    const ok = Number(r.ok) === 1;
    const payload = parseJsonUnknown(typeof r.payload_json === 'string' ? r.payload_json : undefined);
    return {
      id: String(r.id),
      endpointId: String(r.endpoint_id),
      event: String(r.event),
      statusCode: r.status_code !== null && r.status_code !== undefined ? Number(r.status_code) : undefined,
      ok,
      error: optStr(r.error),
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: Number(r.created_at),
      state: deliveryStateOf(r.state, ok),
      attemptCount: Number(r.attempt_count ?? 0),
      nextAttemptAt: r.next_attempt_at !== null && r.next_attempt_at !== undefined ? Number(r.next_attempt_at) : undefined,
      lastError: optStr(r.last_error) ?? optStr(r.error),
      payload: isRecord(payload) ? payload : undefined,
      deliveredAt: r.delivered_at !== null && r.delivered_at !== undefined ? Number(r.delivered_at) : undefined,
      updatedAt: r.updated_at !== null && r.updated_at !== undefined ? Number(r.updated_at) : undefined,
    };
  }

  protected static readonly DELIVERY_COLUMNS =
    'id, endpoint_id, event, status_code, ok, error, duration_ms, created_at, payload_json, attempt_count, next_attempt_at, state, last_error, delivered_at, updated_at';

  listWebhookDeliveries(endpointId: string, limit = 30): WebhookDeliveryLog[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT ${CrmStoreWebhooks.DELIVERY_COLUMNS}
         FROM crm_webhook_deliveries WHERE brand_id = ? AND endpoint_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(this.brandId, endpointId, Math.min(Math.max(1, limit), 100));
    return rows.map((r) => this.deliveryFromRow(r));
  }

  getWebhookDelivery(deliveryId: string): WebhookDeliveryLog | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT ${CrmStoreWebhooks.DELIVERY_COLUMNS} FROM crm_webhook_deliveries WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, deliveryId);
    return row ? this.deliveryFromRow(row) : null;
  }

  protected alertFromRow(r: Record<string, unknown>): WebhookAlert {
    return {
      id: String(r.id),
      endpointId: String(r.endpoint_id),
      kind: r.kind === 'circuit_open' ? 'circuit_open' : 'dead_letter',
      message: String(r.message),
      createdAt: Number(r.created_at),
      resolvedAt: r.resolved_at !== null && r.resolved_at !== undefined ? Number(r.resolved_at) : undefined,
      acknowledgedAt:
        r.acknowledged_at !== null && r.acknowledged_at !== undefined ? Number(r.acknowledged_at) : undefined,
    };
  }

  listWebhookAlerts(limit = 50): WebhookAlert[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, number]>(
        `SELECT id, endpoint_id, kind, message, created_at, resolved_at, acknowledged_at
         FROM crm_webhook_alerts WHERE brand_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 200));
    return rows.map((r) => this.alertFromRow(r));
  }

  /** #453: counts behind the dashboard badge, /api/status, and doctor. */
  webhookAlertSummary(now = Date.now()): WebhookAlertSummary {
    const row = this.db
      .query<{ active: number; acknowledged: number; oldest: number | null }, [string]>(
        `SELECT
           COALESCE(SUM(CASE WHEN acknowledged_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN acknowledged_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS acknowledged,
           MIN(created_at) AS oldest
         FROM crm_webhook_alerts WHERE brand_id = ? AND resolved_at IS NULL`,
      )
      .get(this.brandId);
    const active = row?.active ?? 0;
    const acknowledged = row?.acknowledged ?? 0;
    return {
      active,
      acknowledged,
      ...(row?.oldest !== null && row?.oldest !== undefined
        ? { oldestActiveAgeMs: Math.max(0, now - row.oldest) }
        : {}),
    };
  }

  /**
   * #453: mute one unresolved alert. Acknowledging never resolves — the
   * alert stays deduped until the endpoint recovers — and is idempotent:
   * the first acknowledgement timestamp wins. Returns null for unknown
   * or already-resolved alerts.
   */
  acknowledgeWebhookAlert(alertId: string, now = Date.now()): WebhookAlert | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, endpoint_id, kind, message, created_at, resolved_at, acknowledged_at
         FROM crm_webhook_alerts WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, alertId);
    if (!row) return null;
    const alert = this.alertFromRow(row);
    if (alert.resolvedAt !== undefined) return null;
    if (alert.acknowledgedAt !== undefined) return alert;
    this.db
      .query(`UPDATE crm_webhook_alerts SET acknowledged_at = ? WHERE brand_id = ? AND id = ? AND resolved_at IS NULL AND acknowledged_at IS NULL`)
      .run(now, this.brandId, alertId);
    const acknowledged: WebhookAlert = { ...alert, acknowledgedAt: now };
    try {
      this.onWebhookAlertAcknowledged?.(acknowledged);
    } catch {
      // An alert sink must never break operator actions.
    }
    return acknowledged;
  }

  /**
   * Persist one delivery row per subscribed endpoint, in a transaction,
   * before any network call. This is the outbox write: once it returns,
   * process death cannot lose the event — the drain sweep owns delivery.
   */
  enqueueWebhookEvent(
    event: string,
    payload: Record<string, unknown>,
    { endpointId, now = Date.now(), source = 'crm' }: { endpointId?: string; now?: number; source?: CatalogSource } = {},
  ): WebhookDeliveryLog[] {
    // #492: catalog events are wrapped once, here at the outbox choke
    // point, so every existing emitter (CRM routes, conversation
    // lifecycle, automations) ships the versioned envelope without
    // changing its legacy payload fields. Non-catalog events (the
    // `webhook.test` probe, automation `fire_webhook` customs) pass
    // through untouched. Malformed catalog data fails closed.
    let envelope: CatalogEnvelope | undefined;
    if (isCatalogEvent(event)) {
      if (isCatalogEnvelope(payload) && payload.event === event) {
        envelope = payload;
      } else {
        const validation = validateCatalogData(event, payload);
        if (!validation.ok) {
          logEvent('warn', 'catalog_event_invalid', {
            event, field: validation.field,
            ...(typeof payload.chatId === 'string' ? { chat: hashChatId(payload.chatId) } : {}),
          });
          return [];
        }
        envelope = buildCatalogEnvelope(event, payload, { source, occurredAtMs: now });
      }
    }
    const storedPayload: Record<string, unknown> = envelope ?? payload;
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT id, events_json FROM crm_webhook_endpoints WHERE brand_id = ? AND enabled = 1 LIMIT 50`,
      )
      .all(this.brandId);
    const payloadJson = JSON.stringify(storedPayload);
    const chatId = typeof storedPayload.chatId === 'string' ? storedPayload.chatId : null;
    const insert = this.db.query(
      `INSERT INTO crm_webhook_deliveries(id, brand_id, endpoint_id, event, status_code, ok, error, duration_ms, created_at, payload_json, chat_id, attempt_count, next_attempt_at, state, enqueued_at, updated_at)
       VALUES(?, ?, ?, ?, NULL, 0, NULL, 0, ?, ?, ?, 0, ?, 'pending', ?, ?)`,
    );
    const logs: WebhookDeliveryLog[] = [];
    const tx = this.db.transaction(() => {
      if (envelope && this.onCatalogEventDurable) {
        try {
          this.onCatalogEventDurable(envelope);
        } catch (error) {
          logEvent('warn', 'catalog_durable_sink_failed', { event, error: error instanceof Error ? error.message : 'unknown' });
        }
      }
      for (const r of rows) {
        const id = String(r.id);
        if (endpointId && id !== endpointId) continue;
        if (!endpointId && !decodeStringArray(String(r.events_json)).includes(event)) continue;
        const deliveryId = randomUUID();
        insert.run(deliveryId, this.brandId, id, event, now, payloadJson, chatId, now, now, now);
        logs.push({
          id: deliveryId,
          endpointId: id,
          event,
          ok: false,
          durationMs: 0,
          createdAt: now,
          state: 'pending',
          attemptCount: 0,
          nextAttemptAt: now,
          payload: storedPayload,
          updatedAt: now,
        });
      }
    });
    tx();
    if (envelope) {
      const sink = this.onCatalogEvent;
      if (sink) {
        const delivered = envelope;
        queueMicrotask(() => {
          try {
            sink(delivered);
          } catch {
            // An SSE parity sink must never break delivery bookkeeping.
          }
        });
      }
    }
    return logs;
  }

  protected raiseWebhookAlert(endpointId: string, kind: WebhookAlertKind, message: string, now: number): void {
    const existing = this.db
      .query<{ id: string }, [string, string, string]>(
        `SELECT id FROM crm_webhook_alerts WHERE brand_id = ? AND endpoint_id = ? AND kind = ? AND resolved_at IS NULL LIMIT 1`,
      )
      .get(this.brandId, endpointId, kind);
    if (existing) return;
    const alert: WebhookAlert = { id: randomUUID(), endpointId, kind, message, createdAt: now };
    this.db
      .query(`INSERT INTO crm_webhook_alerts(id, brand_id, endpoint_id, kind, message, created_at) VALUES(?, ?, ?, ?, ?, ?)`)
      .run(alert.id, this.brandId, endpointId, kind, message, now);
    try {
      this.onWebhookAlert?.(alert);
    } catch {
      // An alert sink must never break delivery bookkeeping.
    }
  }

  protected resolveWebhookAlerts(endpointId: string, now: number): void {
    const open = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, endpoint_id, kind, message, created_at, resolved_at, acknowledged_at
         FROM crm_webhook_alerts WHERE brand_id = ? AND endpoint_id = ? AND resolved_at IS NULL`,
      )
      .all(this.brandId, endpointId);
    if (open.length === 0) return;
    this.db
      .query(`UPDATE crm_webhook_alerts SET resolved_at = ? WHERE brand_id = ? AND endpoint_id = ? AND resolved_at IS NULL`)
      .run(now, this.brandId, endpointId);
    for (const row of open) {
      try {
        this.onWebhookAlertResolved?.({ ...this.alertFromRow(row), resolvedAt: now });
      } catch {
        // An alert sink must never break delivery bookkeeping.
      }
    }
  }

  protected expireStaleDeliveries(now: number): number {
    const wornOut = 'Retry attempts were exhausted before delivery could be confirmed';
    const tooOld = 'Queued for over 24h without delivery';
    const retired = this.db.query<{ endpoint_id: string }, [number, string, string, number, string, string, number, string, number, number, number]>(
      `UPDATE crm_webhook_deliveries
       SET state = 'dead', next_attempt_at = NULL, claim_token = NULL, claim_until = NULL,
           last_error = CASE WHEN attempt_count >= ? THEN ? ELSE ? END,
           error = CASE WHEN attempt_count >= ? THEN ? ELSE ? END, updated_at = ?
       WHERE id IN (
         SELECT id FROM crm_webhook_deliveries
         WHERE brand_id = ? AND state IN ('pending', 'failed')
           AND (COALESCE(enqueued_at, created_at) < ? OR attempt_count >= ?)
           AND (claim_until IS NULL OR claim_until < ?)
         ORDER BY created_at, id LIMIT 200
       ) RETURNING endpoint_id`,
    ).all(WEBHOOK_MAX_ATTEMPTS, wornOut, tooOld, WEBHOOK_MAX_ATTEMPTS, wornOut, tooOld, now,
      this.brandId, now - WEBHOOK_MAX_QUEUE_AGE_MS, WEBHOOK_MAX_ATTEMPTS, now);
    for (const endpointId of new Set(retired.map(row => row.endpoint_id))) {
      this.raiseWebhookAlert(
        endpointId,
        'dead_letter',
        'A webhook delivery reached its age or retry limit and was moved to the dead-letter state. Check the endpoint before redriving the delivery.',
        now,
      );
    }
    return retired.length;
  }

  /**
   * Claim due rows under a lease (the SendLedger pattern): one atomic
   * UPDATE stamps a claim token and counts the attempt, so a worker
   * that dies mid-delivery leaves an expired lease the next sweep
   * reclaims — and the stuck attempt still counts against the ladder.
   */
  protected claimDueDelivery(now: number, opts: WebhookDrainOptions, probe: boolean): Record<string, unknown> | null {
    const token = randomUUID();
    const filters: string[] = [
      `d.brand_id = ?`,
      `d.state IN ('pending', 'failed')`,
      `d.next_attempt_at <= ?`,
      `d.attempt_count < ?`,
      `COALESCE(d.enqueued_at, d.created_at) >= ?`,
      `(d.claim_until IS NULL OR d.claim_until < ?)`,
      `e.enabled = 1`,
      probe ? `e.paused_at IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM crm_webhook_deliveries active
        WHERE active.brand_id = d.brand_id AND active.endpoint_id = d.endpoint_id AND active.claim_until >= ?
      )` : `e.paused_at IS NULL`,
    ];
    const params: (string | number)[] = [this.brandId, now, WEBHOOK_MAX_ATTEMPTS, now - WEBHOOK_MAX_QUEUE_AGE_MS, now];
    if (probe) params.push(now);
    if (opts.endpointId) {
      filters.push(`d.endpoint_id = ?`);
      params.push(opts.endpointId);
    }
    if (opts.deliveryIds && opts.deliveryIds.length > 0) {
      filters.push(`d.id IN (${opts.deliveryIds.map(() => '?').join(', ')})`);
      params.push(...opts.deliveryIds);
    }
    this.db
      .query(
        `UPDATE crm_webhook_deliveries
         SET claim_token = ?, claim_until = ?, attempt_count = attempt_count + 1, updated_at = ?
         WHERE id IN (
           SELECT d.id FROM crm_webhook_deliveries d
           JOIN crm_webhook_endpoints e ON e.id = d.endpoint_id AND e.brand_id = d.brand_id
           WHERE ${filters.join(' AND ')}
           ORDER BY d.next_attempt_at ASC, d.id ASC LIMIT 1
         )`,
      )
      .run(token, now + WEBHOOK_CLAIM_LEASE_MS, now, ...params);
    return this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT d.${CrmStoreWebhooks.DELIVERY_COLUMNS.split(', ').join(', d.')}, d.claim_token, e.url AS ep_url, e.secret AS ep_secret
         FROM crm_webhook_deliveries d
         JOIN crm_webhook_endpoints e ON e.id = d.endpoint_id AND e.brand_id = d.brand_id
         WHERE d.brand_id = ? AND d.claim_token = ? ORDER BY d.next_attempt_at ASC`,
      )
      .get(this.brandId, token);
  }

  protected settleDeliveryAttempt(
    row: Record<string, unknown>,
    result: Awaited<ReturnType<typeof deliverWebhookEvent>>,
    now: number,
    random: () => number,
    probe: boolean,
  ): WebhookDeliveryState | undefined {
    const deliveryId = String(row.id);
    const endpointId = String(row.endpoint_id);
    const attemptCount = Number(row.attempt_count ?? 1);
    let state: WebhookDeliveryState | undefined;
    const tx = this.db.transaction(() => {
      const owner = this.db.query(
        'SELECT 1 FROM crm_webhook_deliveries WHERE brand_id = ? AND id = ? AND claim_token = ?',
      ).get(this.brandId, deliveryId, String(row.claim_token));
      if (!owner) return;
      if (result.ok) {
        state = 'delivered';
        this.db
          .query(
            `UPDATE crm_webhook_deliveries
             SET state = 'delivered', ok = 1, status_code = ?, error = NULL, last_error = NULL, duration_ms = ?,
                 next_attempt_at = NULL, claim_token = NULL, claim_until = NULL, delivered_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(result.statusCode ?? null, result.durationMs, now, now, deliveryId);
        const reopened = this.db
          .query(
            `UPDATE crm_webhook_endpoints
             SET last_triggered_at = ?, last_success_at = ?, failure_count = 0, paused_at = NULL, paused_reason = NULL
             WHERE brand_id = ? AND id = ? AND enabled = 1 AND (paused_at IS NULL OR ? = 1)`,
          )
          .run(now, now, this.brandId, endpointId, probe ? 1 : 0);
        if (reopened.changes > 0) this.resolveWebhookAlerts(endpointId, now);
        return;
      }
      const failureClass = classifyWebhookFailure(result.statusCode, result.blockReason);
      const delay =
        failureClass === 'permanent'
          ? undefined
          : nextWebhookRetryDelayMs(attemptCount, { retryAfterMs: result.retryAfterMs, random });
      state = delay === undefined ? 'dead' : 'failed';
      this.db
        .query(
          `UPDATE crm_webhook_deliveries
           SET state = ?, ok = 0, status_code = ?, error = ?, last_error = ?, duration_ms = ?,
               next_attempt_at = ?, claim_token = NULL, claim_until = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          state,
          result.statusCode ?? null,
          result.error ?? 'Webhook request failed',
          result.error ?? 'Webhook request failed',
          result.durationMs,
          delay === undefined ? null : now + delay,
          now,
          deliveryId,
        );
      const updated = this.db
        .query<{ failure_count: number; paused_at: number | null }, [number, string]>(
          `UPDATE crm_webhook_endpoints SET last_triggered_at = ?, failure_count = failure_count + 1
           WHERE id = ? RETURNING failure_count, paused_at`,
        )
        .get(now, endpointId);
      const failureCount = updated?.failure_count ?? 0;
      if (failureCount >= WEBHOOK_BREAKER_THRESHOLD && (updated?.paused_at === null || updated?.paused_at === undefined)) {
        this.db
          .query(`UPDATE crm_webhook_endpoints SET paused_at = ?, paused_reason = 'circuit_breaker' WHERE id = ?`)
          .run(now, endpointId);
        this.raiseWebhookAlert(
          endpointId,
          'circuit_open',
          `Webhook delivery to this endpoint failed ${failureCount} times in a row, so deliveries are paused. Fix the endpoint, then resume it from the CRM webhooks panel — the first delivery after resuming is a probe.`,
          now,
        );
      }
      if (state === 'dead') {
        this.raiseWebhookAlert(
          endpointId,
          'dead_letter',
          'A webhook delivery could not be delivered and is now in the dead-letter state. Check the endpoint, then redrive the delivery from the CRM webhooks panel.',
          now,
        );
      }
    });
    tx.immediate();
    return state;
  }

  /**
   * One drain sweep: expire stale queue entries, claim due rows under a
   * lease, attempt each (re-signing per attempt), and settle the ledger.
   * Safe to run concurrently — the claim decides who attempts what.
   */
  async drainDueWebhookDeliveries(opts: WebhookDrainOptions = {}): Promise<WebhookDrainSummary> {
    return this.drainWebhookDeliveries(opts, false);
  }

  protected async drainWebhookDeliveries(opts: WebhookDrainOptions, probe: boolean): Promise<WebhookDrainSummary> {
    const clock = () => opts.now ?? Date.now();
    const random = opts.random ?? Math.random;
    const expired = this.expireStaleDeliveries(clock());
    const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);
    const summary: WebhookDrainSummary = { attempted: 0, delivered: 0, failed: 0, dead: 0, expired, skippedPaused: 0, logs: [] };
    for (let i = 0; i < limit && (opts.shouldContinue?.() ?? true); i++) {
      const now = clock();
      const row = this.claimDueDelivery(now, opts, probe);
      if (!row) break;
      const endpointId = String(row.endpoint_id);
      // The breaker may have tripped on an earlier row of this sweep.
      const ep = this.db
        .query<{ paused_at: number | null; enabled: number }, [string]>(
          `SELECT paused_at, enabled FROM crm_webhook_endpoints WHERE id = ? LIMIT 1`,
        )
        .get(endpointId);
      if (!ep || ep.enabled !== 1 || (!probe && ep.paused_at !== null)) {
        this.db
          .query(
            `UPDATE crm_webhook_deliveries SET claim_token = NULL, claim_until = NULL, attempt_count = MAX(0, attempt_count - 1), updated_at = ? WHERE id = ? AND claim_token = ?`,
          )
          .run(now, String(row.id), String(row.claim_token));
        summary.skippedPaused += 1;
        continue;
      }
      const payload = parseJsonUnknown(typeof row.payload_json === 'string' ? row.payload_json : undefined);
      const result = await deliverWebhookEvent(
        { url: String(row.ep_url) },
        String(row.ep_secret),
        String(row.event),
        isRecord(payload) ? payload : {},
        {
          fetchImpl: opts.fetchImpl,
          lookupImpl: opts.lookupImpl,
          senderImpl: opts.senderImpl,
          deliveryId: String(row.id),
          attempt: Number(row.attempt_count ?? 1),
          nowMs: now,
        },
      );
      summary.attempted += 1;
      const state = this.settleDeliveryAttempt(row, result, clock(), random, probe);
      if (!state) continue;
      if (state === 'delivered') summary.delivered += 1;
      else if (state === 'dead') summary.dead += 1;
      else summary.failed += 1;
      const log = this.getWebhookDelivery(String(row.id));
      if (log) summary.logs.push(log);
    }
    return summary;
  }
}
