import { randomUUID } from 'node:crypto';
import type { ContactStage } from '../domain/types';
import {
  extractApiKeyPrefix,
  generateScopedApiKey,
  isApiScope,
  verifyApiKeyHash,
} from './api-keys';
import {
  type WebhookDnsLookup,
} from './webhook-dispatcher';
import type { GuardedSender } from '../security/ssrf-guard';
import type {
  ApiScope,
  AutomationAction,
  ContactMergeAudit,
  AutomationRule,
  AutomationTrigger,
  CrmOverview,
  ScopedApiKeyRecord,
  WebhookDeliveryLog,
  WebhookEndpoint,
} from './types';
import {
  type CatalogSource,
} from '../domain/event-catalog';
import {
  type WebhookDrainOptions,
  decodeActions,
  decodeContactMerge,
  decodeStringArray,
  decodeTrigger,
} from './crm-store-rows';
export { TagRenameError } from './crm-store-rows';
export type {
  LabelLink,
  TagMutation,
  WebhookDrainOptions,
  WebhookDrainSummary,
} from './crm-store-rows';
import { CrmStoreWebhooks } from './crm-store-webhooks';

/** The CRM store: automations, scoped API keys, webhook redrive and resume, the contact merge audit and the overview. */
export class CrmStore extends CrmStoreWebhooks {
  // --- Automations ---

