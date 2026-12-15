import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { ContactStage } from '../domain/types';
import { extractApiKeyPrefix, generateScopedApiKey, isApiScope, verifyApiKeyHash } from './api-keys';
import { deliverWebhookEvent, generateWebhookSecret, isWebhookEvent } from './webhook-dispatcher';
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
  WebhookDeliveryLog,
  WebhookEndpoint,
  WebhookEventName,
} from './types';
import { runMigrations } from '../persistence/sqlite/migrations';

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

export class CrmStore {
  constructor(
    private readonly db: Database,
    private readonly brandId = 'default',
  ) {
    runMigrations(this.db, 'crm', [
      { version: 1, name: 'baseline', up: () => this.initSchema() },
      { version: 2, name: 'contact_merge_audit', up: (migrationDb) => {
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
    ]);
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
    return { id, name: clean, color, createdAt: now };
  }

  deleteTag(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.query(`DELETE FROM crm_contact_tags WHERE brand_id = ? AND tag_id = ?`).run(this.brandId, id);
      const res = this.db.query(`DELETE FROM crm_tags WHERE brand_id = ? AND id = ?`).run(this.brandId, id);
      return res.changes > 0;
    });
    return tx();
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
    this.db
      .query(
        `INSERT OR IGNORE INTO crm_contact_tags(brand_id, chat_id, tag_id, created_at) VALUES(?, ?, ?, ?)`,
      )
      .run(this.brandId, chatId, tag.id, Date.now());
    return tag;
  }

  setContactTags(chatId: string, tagNames: readonly string[]): CrmTag[] {
    const tx = this.db.transaction(() => {
      this.db.query(`DELETE FROM crm_contact_tags WHERE brand_id = ? AND chat_id = ?`).run(this.brandId, chatId);
      const result: CrmTag[] = [];
      for (const name of tagNames) {
        const clean = name.trim();
        if (!clean) continue;
        result.push(this.addTagToContact(chatId, clean));
      }
      return result;
    });
    return tx();
  }

  removeTagFromContact(chatId: string, tagId: string): boolean {
    const res = this.db
      .query(`DELETE FROM crm_contact_tags WHERE brand_id = ? AND chat_id = ? AND tag_id = ?`)
      .run(this.brandId, chatId, tagId);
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

  listWebhooks(): WebhookEndpoint[] {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT id, url, events_json, enabled, failure_count, last_triggered_at, created_at
         FROM crm_webhook_endpoints WHERE brand_id = ? ORDER BY created_at DESC LIMIT 100`,
      )
      .all(this.brandId);
    return rows.map((r) => ({
      id: String(r.id),
      url: String(r.url),
      events: decodeStringArray(String(r.events_json)).filter(isWebhookEvent),
      enabled: Number(r.enabled) === 1,
      failureCount: Number(r.failure_count ?? 0),
      lastTriggeredAt: r.last_triggered_at !== null && r.last_triggered_at !== undefined ? Number(r.last_triggered_at) : undefined,
      createdAt: Number(r.created_at),
    }));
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
        createdAt: now,
      },
      secret,
    };
  }

  deleteWebhook(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.query(`DELETE FROM crm_webhook_deliveries WHERE brand_id = ? AND endpoint_id = ?`).run(this.brandId, id);
      const res = this.db.query(`DELETE FROM crm_webhook_endpoints WHERE brand_id = ? AND id = ?`).run(this.brandId, id);
      return res.changes > 0;
    });
    return tx();
  }

  listWebhookDeliveries(endpointId: string, limit = 30): WebhookDeliveryLog[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT id, endpoint_id, event, status_code, ok, error, duration_ms, created_at
         FROM crm_webhook_deliveries WHERE brand_id = ? AND endpoint_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(this.brandId, endpointId, Math.min(Math.max(1, limit), 100));
    return rows.map((r) => ({
      id: String(r.id),
      endpointId: String(r.endpoint_id),
      event: String(r.event),
      statusCode: r.status_code !== null && r.status_code !== undefined ? Number(r.status_code) : undefined,
      ok: Number(r.ok) === 1,
      error: optStr(r.error),
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: Number(r.created_at),
    }));
  }

  async dispatchWebhookEvent(
    event: string,
    payload: Record<string, unknown>,
    { endpointId, fetchImpl }: { endpointId?: string; fetchImpl?: typeof fetch } = {},
  ): Promise<WebhookDeliveryLog[]> {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT id, url, secret, events_json FROM crm_webhook_endpoints WHERE brand_id = ? AND enabled = 1 LIMIT 50`,
      )
      .all(this.brandId);

    const logs: WebhookDeliveryLog[] = [];
    for (const r of rows) {
      const id = String(r.id);
      if (endpointId && id !== endpointId) continue;
      const events = decodeStringArray(String(r.events_json));
      if (!endpointId && !events.includes(event)) continue;

      const result = await deliverWebhookEvent(
        { url: String(r.url) },
        String(r.secret),
        event,
        payload,
        fetchImpl,
      );
      const now = Date.now();
      const logId = randomUUID();
      this.db
        .query(
          `INSERT INTO crm_webhook_deliveries(id, brand_id, endpoint_id, event, status_code, ok, error, duration_ms, created_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          logId,
          this.brandId,
          id,
          event,
          result.statusCode ?? null,
          result.ok ? 1 : 0,
          result.error ?? null,
          result.durationMs,
          now,
        );
      this.db
        .query(
          `UPDATE crm_webhook_endpoints
           SET last_triggered_at = ?, failure_count = CASE WHEN ? = 1 THEN 0 ELSE failure_count + 1 END
           WHERE id = ?`,
        )
        .run(now, result.ok ? 1 : 0, id);

      logs.push({
        id: logId,
        endpointId: id,
        event,
        statusCode: result.statusCode,
        ok: result.ok,
        error: result.error,
        durationMs: result.durationMs,
        createdAt: now,
      });
    }
    return logs;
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
      `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE brand_id = ? AND ok = 1`,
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
      recentDeliveries: {
        total: totalDeliv,
        succeeded: okDeliv,
        failed: Math.max(0, totalDeliv - okDeliv),
      },
    };
  }
}
