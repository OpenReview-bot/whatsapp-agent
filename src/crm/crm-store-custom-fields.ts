import { randomUUID } from 'node:crypto';
import { CrmStoreCore } from './crm-store-core';
import {
  CustomFieldError,
  isCustomFieldType,
  MAX_ACTIVE_CUSTOM_FIELDS,
  normalizeCustomFieldDefinition,
  normalizeCustomFieldPatch,
  validateCustomFieldValue,
  type ContactCustomFieldValue,
  type CustomFieldChangeEvent,
  type CustomFieldDefinition,
  type CustomFieldDefinitionInput,
  type CustomFieldValue,
} from './custom-fields';

/**
 * #924 custom-field persistence, layered between CrmStoreCore and the
 * webhook store. Definitions archive, never delete; every value change
 * writes a before/after timeline event in the same transaction. Values
 * are owner data and are never logged.
 */
export class CrmStoreCustomFields extends CrmStoreCore {
  listCustomFields(includeArchived = true): CustomFieldDefinition[] {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM crm_custom_fields WHERE brand_id = ?
         ${includeArchived ? '' : 'AND archived_at IS NULL'}
         ORDER BY position ASC, created_at ASC`,
      )
      .all(this.brandId);
    return rows.map((row) => decodeFieldRow(row));
  }

  getCustomField(id: string): CustomFieldDefinition | null {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        'SELECT * FROM crm_custom_fields WHERE brand_id = ? AND id = ? LIMIT 1',
      )
      .get(this.brandId, id);
    return row ? decodeFieldRow(row) : null;
  }

  createCustomField(input: CustomFieldDefinitionInput): CustomFieldDefinition {
    const normalized = normalizeCustomFieldDefinition(input);
    const active = this.db
      .query<{ c: number }, [string]>(
        'SELECT COUNT(*) AS c FROM crm_custom_fields WHERE brand_id = ? AND archived_at IS NULL',
      )
      .get(this.brandId);
    if ((active?.c ?? 0) >= MAX_ACTIVE_CUSTOM_FIELDS) {
      throw new CustomFieldError(`At most ${MAX_ACTIVE_CUSTOM_FIELDS} active custom fields; archive one first`);
    }
    const duplicate = this.db
      .query<{ id: string }, [string, string]>(
        'SELECT id FROM crm_custom_fields WHERE brand_id = ? AND key = ? LIMIT 1',
      )
      .get(this.brandId, normalized.key);
    if (duplicate) {
      throw new CustomFieldError(`Custom field key "${normalized.key}" already exists (archived keys stay reserved)`);
    }
    const now = Date.now();
    const position = normalized.position ?? this.nextCustomFieldPosition();
    const field: CustomFieldDefinition = {
      id: randomUUID(),
      key: normalized.key,
      label: normalized.label,
      type: normalized.type,
      helpText: normalized.helpText ?? undefined,
      required: normalized.required,
      options: normalized.options,
      position,
      createdAt: now,
      updatedAt: now,
    };
    this.db.query(
      `INSERT INTO crm_custom_fields
         (id, brand_id, key, label, type, help_text, required, options_json, position, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      field.id, this.brandId, field.key, field.label, field.type,
      normalized.helpText, field.required ? 1 : 0,
      JSON.stringify(field.options), field.position, now, now,
    );
    return field;
  }

  updateCustomField(
    id: string,
    patch: Partial<CustomFieldDefinitionInput>,
  ): CustomFieldDefinition {
    const existing = this.getCustomField(id);
    if (!existing) throw new CustomFieldError('Custom field not found');
    const normalized = normalizeCustomFieldPatch(existing, patch);
    if (existing.type === 'option') {
      const removed = existing.options.filter((option) => !normalized.options.includes(option));
      for (const option of removed) {
        const inUse = this.db
          .query<{ c: number }, [string, string, string]>(
            `SELECT COUNT(*) AS c FROM crm_custom_field_values
             WHERE brand_id = ? AND field_id = ? AND value_json = ?`,
          )
          .get(this.brandId, id, JSON.stringify(option));
        if ((inUse?.c ?? 0) > 0) {
          throw new CustomFieldError(`Option "${option}" is in use by ${inUse?.c} contact(s) and cannot be removed`);
        }
      }
    }
    const now = Date.now();
    this.db.query(
      `UPDATE crm_custom_fields
       SET label = ?, help_text = ?, required = ?, options_json = ?, position = ?, updated_at = ?
       WHERE brand_id = ? AND id = ?`,
    ).run(
      normalized.label, normalized.helpText, normalized.required ? 1 : 0,
      JSON.stringify(normalized.options), normalized.position ?? existing.position,
      now, this.brandId, id,
    );
    return this.getCustomField(id) ?? existing;
  }