  listAutomations(limit = 200): AutomationRule[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, number]>(
        `SELECT id, name, enabled, priority, trigger_json, actions_json, run_count, last_run_at, created_at, updated_at
         FROM crm_automations WHERE brand_id = ? ORDER BY priority ASC, created_at DESC LIMIT ?`,
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 500));
    return rows.map((r) => this.decodeAutomationRow(r));
  }

  private decodeAutomationRow(r: Record<string, unknown>): AutomationRule {
    return {
      id: String(r.id),
      name: String(r.name),
      enabled: Number(r.enabled) === 1,
      priority: Number(r.priority ?? 100),
      trigger: decodeTrigger(String(r.trigger_json)),
      actions: decodeActions(String(r.actions_json)),
      runCount: Number(r.run_count ?? 0),
      lastRunAt: r.last_run_at !== null && r.last_run_at !== undefined ? Number(r.last_run_at) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  getAutomation(id: string): AutomationRule | null {
    const r = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, name, enabled, priority, trigger_json, actions_json, run_count, last_run_at, created_at, updated_at
         FROM crm_automations WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, id);
    return r ? this.decodeAutomationRow(r) : null;
  }

  createAutomation(input: {
    name: string;
    enabled?: boolean;
    priority?: number;
    trigger: AutomationTrigger;
    actions: AutomationAction[];
  }): AutomationRule {
    const name = input.name.trim();
    if (!name) throw new Error('Automation name is required');
    if (!Array.isArray(input.actions) || input.actions.length === 0) {
      throw new Error('Automation must define at least one action');
    }
    const id = randomUUID();
    const now = Date.now();
    const enabled = input.enabled ?? true;
    const priority = input.priority ?? 100;
    this.db
      .query(
        `INSERT INTO crm_automations(id, brand_id, name, enabled, priority, trigger_json, actions_json, run_count, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        this.brandId,
        name,
        enabled ? 1 : 0,
        priority,
        JSON.stringify(input.trigger),
        JSON.stringify(input.actions),
        now,
        now,
      );
    return {
      id,
      name,
      enabled,
      priority,
      trigger: input.trigger,
      actions: input.actions,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateAutomation(
    id: string,
    patch: {
      name?: string;
      enabled?: boolean;
      priority?: number;
      trigger?: AutomationTrigger;
      actions?: AutomationAction[];
    },
  ): AutomationRule | null {
    const existing = this.getAutomation(id);
    if (!existing) return null;
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!name) throw new Error('Automation name cannot be empty');
    const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const priority = patch.priority !== undefined ? patch.priority : existing.priority;
    const trigger = patch.trigger !== undefined ? patch.trigger : existing.trigger;
    const actions = patch.actions !== undefined ? patch.actions : existing.actions;
    if (!Array.isArray(actions) || actions.length === 0) {
      throw new Error('Automation must define at least one action');
    }
    const now = Date.now();
    this.db
      .query(
        `UPDATE crm_automations SET name = ?, enabled = ?, priority = ?, trigger_json = ?, actions_json = ?, updated_at = ?
         WHERE brand_id = ? AND id = ?`,
      )
      .run(name, enabled ? 1 : 0, priority, JSON.stringify(trigger), JSON.stringify(actions), now, this.brandId, id);
    return { ...existing, name, enabled, priority, trigger, actions, updatedAt: now };
  }

  recordAutomationRun(id: string): void {
    const now = Date.now();
    this.db
      .query(`UPDATE crm_automations SET run_count = run_count + 1, last_run_at = ? WHERE brand_id = ? AND id = ?`)
      .run(now, this.brandId, id);
  }

  deleteAutomation(id: string): boolean {
    const res = this.db
      .query(`DELETE FROM crm_automations WHERE brand_id = ? AND id = ?`)
      .run(this.brandId, id);
    return res.changes > 0;
  }

  // --- Scoped API Keys ---

  listApiKeys(): ScopedApiKeyRecord[] {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT id, name, key_prefix, scopes_json, revoked_at, last_used_at, created_at
         FROM crm_api_keys WHERE brand_id = ? ORDER BY created_at DESC LIMIT 200`,
      )
      .all(this.brandId);
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      keyPrefix: String(r.key_prefix),
      scopes: decodeStringArray(String(r.scopes_json)).filter(isApiScope),
      revokedAt: r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : undefined,
      lastUsedAt: r.last_used_at !== null && r.last_used_at !== undefined ? Number(r.last_used_at) : undefined,
      createdAt: Number(r.created_at),
    }));
  }

  createApiKey(name: string, scopes: ApiScope[]): { record: ScopedApiKeyRecord; plaintextKey: string } {
    const clean = name.trim();
    if (!clean) throw new Error('API key name is required');
    const generated = generateScopedApiKey();
    const id = randomUUID();
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO crm_api_keys(id, brand_id, name, key_prefix, key_hash, scopes_json, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, this.brandId, clean, generated.prefix, generated.hash, JSON.stringify(scopes), now);
    return {
      record: {
        id,
        name: clean,
        keyPrefix: generated.prefix,
        scopes,
        createdAt: now,
      },
      plaintextKey: generated.plaintext,
    };
  }

  verifyApiKey(plaintext: string): ScopedApiKeyRecord | null {
    const prefix = extractApiKeyPrefix(plaintext);
    if (!prefix) return null;
    const rows = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, name, key_prefix, key_hash, scopes_json, revoked_at, last_used_at, created_at
         FROM crm_api_keys WHERE brand_id = ? AND key_prefix = ? AND revoked_at IS NULL LIMIT 20`,
      )
      .all(this.brandId, prefix);
    const matched = rows.find((row) => verifyApiKeyHash(plaintext, String(row.key_hash)));
    if (!matched) return null;
    const now = Date.now();
    this.db.query(`UPDATE crm_api_keys SET last_used_at = ? WHERE id = ?`).run(now, String(matched.id));
    return {
      id: String(matched.id),
      name: String(matched.name),
      keyPrefix: String(matched.key_prefix),
      scopes: decodeStringArray(String(matched.scopes_json)).filter(isApiScope),
      lastUsedAt: now,
      createdAt: Number(matched.created_at),
    };
  }

  revokeApiKey(id: string): boolean {
    const res = this.db
      .query(`UPDATE crm_api_keys SET revoked_at = ? WHERE brand_id = ? AND id = ? AND revoked_at IS NULL`)
      .run(Date.now(), this.brandId, id);
    return res.changes > 0;
  }

  // --- CRM Overview ---

  // --- Contact merge audit (#414) ---

  recordContactMerge(input: {
    survivorChatId: string;
    sourceChatId: string;
    canonicalDigits: string;
    actor: string;
    idempotencyKey?: string;
    fieldDecisions: string[];
    counts: Record<string, number | boolean>;
    sourceSnapshot: Record<string, unknown>;
  }): ContactMergeAudit {
    if (input.idempotencyKey) {
      const existing = this.findContactMergeByKey(input.idempotencyKey);
      if (existing) return existing;
    }
    const audit: ContactMergeAudit = {
      id: randomUUID(),
      survivorChatId: input.survivorChatId,
      sourceChatId: input.sourceChatId,
      canonicalDigits: input.canonicalDigits,
      actor: input.actor,
      idempotencyKey: input.idempotencyKey,
      fieldDecisions: input.fieldDecisions,
      counts: input.counts,
      sourceSnapshot: input.sourceSnapshot,
      createdAt: Date.now(),
    };
    this.db.query(`
      INSERT INTO crm_contact_merges
        (id, brand_id, survivor_chat_id, source_chat_id, canonical_digits, actor,
         idempotency_key, field_decisions_json, counts_json, source_snapshot_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      audit.id, this.brandId, audit.survivorChatId, audit.sourceChatId, audit.canonicalDigits,
      audit.actor, audit.idempotencyKey ?? null, JSON.stringify(audit.fieldDecisions),
      JSON.stringify(audit.counts), JSON.stringify(audit.sourceSnapshot), audit.createdAt,
    );
    return audit;
  }

  findContactMergeByKey(idempotencyKey: string): ContactMergeAudit | null {
    const row = this.db.query<Record<string, unknown>, [string, string]>(
      'SELECT * FROM crm_contact_merges WHERE brand_id = ? AND idempotency_key = ? LIMIT 1',
    ).get(this.brandId, idempotencyKey);
    return row ? decodeContactMerge(row) : null;
  }

  findContactMerge(sourceChatId: string, survivorChatId: string): ContactMergeAudit | null {
    const row = this.db.query<Record<string, unknown>, [string, string, string]>(
      `SELECT * FROM crm_contact_merges WHERE brand_id = ? AND source_chat_id = ? AND survivor_chat_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    ).get(this.brandId, sourceChatId, survivorChatId);
    return row ? decodeContactMerge(row) : null;
  }

  listContactMerges(limit = 100): ContactMergeAudit[] {
    const rows = this.db.query<Record<string, unknown>, [string, number]>(
      'SELECT * FROM crm_contact_merges WHERE brand_id = ? ORDER BY created_at DESC LIMIT ?',
    ).all(this.brandId, Math.min(Math.max(1, limit), 500));
    return rows.map(decodeContactMerge);
  }

  getOverview(dossiers: readonly { stage: ContactStage }[]): CrmOverview {
    const stageCounts: Record<ContactStage, number> = {
      lead: 0,
      qualified: 0,
      negotiation: 0,
      customer: 0,
      vip: 0,
      archived: 0,
    };
    for (const d of dossiers) {
      stageCounts[d.stage] = (stageCounts[d.stage] ?? 0) + 1;
    }

    const countScalar = (sql: string, ...params: string[]): number => {
      const row = this.db.query<{ c: number }, string[]>(sql).get(...params);
      return row?.c ?? 0;
    };

    const totalTags = countScalar(`SELECT COUNT(*) AS c FROM crm_tags WHERE brand_id = ?`, this.brandId);
    const totalQuickReplies = countScalar(`SELECT COUNT(*) AS c FROM crm_quick_replies WHERE brand_id = ?`, this.brandId);
    const activeAutomations = countScalar(
      `SELECT COUNT(*) AS c FROM crm_automations WHERE brand_id = ? AND enabled = 1`,
      this.brandId,
    );
    const totalAutomationRuns = countScalar(
      `SELECT COALESCE(SUM(run_count), 0) AS c FROM crm_automations WHERE brand_id = ?`,
      this.brandId,
    );
    const activeApiKeys = countScalar(
      `SELECT COUNT(*) AS c FROM crm_api_keys WHERE brand_id = ? AND revoked_at IS NULL`,
      this.brandId,
    );
    const activeWebhooks = countScalar(
      `SELECT COUNT(*) AS c FROM crm_webhook_endpoints WHERE brand_id = ? AND enabled = 1`,
      this.brandId,
    );
    const totalDeliv = countScalar(
      `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE brand_id = ?`,
      this.brandId,
    );
    const okDeliv = countScalar(
      `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE brand_id = ? AND state = 'delivered'`,
      this.brandId,
    );
    const deadDeliv = countScalar(
      `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE brand_id = ? AND state = 'dead'`,
      this.brandId,
    );
    const pendingDeliv = countScalar(
      `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE brand_id = ? AND state IN ('pending', 'failed')`,
      this.brandId,
    );

    return {
      totalContacts: dossiers.length,
      stageCounts,
      totalTags,
      totalQuickReplies,
      activeAutomations,
      totalAutomationRuns,
      activeApiKeys,
      activeWebhooks,
      activeWebhookAlerts: this.webhookAlertSummary().active,
      recentDeliveries: {
        total: totalDeliv,
        succeeded: okDeliv,
        failed: deadDeliv,
        pending: pendingDeliv,
        dead: deadDeliv,
      },
    };
  }

  /**
   * Start a fresh attempt chain for a dead/failed delivery under the
   * same delivery id (receivers dedupe on it). Returns null when the
   * delivery is unknown, already delivered, or has no stored payload
   * (legacy rows).
   */
  redriveWebhookDelivery(deliveryId: string, { now = Date.now() }: { now?: number } = {}): WebhookDeliveryLog | null {
    const res = this.db
      .query(
        `UPDATE crm_webhook_deliveries
         SET state = 'pending', ok = 0, status_code = NULL, error = NULL, duration_ms = 0,
             attempt_count = 0, next_attempt_at = ?, claim_token = NULL, claim_until = NULL,
             enqueued_at = ?, delivered_at = NULL, updated_at = ?
         WHERE brand_id = ? AND id = ? AND state IN ('dead', 'failed') AND payload_json IS NOT NULL
           AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(now, now, now, this.brandId, deliveryId, now);
    if (res.changes === 0) return null;
    return this.getWebhookDelivery(deliveryId);
  }

  /**
   * Re-enable a paused/disabled endpoint with a half-open probe: the
   * oldest due delivery is attempted at once. Probe success closes the
   * breaker (failure count reset, alerts resolved); probe failure
   * re-pauses immediately via the breaker. With nothing due, the
   * operator's resume closes the breaker directly.
   */
  async resumeWebhookEndpoint(
    id: string,
    opts: WebhookDrainOptions = {},
  ): Promise<{ endpoint: WebhookEndpoint; probe?: WebhookDeliveryLog } | null> {
    const now = opts.now ?? Date.now();
    const enabled = this.db
      .query<{ paused_at: number | null }, [string, string]>(
        `UPDATE crm_webhook_endpoints SET enabled = 1 WHERE brand_id = ? AND id = ? RETURNING paused_at`,
      )
      .get(this.brandId, id);
    if (!enabled) return null;
    const summary = await this.drainWebhookDeliveries({ ...opts, endpointId: id, limit: 1 }, enabled.paused_at !== null);
    const probe = summary.logs[0];
    if (!probe) {
      const empty = this.db.query(
        `UPDATE crm_webhook_endpoints SET failure_count = 0, paused_at = NULL, paused_reason = NULL
         WHERE brand_id = ? AND id = ? AND enabled = 1 AND NOT EXISTS (
           SELECT 1 FROM crm_webhook_deliveries
           WHERE brand_id = ? AND endpoint_id = ? AND state IN ('pending', 'failed')
         )`,
      ).run(this.brandId, id, this.brandId, id);
      if (empty.changes > 0) this.resolveWebhookAlerts(id, now);
    }
    const endpoint = this.getWebhook(id);
    return endpoint ? { endpoint, probe } : null;
  }

  async setWebhookEnabled(
    id: string,
    enabled: boolean,
    opts: WebhookDrainOptions = {},
  ): Promise<{ endpoint: WebhookEndpoint; probe?: WebhookDeliveryLog } | null> {
    if (enabled) return this.resumeWebhookEndpoint(id, opts);
    const res = this.db
      .query(`UPDATE crm_webhook_endpoints SET enabled = 0 WHERE brand_id = ? AND id = ?`)
      .run(this.brandId, id);
    if (res.changes === 0) return null;
    const endpoint = this.getWebhook(id);
    return endpoint ? { endpoint } : null;
  }

  /**
   * Enqueue durably, then attempt the new rows immediately. Callers keep
   * the old fire-and-forget shape, but the event now survives a crash
   * between the triggering action and the network call.
   */
  async dispatchWebhookEvent(
    event: string,
    payload: Record<string, unknown>,
    { endpointId, fetchImpl, lookupImpl, senderImpl, now, random, source }: { endpointId?: string; fetchImpl?: typeof fetch; lookupImpl?: WebhookDnsLookup; senderImpl?: GuardedSender; now?: number; random?: () => number; source?: CatalogSource } = {},
  ): Promise<WebhookDeliveryLog[]> {
    const queued = this.enqueueWebhookEvent(event, payload, { endpointId, now, source });
    if (queued.length === 0) return [];
    await this.drainDueWebhookDeliveries({
      now,
      fetchImpl,
      lookupImpl,
      senderImpl,
      random,
      deliveryIds: queued.map((q) => q.id),
      limit: queued.length,
    });
    return queued
      .map((q) => this.getWebhookDelivery(q.id))
      .filter((log): log is WebhookDeliveryLog => log !== null);
  }
}
