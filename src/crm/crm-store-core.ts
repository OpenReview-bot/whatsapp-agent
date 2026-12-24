import type { Database } from 'bun:sqlite';
import { migrateCrmSchema } from './crm-schema';
import { randomUUID } from 'node:crypto';
import type {
  CrmTag,
  QuickReply,
  WebhookAlert,
} from './types';
import {
  type CatalogEnvelope,
} from '../domain/event-catalog';
import { logEvent } from '../observability/safe-log';
import {
  type LabelLink,
  type TagMutation,
  TagRenameError,
  optStr,
} from './crm-store-rows';

/** The CRM store's database, alert and tag sinks, quick replies, tags and WhatsApp label links. */
export class CrmStoreCore {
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
  protected tagMutationSuppression = 0;

  protected emitTagMutation(mutation: TagMutation): void {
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
    protected readonly db: Database,
    protected readonly brandId = 'default',
  ) {
    migrateCrmSchema(this.db);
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
}