  archiveCustomField(id: string): CustomFieldDefinition {
    const existing = this.getCustomField(id);
    if (!existing) throw new CustomFieldError('Custom field not found');
    if (existing.archivedAt === undefined) {
      const now = Date.now();
      this.db.query(
        'UPDATE crm_custom_fields SET archived_at = ?, updated_at = ? WHERE brand_id = ? AND id = ?',
      ).run(now, now, this.brandId, id);
    }
    return this.getCustomField(id) ?? existing;
  }

  restoreCustomField(id: string): CustomFieldDefinition {
    const existing = this.getCustomField(id);
    if (!existing) throw new CustomFieldError('Custom field not found');
    if (existing.archivedAt !== undefined) {
      const active = this.db
        .query<{ c: number }, [string]>(
          'SELECT COUNT(*) AS c FROM crm_custom_fields WHERE brand_id = ? AND archived_at IS NULL',
        )
        .get(this.brandId);
      if ((active?.c ?? 0) >= MAX_ACTIVE_CUSTOM_FIELDS) {
        throw new CustomFieldError(`At most ${MAX_ACTIVE_CUSTOM_FIELDS} active custom fields; archive one first`);
      }
      this.db.query(
        'UPDATE crm_custom_fields SET archived_at = NULL, updated_at = ? WHERE brand_id = ? AND id = ?',
      ).run(Date.now(), this.brandId, id);
    }
    return this.getCustomField(id) ?? existing;
  }

