import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { ContactStage } from '../domain/types';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import { validateContactCardPayload, validateLocationPayload } from '../domain/location-contact-message';
import { extractApiKeyPrefix, generateScopedApiKey, isApiScope, verifyApiKeyHash } from './api-keys';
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
  CrmTag,
  QuickReply,
  ScopedApiKeyRecord,
  WebhookAlert,
  WebhookAlertKind,
  WebhookAlertSummary,
  WebhookDeliveryLog,
  WebhookDeliveryState,
  WebhookEndpoint,
  WebhookEventName,
} from './types';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import {
  buildCatalogEnvelope,
  isCatalogEnvelope,
  isCatalogEvent,
  validateCatalogData,
  type CatalogEnvelope,
  type CatalogSource,
} from '../domain/event-catalog';
import { hashChatId, logEvent } from '../observability/safe-log';

function parseJsonUnknown(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const STAGES: readonly ContactStage[] = ['lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'];

/**
 * #502: one durable link between a WhatsApp label and a CRM tag. The names
 * are the last-synced snapshots: when both sides rename away from the
 * snapshot, the sync can tell a genuine divergence (CRM wins) from a
 * one-sided rename it should simply follow.
 */
export interface LabelLink {
  labelId: string;
  tagId: string;
  labelName: string;
  tagName: string;
  updatedAt: number;
}

export class TagRenameError extends Error {
  readonly code: 'not_found' | 'conflict' | 'invalid';
  constructor(code: 'not_found' | 'conflict' | 'invalid', message: string) {
    super(message);
    this.name = 'TagRenameError';
    this.code = code;
  }
}

/**
 * #502: every tag write the store commits, described once so the label sync
 * service can propagate CRM intent to the phone without each route,
 * automation, and MCP tool re-implementing the push.
 */
export type TagMutation =
  | { type: 'tag_created'; tag: CrmTag }
  | { type: 'tag_renamed'; tag: CrmTag; previousName: string }
  | { type: 'tag_deleted'; tagId: string; name: string; labelId?: string }
  | { type: 'contact_tag_added'; chatId: string; tag: CrmTag }
  | { type: 'contact_tag_removed'; chatId: string; tagId: string; tagName: string }
  | { type: 'contact_tags_set'; chatId: string; tags: CrmTag[]; addedTagIds: string[]; removedTagIds: string[] };

function decodeTrigger(raw: string | null | undefined): AutomationTrigger {
  const parsed = parseJsonUnknown(raw);
  if (!isRecord(parsed)) return { type: 'new_contact' };
  if ((parsed.type === 'keyword_contains' || parsed.type === 'keyword_exact') && Array.isArray(parsed.keywords)) {
    const keywords = parsed.keywords.filter((k): k is string => typeof k === 'string');
    return {
      type: parsed.type,
      keywords,
      caseSensitive: typeof parsed.caseSensitive === 'boolean' ? parsed.caseSensitive : undefined,
    };
  }
  if (parsed.type === 'regex' && typeof parsed.pattern === 'string') {
    return {
      type: 'regex',
      pattern: parsed.pattern,
      flags: typeof parsed.flags === 'string' ? parsed.flags : undefined,
    };
  }
  if (parsed.type === 'stage_changed') {
    const toStage = STAGES.find((s) => s === parsed.toStage);
    return { type: 'stage_changed', toStage };
  }
  if (parsed.type === 'interactive_selection') {
    const selectionIds = Array.isArray(parsed.selectionIds)
      ? parsed.selectionIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    return { type: 'interactive_selection', ...(selectionIds?.length ? { selectionIds } : {}) };
  }
  if (parsed.type === 'poll_vote' || parsed.type === 'poll_closed') {
    // #497: option indexes are bounded by the poll caps (max 12 options).
    const optionIndexes = Array.isArray(parsed.optionIndexes)
      ? [...new Set(parsed.optionIndexes.filter((index): index is number =>
          typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 12))]
      : undefined;
    if (parsed.type === 'poll_closed') {
      return { type: 'poll_closed', ...(optionIndexes?.length ? { optionIndexes } : {}) };
    }
    const minVotes = typeof parsed.minVotes === 'number' && Number.isInteger(parsed.minVotes) && parsed.minVotes >= 1
      ? parsed.minVotes
      : undefined;
    return {
      type: 'poll_vote',
      ...(optionIndexes?.length ? { optionIndexes } : {}),
      ...(minVotes !== undefined ? { minVotes } : {}),
    };
  }
  return { type: 'new_contact' };
}

function decodeActions(raw: string | null | undefined): AutomationAction[] {
  const parsed = parseJsonUnknown(raw);
  if (!Array.isArray(parsed)) return [];
  const out: AutomationAction[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (item.type === 'send_text' && typeof item.text === 'string') {
      out.push({ type: 'send_text', text: item.text });
    } else if (item.type === 'send_quick_reply' && typeof item.quickReplyId === 'string') {
      out.push({ type: 'send_quick_reply', quickReplyId: item.quickReplyId });
    } else if (item.type === 'send_interactive') {
      // A stored prompt that no longer validates is dropped, never sent as-is.
      const validated = validateInteractivePayload(item.interactive);
      if (validated.ok) out.push({ type: 'send_interactive', interactive: validated.value });
    } else if (item.type === 'send_poll') {
      // #497: a stored poll that no longer validates is dropped, never sent as-is.
      const validated = validatePollPayload(item.poll);
      if (validated.ok) out.push({ type: 'send_poll', poll: validated.value });
    } else if (item.type === 'send_location') {
      const validated = validateLocationPayload(item.location);
      if (validated.ok) out.push({ type: 'send_location', location: validated.value });
    } else if (item.type === 'send_contact') {
      const validated = validateContactCardPayload(item.contact);
      if (validated.ok) out.push({ type: 'send_contact', contact: validated.value });
    } else if (item.type === 'add_tag' && typeof item.tagName === 'string') {
      out.push({ type: 'add_tag', tagName: item.tagName });
    } else if (item.type === 'set_stage') {
      const stage = STAGES.find((s) => s === item.stage);
      if (stage) out.push({ type: 'set_stage', stage });
    } else if (item.type === 'set_agent_mode' && (item.mode === 'autopilot' || item.mode === 'copilot' || item.mode === 'human')) {
      out.push({ type: 'set_agent_mode', mode: item.mode });
    } else if (item.type === 'fire_webhook' && typeof item.event === 'string') {
      out.push({ type: 'fire_webhook', event: item.event });
    }
  }
  return out;
}

function decodeContactMerge(row: Record<string, unknown>): ContactMergeAudit {
  const decisions = parseJsonUnknown(typeof row.field_decisions_json === 'string' ? row.field_decisions_json : null);
  const counts = parseJsonUnknown(typeof row.counts_json === 'string' ? row.counts_json : null);
  const snapshot = parseJsonUnknown(typeof row.source_snapshot_json === 'string' ? row.source_snapshot_json : null);
  const countsRecord: Record<string, number | boolean> = {};
  if (isRecord(counts)) {
    for (const [key, value] of Object.entries(counts)) {
      if (typeof value === 'number' || typeof value === 'boolean') countsRecord[key] = value;
    }
  }
  return {
    id: String(row.id),
    survivorChatId: String(row.survivor_chat_id),
    sourceChatId: String(row.source_chat_id),
    canonicalDigits: String(row.canonical_digits),
    actor: String(row.actor),
    idempotencyKey: optStr(row.idempotency_key),
    fieldDecisions: Array.isArray(decisions) ? decisions.filter((d): d is string => typeof d === 'string') : [],
    counts: countsRecord,
    sourceSnapshot: isRecord(snapshot) ? snapshot : {},
    createdAt: Number(row.created_at),
  };
}

function decodeStringArray(raw: string | null | undefined): string[] {
  const parsed = parseJsonUnknown(raw);
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export interface WebhookDrainSummary {
  attempted: number;
  delivered: number;
  failed: number;
  dead: number;
  expired: number;
  skippedPaused: number;
  logs: WebhookDeliveryLog[];
}

export interface WebhookDrainOptions {
  now?: number;
  limit?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: WebhookDnsLookup;
  senderImpl?: GuardedSender;
  random?: () => number;
  endpointId?: string;
  deliveryIds?: readonly string[];
  shouldContinue?: () => boolean;
}

function deliveryStateOf(raw: unknown, ok: boolean): WebhookDeliveryState {
  if (raw === 'pending' || raw === 'failed' || raw === 'delivered' || raw === 'dead') return raw;
  return ok ? 'delivered' : 'dead';
}

export class CrmStore {
  /**
   * Operator-alert sink for circuit-breaker trips and dead letters.
   * The runtime wires this to its log/owner channel; alerts are always
   * persisted in `crm_webhook_alerts` whether or not a sink is set.
   */
  onWebhookAlert: ((alert: WebhookAlert) => void) | undefined;

  /**
   * #453: fired once per alert when recovery resolves it (successful
   * delivery, half-open probe, or empty-queue resume), so the owner
   * surface can clear the alert live instead of leaving a stale warning.
   */
  onWebhookAlertResolved: ((alert: WebhookAlert) => void) | undefined;

  /** #453: fired once when an operator acknowledges (mutes) an alert. */
  onWebhookAlertAcknowledged: ((alert: WebhookAlert) => void) | undefined;

  /**
   * #492 SSE parity sink: invoked once per catalog emission with the same
   * versioned envelope the outbox stores. Deferred to a microtask so an
   * emission inside a lifecycle transaction never announces before commit.
   */
  onCatalogEvent: ((envelope: CatalogEnvelope) => void) | undefined;

  /**
   * #502: sink for committed tag mutations, deferred to a microtask like
   * `onCatalogEvent` so a mutation inside a transaction never announces
   * before commit. The label sync service is the one subscriber.
   */
  onTagMutation: ((mutation: TagMutation) => void) | undefined;
  private tagMutationSuppression = 0;

  private emitTagMutation(mutation: TagMutation): void {
    if (this.tagMutationSuppression > 0 || !this.onTagMutation) return;
    const sink = this.onTagMutation;
    queueMicrotask(() => {
      try {
        sink(mutation);
      } catch (error) {
        logEvent('warn', 'tag_mutation_sink_failed', { error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /**
   * #502: run writes the label sync itself is applying (pull/push batches)
   * without re-announcing them as fresh CRM intent — the service already
   * knows, and re-pushing its own writes would loop.
   */
  withTagMutationsSuppressed<T>(fn: () => Promise<T>): Promise<T>;
  withTagMutationsSuppressed<T>(fn: () => T): T;
  withTagMutationsSuppressed<T>(fn: () => T | Promise<T>): T | Promise<T> {
    this.tagMutationSuppression += 1;
    try {
      const result = fn();
      if (result instanceof Promise) {
        return result.finally(() => { this.tagMutationSuppression -= 1; });
      }
      this.tagMutationSuppression -= 1;
      return result;
    } catch (error) {
      this.tagMutationSuppression -= 1;
      throw error;
    }
  }

  /**
   * #504 durable catalog sink: invoked synchronously inside the enqueue
   * transaction, on the same connection, so a sink that writes its own
   * outbox rows (the Chatwoot mirror) commits atomically with the webhook
   * rows — process death between emission and a microtask can no longer
   * lose the event. Sinks must be total (bounded, non-throwing writes);
   * a throwing sink is logged and never rolls back delivery bookkeeping.
   */
  onCatalogEventDurable: ((envelope: CatalogEnvelope) => void) | undefined;

  constructor(
    private readonly db: Database,
    private readonly brandId = 'default',
  ) {
    runMigrations(this.db, 'crm', [
      { version: 1, name: 'baseline', up: () => this.initSchema() },
      { version: 2, name: 'webhook-delivery-ledger', up: (database) => this.migrateWebhookLedger(database) },
      { version: 3, name: 'contact_merge_audit', up: (migrationDb) => {
        migrationDb.run(`
          CREATE TABLE IF NOT EXISTS crm_contact_merges (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            survivor_chat_id TEXT NOT NULL,
            source_chat_id TEXT NOT NULL,
            canonical_digits TEXT NOT NULL,
            actor TEXT NOT NULL,
            idempotency_key TEXT,
            field_decisions_json TEXT NOT NULL,
            counts_json TEXT NOT NULL,
            source_snapshot_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_contact_merges_key
            ON crm_contact_merges(brand_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_crm_contact_merges_pair
            ON crm_contact_merges(brand_id, source_chat_id, survivor_chat_id, created_at DESC);
        `);
      } },
      { version: 4, name: 'label-links', up: (migrationDb) => {
        migrationDb.run(`
          CREATE TABLE IF NOT EXISTS crm_label_links (
            brand_id TEXT NOT NULL,
            label_id TEXT NOT NULL,
            tag_id TEXT NOT NULL,
            label_name TEXT NOT NULL,
            tag_name TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(brand_id, label_id)
          );
          CREATE INDEX IF NOT EXISTS idx_crm_label_links_tag
            ON crm_label_links(brand_id, tag_id);
        `);
      } },
    ]);
  }

  /**
   * #453: `crm_webhook_deliveries` becomes the durable delivery ledger.
   * Legacy rows were single-shot attempts with no stored payload, so a
   * legacy success is `delivered` and a legacy failure is `dead` (it
   * cannot be redriven — the payload was never kept).
   */
  private migrateWebhookLedger(db: Database): void {
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'payload_json', 'payload_json TEXT');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'chat_id', 'chat_id TEXT');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'attempt_count', 'attempt_count INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'next_attempt_at', 'next_attempt_at INTEGER');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'state', "state TEXT NOT NULL DEFAULT 'dead'");
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'last_error', 'last_error TEXT');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'claim_token', 'claim_token TEXT');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'claim_until', 'claim_until INTEGER');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'enqueued_at', 'enqueued_at INTEGER');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'delivered_at', 'delivered_at INTEGER');
    addColumnIfMissing(db, 'crm_webhook_deliveries', 'updated_at', 'updated_at INTEGER');
    db.run(
      `UPDATE crm_webhook_deliveries
       SET state = CASE WHEN ok = 1 THEN 'delivered' ELSE 'dead' END,
           attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
           last_error = COALESCE(last_error, error),
           enqueued_at = COALESCE(enqueued_at, created_at),
           delivered_at = CASE WHEN ok = 1 THEN COALESCE(delivered_at, created_at) ELSE delivered_at END,
           updated_at = COALESCE(updated_at, created_at)`,
    );
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_crm_webhook_deliveries_due
       ON crm_webhook_deliveries(brand_id, state, next_attempt_at)`,
    );
    addColumnIfMissing(db, 'crm_webhook_endpoints', 'paused_at', 'paused_at INTEGER');
    addColumnIfMissing(db, 'crm_webhook_endpoints', 'paused_reason', 'paused_reason TEXT');
    addColumnIfMissing(db, 'crm_webhook_endpoints', 'last_success_at', 'last_success_at INTEGER');
    db.run(`
      CREATE TABLE IF NOT EXISTS crm_webhook_alerts (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        acknowledged_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_crm_webhook_alerts_ep
        ON crm_webhook_alerts(brand_id, endpoint_id, kind, resolved_at);
    `);
    addColumnIfMissing(db, 'crm_webhook_alerts', 'acknowledged_at', 'acknowledged_at INTEGER');
  }

  private initSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS crm_quick_replies (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        title TEXT NOT NULL,
        shortcut TEXT,
        content_text TEXT NOT NULL,
        category TEXT,
        usage_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_quick_replies_brand ON crm_quick_replies(brand_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS crm_tags (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#10b981',
        created_at INTEGER NOT NULL,
        UNIQUE(brand_id, name)
      );

      CREATE TABLE IF NOT EXISTS crm_contact_tags (
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        tag_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(brand_id, chat_id, tag_id)
      );
      CREATE INDEX IF NOT EXISTS idx_crm_contact_tags_tag ON crm_contact_tags(brand_id, tag_id);

      CREATE TABLE IF NOT EXISTS crm_automations (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        trigger_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        run_count INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_automations_brand ON crm_automations(brand_id, priority ASC);

      CREATE TABLE IF NOT EXISTS crm_api_keys (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        revoked_at INTEGER,
        last_used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_api_keys_brand ON crm_api_keys(brand_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_crm_api_keys_brand_prefix ON crm_api_keys(brand_id, key_prefix);

      CREATE TABLE IF NOT EXISTS crm_webhook_endpoints (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        events_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        failure_count INTEGER NOT NULL DEFAULT 0,
        last_triggered_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS crm_webhook_deliveries (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        event TEXT NOT NULL,
        status_code INTEGER,
        ok INTEGER NOT NULL,
        error TEXT,
        duration_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_webhook_deliveries_ep ON crm_webhook_deliveries(brand_id, endpoint_id, created_at DESC);
    `);
  }

  // --- Quick Replies ---

  listQuickReplies(limit = 200): QuickReply[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, number]>(
        `SELECT id, title, shortcut, content_text, category, usage_count, created_at, updated_at
         FROM crm_quick_replies WHERE brand_id = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 500));

    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      shortcut: optStr(r.shortcut),
      contentText: String(r.content_text),
      category: optStr(r.category),
      usageCount: Number(r.usage_count ?? 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  getQuickReply(id: string): QuickReply | null {
    const r = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, title, shortcut, content_text, category, usage_count, created_at, updated_at
         FROM crm_quick_replies WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, id);
    if (!r) return null;
    return {
      id: String(r.id),
      title: String(r.title),
      shortcut: optStr(r.shortcut),
      contentText: String(r.content_text),
      category: optStr(r.category),
      usageCount: Number(r.usage_count ?? 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  createQuickReply(input: {
    title: string;
    contentText: string;
    shortcut?: string;
    category?: string;
  }): QuickReply {
    const now = Date.now();
    const id = randomUUID();
    const title = input.title.trim();
    const contentText = input.contentText.trim();
    const shortcut = input.shortcut?.trim() || null;
    const category = input.category?.trim() || null;
    if (!title || !contentText) {
      throw new Error('Quick reply title and contentText are required');
    }
    this.db
      .query(
        `INSERT INTO crm_quick_replies(id, brand_id, title, shortcut, content_text, category, usage_count, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, this.brandId, title, shortcut, contentText, category, now, now);
    return {
      id,
      title,
      shortcut: shortcut ?? undefined,
      contentText,
      category: category ?? undefined,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateQuickReply(
    id: string,
    patch: { title?: string; contentText?: string; shortcut?: string | null; category?: string | null },
  ): QuickReply | null {
    const existing = this.getQuickReply(id);
    if (!existing) return null;
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    const contentText = patch.contentText !== undefined ? patch.contentText.trim() : existing.contentText;
    const shortcut = patch.shortcut === null ? undefined : (patch.shortcut?.trim() ?? existing.shortcut);
    const category = patch.category === null ? undefined : (patch.category?.trim() ?? existing.category);
    if (!title || !contentText) {
      throw new Error('Quick reply title and contentText cannot be empty');
    }
    const now = Date.now();
    this.db
      .query(
        `UPDATE crm_quick_replies SET title = ?, shortcut = ?, content_text = ?, category = ?, updated_at = ?
         WHERE brand_id = ? AND id = ?`,
      )
      .run(title, shortcut ?? null, contentText, category ?? null, now, this.brandId, id);
    return { ...existing, title, shortcut, contentText, category, updatedAt: now };
  }

  incrementQuickReplyUsage(id: string): void {
    this.db
      .query(`UPDATE crm_quick_replies SET usage_count = usage_count + 1, updated_at = ? WHERE brand_id = ? AND id = ?`)
      .run(Date.now(), this.brandId, id);
  }

  deleteQuickReply(id: string): boolean {
    const res = this.db
      .query(`DELETE FROM crm_quick_replies WHERE brand_id = ? AND id = ?`)
      .run(this.brandId, id);
    return res.changes > 0;
  }

  // --- Tags & Contact Tagging ---

  listTags(limit = 200): CrmTag[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, number]>(
        `SELECT id, name, color, created_at FROM crm_tags WHERE brand_id = ? ORDER BY name ASC LIMIT ?`,
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 500));
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      color: String(r.color),
      createdAt: Number(r.created_at),
    }));
  }

  findOrCreateTag(name: string, color = '#10b981'): CrmTag {
    const clean = name.trim();
    if (!clean) throw new Error('Tag name is required');
    const existing = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, name, color, created_at FROM crm_tags WHERE brand_id = ? AND lower(name) = lower(?) LIMIT 1`,
      )
      .get(this.brandId, clean);
    if (existing) {
      return {
        id: String(existing.id),
        name: String(existing.name),
        color: String(existing.color),
        createdAt: Number(existing.created_at),
      };
    }
    const id = randomUUID();
    const now = Date.now();
    this.db
      .query(`INSERT INTO crm_tags(id, brand_id, name, color, created_at) VALUES(?, ?, ?, ?, ?)`)
      .run(id, this.brandId, clean, color, now);
    const created = { id, name: clean, color, createdAt: now };
    this.emitTagMutation({ type: 'tag_created', tag: created });
    return created;
  }

  /**
   * #502: rename a tag in place (associations keep the tag id). A rename
   * onto another tag's name is a conflict, never a silent merge — merging
   * is the contact-merge flow's job, with its own audit.
   */
  renameTag(id: string, newName: string): { tag: CrmTag; previousName: string } {
    const clean = newName.trim();
    if (!clean) throw new TagRenameError('invalid', 'Tag name is required');
    const existing = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT id, name, color, created_at FROM crm_tags WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, id);
    if (!existing) throw new TagRenameError('not_found', 'Tag not found');
    const previousName = String(existing.name);
    if (previousName !== clean) {
      const collision = this.db
        .query<Record<string, unknown>, [string, string, string]>(
          `SELECT id FROM crm_tags WHERE brand_id = ? AND lower(name) = lower(?) AND id <> ? LIMIT 1`,
        )
        .get(this.brandId, clean, id);
      if (collision) throw new TagRenameError('conflict', `A tag named "${clean}" already exists`);
      this.db
        .query(`UPDATE crm_tags SET name = ? WHERE brand_id = ? AND id = ?`)
        .run(clean, this.brandId, id);
    }
    const tag: CrmTag = {
      id: String(existing.id),
      name: clean,
      color: String(existing.color),
      createdAt: Number(existing.created_at),
    };
    if (previousName !== clean) this.emitTagMutation({ type: 'tag_renamed', tag, previousName });
    return { tag, previousName };
  }

  deleteTag(id: string): boolean {
    const existing = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT name FROM crm_tags WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, id);
    // Captured before the link row goes: the mutation carries it so the
    // label sync can delete the phone label after the link is gone.
    const link = this.getLabelLinkByTag(id);
    const tx = this.db.transaction(() => {
      this.db.query(`DELETE FROM crm_contact_tags WHERE brand_id = ? AND tag_id = ?`).run(this.brandId, id);
      this.db.query(`DELETE FROM crm_label_links WHERE brand_id = ? AND tag_id = ?`).run(this.brandId, id);
      const res = this.db.query(`DELETE FROM crm_tags WHERE brand_id = ? AND id = ?`).run(this.brandId, id);
      return res.changes > 0;
    });
    const deleted = tx();
    if (deleted && existing) {
      this.emitTagMutation({
        type: 'tag_deleted',
        tagId: id,
        name: String(existing.name),
        ...(link ? { labelId: link.labelId } : {}),
      });
    }
    return deleted;
  }

  getContactTags(chatId: string): CrmTag[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT t.id, t.name, t.color, t.created_at
         FROM crm_tags t
         INNER JOIN crm_contact_tags ct ON ct.tag_id = t.id AND ct.brand_id = t.brand_id
         WHERE ct.brand_id = ? AND ct.chat_id = ?
         ORDER BY t.name ASC`,
      )
      .all(this.brandId, chatId);
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      color: String(r.color),
      createdAt: Number(r.created_at),
    }));
  }

  /** #585: tag names for one page of chats, without scanning every contact. */
  listContactTagNamesForChats(chatIds: readonly string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (chatIds.length === 0) return map;
    const placeholders = chatIds.map(() => '?').join(', ');
    const rows = this.db
      .query<Record<string, unknown>, [string, ...string[]]>(
        `SELECT ct.chat_id, t.name
         FROM crm_contact_tags ct
         INNER JOIN crm_tags t ON t.id = ct.tag_id AND t.brand_id = ct.brand_id
         WHERE ct.brand_id = ? AND ct.chat_id IN (${placeholders})
         ORDER BY t.name ASC`,
      )
      .all(this.brandId, ...chatIds);
    for (const r of rows) {
      const chatId = String(r.chat_id);
      const list = map.get(chatId) ?? [];
      list.push(String(r.name));
      map.set(chatId, list);
    }
    return map;
  }

  listAllContactTagNames(): Map<string, string[]> {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT ct.chat_id, t.name
         FROM crm_contact_tags ct
         INNER JOIN crm_tags t ON t.id = ct.tag_id AND t.brand_id = ct.brand_id
         WHERE ct.brand_id = ?
         ORDER BY t.name ASC
         LIMIT 5000`,
      )
      .all(this.brandId);
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const chatId = String(r.chat_id);
      const list = map.get(chatId) ?? [];
      list.push(String(r.name));
      map.set(chatId, list);
    }
    return map;
  }

  addTagToContact(chatId: string, tagName: string, color?: string): CrmTag {
    const tag = this.findOrCreateTag(tagName, color);
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO crm_contact_tags(brand_id, chat_id, tag_id, created_at) VALUES(?, ?, ?, ?)`,
      )
      .run(this.brandId, chatId, tag.id, Date.now());
    if (res.changes > 0) this.emitTagMutation({ type: 'contact_tag_added', chatId, tag });
    return tag;
  }

  setContactTags(chatId: string, tagNames: readonly string[]): CrmTag[] {
    const before = this.getContactTags(chatId);
    // The set announces itself once, with the exact diff; the per-add
    // emissions inside would re-announce tags the contact already had.
    const result: CrmTag[] = this.withTagMutationsSuppressed(() => {
      const tx = this.db.transaction(() => {
        this.db.query(`DELETE FROM crm_contact_tags WHERE brand_id = ? AND chat_id = ?`).run(this.brandId, chatId);
        const tags: CrmTag[] = [];
        for (const name of tagNames) {
          const clean = name.trim();
          if (!clean) continue;
          tags.push(this.addTagToContact(chatId, clean));
        }
        return tags;
      });
      return tx();
    });
    const beforeIds = new Set(before.map((tag) => tag.id));
    const keptIds = new Set(result.map((tag) => tag.id));
    const addedTagIds = result.filter((tag) => !beforeIds.has(tag.id)).map((tag) => tag.id);
    const removedTagIds = before.filter((tag) => !keptIds.has(tag.id)).map((tag) => tag.id);
    this.emitTagMutation({ type: 'contact_tags_set', chatId, tags: result, addedTagIds, removedTagIds });
    return result;
  }

  removeTagFromContact(chatId: string, tagId: string): boolean {
    const existing = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT name FROM crm_tags WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, tagId);
    const res = this.db
      .query(`DELETE FROM crm_contact_tags WHERE brand_id = ? AND chat_id = ? AND tag_id = ?`)
      .run(this.brandId, chatId, tagId);
    if (res.changes > 0) {
      this.emitTagMutation({
        type: 'contact_tag_removed',
        chatId,
        tagId,
        tagName: existing ? String(existing.name) : '',
      });
    }
    return res.changes > 0;
  }

  listChatIdsByTag(tagNameOrId: string): string[] {
    const rows = this.db
      .query<{ chat_id: string }, [string, string, string]>(
        `SELECT DISTINCT ct.chat_id
         FROM crm_contact_tags ct
         INNER JOIN crm_tags t ON t.id = ct.tag_id AND t.brand_id = ct.brand_id
         WHERE ct.brand_id = ? AND (t.id = ? OR lower(t.name) = lower(?))
         LIMIT 500`,
      )
      .all(this.brandId, tagNameOrId, tagNameOrId);
    return rows.map((r) => r.chat_id);
  }

  // --- WhatsApp label links (#502) ---

  listLabelLinks(): LabelLink[] {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT label_id, tag_id, label_name, tag_name, updated_at FROM crm_label_links
         WHERE brand_id = ? ORDER BY label_id ASC LIMIT 500`,
      )
      .all(this.brandId);
    return rows.map((r) => ({
      labelId: String(r.label_id),
      tagId: String(r.tag_id),
      labelName: String(r.label_name),
      tagName: String(r.tag_name),
      updatedAt: Number(r.updated_at),
    }));
  }

  getLabelLinkByLabel(labelId: string): LabelLink | undefined {
    return this.listLabelLinks().find((link) => link.labelId === labelId);
  }

  getLabelLinkByTag(tagId: string): LabelLink | undefined {
    return this.listLabelLinks().find((link) => link.tagId === tagId);
  }

  upsertLabelLink(link: { labelId: string; tagId: string; labelName: string; tagName: string }): LabelLink {
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO crm_label_links(brand_id, label_id, tag_id, label_name, tag_name, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(brand_id, label_id) DO UPDATE SET
           tag_id = excluded.tag_id, label_name = excluded.label_name,
           tag_name = excluded.tag_name, updated_at = excluded.updated_at`,
      )
      .run(this.brandId, link.labelId, link.tagId, link.labelName, link.tagName, now);
    return { ...link, updatedAt: now };
  }

  deleteLabelLink(labelId: string): boolean {
    const res = this.db
      .query(`DELETE FROM crm_label_links WHERE brand_id = ? AND label_id = ?`)
      .run(this.brandId, labelId);
    return res.changes > 0;
  }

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

  // --- Outbound Webhooks ---

  private endpointFromRow(r: Record<string, unknown>): WebhookEndpoint {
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

  private deliveryFromRow(r: Record<string, unknown>): WebhookDeliveryLog {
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

  private static readonly DELIVERY_COLUMNS =
    'id, endpoint_id, event, status_code, ok, error, duration_ms, created_at, payload_json, attempt_count, next_attempt_at, state, last_error, delivered_at, updated_at';

  listWebhookDeliveries(endpointId: string, limit = 30): WebhookDeliveryLog[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT ${CrmStore.DELIVERY_COLUMNS}
         FROM crm_webhook_deliveries WHERE brand_id = ? AND endpoint_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(this.brandId, endpointId, Math.min(Math.max(1, limit), 100));
    return rows.map((r) => this.deliveryFromRow(r));
  }

  getWebhookDelivery(deliveryId: string): WebhookDeliveryLog | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT ${CrmStore.DELIVERY_COLUMNS} FROM crm_webhook_deliveries WHERE brand_id = ? AND id = ? LIMIT 1`,
      )
      .get(this.brandId, deliveryId);
    return row ? this.deliveryFromRow(row) : null;
  }

  private alertFromRow(r: Record<string, unknown>): WebhookAlert {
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

  private raiseWebhookAlert(endpointId: string, kind: WebhookAlertKind, message: string, now: number): void {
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

  private resolveWebhookAlerts(endpointId: string, now: number): void {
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

  private expireStaleDeliveries(now: number): number {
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
  private claimDueDelivery(now: number, opts: WebhookDrainOptions, probe: boolean): Record<string, unknown> | null {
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
        `SELECT d.${CrmStore.DELIVERY_COLUMNS.split(', ').join(', d.')}, d.claim_token, e.url AS ep_url, e.secret AS ep_secret
         FROM crm_webhook_deliveries d
         JOIN crm_webhook_endpoints e ON e.id = d.endpoint_id AND e.brand_id = d.brand_id
         WHERE d.brand_id = ? AND d.claim_token = ? ORDER BY d.next_attempt_at ASC`,
      )
      .get(this.brandId, token);
  }

  private settleDeliveryAttempt(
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

  private async drainWebhookDeliveries(opts: WebhookDrainOptions, probe: boolean): Promise<WebhookDrainSummary> {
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
}