  /** All fields (archived included, flagged) with this contact's values. */
  getContactCustomFields(chatId: string): ContactCustomFieldValue[] {
    const fields = this.listCustomFields(true);
    const rows = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT field_id, value_json, updated_at FROM crm_custom_field_values
         WHERE brand_id = ? AND chat_id = ?`,
      )
      .all(this.brandId, chatId);
    const byField = new Map(rows.map((row) => [String(row.field_id), row]));
    return fields.map((field) => {
      const row = byField.get(field.id);
      return {
        field,
        value: row ? decodeValue(row.value_json) : null,
        updatedAt: row ? Number(row.updated_at) : undefined,
      };
    });
  }

  /**
   * Apply a partial edit atomically. Every supplied key must name an
   * active field and validate against its type; after the edit every
   * required active field must hold a value. Changed values record a
   * before/after timeline event; no-ops record nothing.
   */
  setContactCustomFields(
    chatId: string,
    values: Record<string, unknown>,
    actor: string,
  ): ContactCustomFieldValue[] {
    const fields = this.listCustomFields(true);
    const byKey = new Map(fields.map((field) => [field.key, field]));
    const current = new Map(
      this.getContactCustomFields(chatId).map((entry) => [entry.field.key, entry.value]),
    );
    const planned = new Map<string, CustomFieldValue>();
    for (const [key, raw] of Object.entries(values)) {
      const field = byKey.get(key);
      if (!field) throw new CustomFieldError(`Unknown custom field "${key}"`);
      if (field.archivedAt !== undefined) {
        throw new CustomFieldError(`Custom field "${key}" is archived and cannot be edited`);
      }
      planned.set(key, validateCustomFieldValue(field, raw));
    }
    const missingRequired = fields
      .filter((field) => field.required && field.archivedAt === undefined)
      .filter((field) => (planned.has(field.key) ? planned.get(field.key) : current.get(field.key)) === null
        || (planned.has(field.key) ? planned.get(field.key) : current.get(field.key)) === undefined)
      .map((field) => field.key);
    if (missingRequired.length > 0) {
      throw new CustomFieldError(`Required custom field(s) must not be empty: ${missingRequired.join(', ')}`);
    }
    const now = Date.now();
    const apply = this.db.transaction(() => {
      for (const [key, after] of planned) {
        const field = byKey.get(key);
        if (!field) continue;
        const before = current.get(key) ?? null;
        if (before === after) continue;
        if (after === null) {
          this.db.query(
            'DELETE FROM crm_custom_field_values WHERE brand_id = ? AND chat_id = ? AND field_id = ?',
          ).run(this.brandId, chatId, field.id);
        } else {
          this.db.query(
            `INSERT INTO crm_custom_field_values (brand_id, chat_id, field_id, value_json, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(brand_id, chat_id, field_id)
             DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          ).run(this.brandId, chatId, field.id, JSON.stringify(after), now);
        }
        this.db.query(
          `INSERT INTO crm_custom_field_events
             (id, brand_id, chat_id, field_id, field_key, before_json, after_json, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(), this.brandId, chatId, field.id, field.key,
          JSON.stringify(before), JSON.stringify(after), actor, now,
        );
      }
    });
    apply();
    return this.getContactCustomFields(chatId);
  }

  /** Set values for every contact, keyed by chat then field key (v1 read). */
  listAllContactCustomFieldValues(): Map<string, Record<string, CustomFieldValue>> {
    const rows = this.db
      .query<Record<string, unknown>, [string]>(
        `SELECT v.chat_id AS chat_id, f.key AS field_key, v.value_json AS value_json
         FROM crm_custom_field_values v
         JOIN crm_custom_fields f ON f.id = v.field_id AND f.brand_id = v.brand_id
         WHERE v.brand_id = ?`,
      )
      .all(this.brandId);
    const byChat = new Map<string, Record<string, CustomFieldValue>>();
    for (const row of rows) {
      const chatId = String(row.chat_id);
      const values = byChat.get(chatId) ?? {};
      values[String(row.field_key)] = decodeValue(row.value_json);
      byChat.set(chatId, values);
    }
    return byChat;
  }

  listCustomFieldEvents(chatId: string, limit = 200): CustomFieldChangeEvent[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT * FROM crm_custom_field_events
         WHERE brand_id = ? AND chat_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(this.brandId, chatId, Math.min(Math.max(1, limit), 500));
    return rows.map((row) => ({
      id: String(row.id),
      fieldId: String(row.field_id),
      fieldKey: String(row.field_key),
      chatId: String(row.chat_id),
      before: decodeValue(row.before_json),
      after: decodeValue(row.after_json),
      actor: String(row.actor),
      createdAt: Number(row.created_at),
    }));
  }

  private nextCustomFieldPosition(): number {
    const row = this.db
      .query<{ p: number | null }, [string]>(
        'SELECT MAX(position) AS p FROM crm_custom_fields WHERE brand_id = ?',
      )
      .get(this.brandId);
    return (row?.p ?? -1) + 1;
  }
}

function decodeFieldRow(row: Record<string, unknown>): CustomFieldDefinition {
  let options: string[] = [];
  try {
    const parsed: unknown = JSON.parse(typeof row.options_json === 'string' ? row.options_json : '[]');
    if (Array.isArray(parsed)) options = parsed.filter((o): o is string => typeof o === 'string');
  } catch {
    options = [];
  }
  return {
    id: String(row.id),
    key: String(row.key),
    label: String(row.label),
    type: isCustomFieldType(row.type) ? row.type : 'text',
    helpText: typeof row.help_text === 'string' && row.help_text ? row.help_text : undefined,
    required: Number(row.required) === 1,
    options,
    position: Number(row.position ?? 0),
    archivedAt: row.archived_at !== null && row.archived_at !== undefined ? Number(row.archived_at) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function decodeValue(raw: unknown): CustomFieldValue {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    return typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean'
      ? parsed
      : null;
  } catch {
    return null;
  }
}
