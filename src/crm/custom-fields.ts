/**
 * #924: owner-defined custom fields on contacts (typed, archived-not-deleted).
 * Inspired by matheusmongarde/zapflow (MIT) `server/campos.mjs`; reimplemented
 * for this stack. This module is the pure definition/value validation layer —
 * persistence lives in crm-store-custom-fields.ts. Field values are owner
 * data: they are never written to logs anywhere in this feature.
 */

export const CUSTOM_FIELD_TYPES = ['text', 'number', 'date', 'option', 'boolean'] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export function isCustomFieldType(value: unknown): value is CustomFieldType {
  return typeof value === 'string' && (CUSTOM_FIELD_TYPES as readonly string[]).includes(value);
}

export const MAX_ACTIVE_CUSTOM_FIELDS = 60;
export const MAX_CUSTOM_FIELD_OPTIONS = 40;
export const MAX_CUSTOM_FIELD_TEXT_LENGTH = 500;

export type CustomFieldValue = string | number | boolean | null;

export interface CustomFieldDefinition {
  id: string;
  key: string;
  label: string;
  type: CustomFieldType;
  helpText?: string;
  required: boolean;
  /** Allowed values for `option` fields; empty for every other type. */
  options: string[];
  position: number;
  /** Set when archived. Archived fields are never deleted: historical
   * values stay readable and the key stays reserved. */
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ContactCustomFieldValue {
  field: CustomFieldDefinition;
  /** Null means empty. Empty stays empty — nothing invents a value. */
  value: CustomFieldValue;
  updatedAt?: number;
}

export interface CustomFieldChangeEvent {
  id: string;
  fieldId: string;
  fieldKey: string;
  chatId: string;
  before: CustomFieldValue;
  after: CustomFieldValue;
  actor: string;
  createdAt: number;
}

export class CustomFieldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomFieldError';
  }
}

const KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

export interface CustomFieldDefinitionInput {
  key: string;
  label: string;
  type: CustomFieldType;
  helpText?: string;
  required?: boolean;
  options?: string[];
  position?: number;
}

export interface NormalizedCustomFieldDefinition {
  key: string;
  label: string;
  type: CustomFieldType;
  helpText: string | null;
  required: boolean;
  options: string[];
  position: number | null;
}

function normalizeOptions(type: CustomFieldType, options: string[] | undefined): string[] {
  const raw = options ?? [];
  if (type !== 'option') {
    if (raw.length > 0) throw new CustomFieldError(`Field type "${type}" does not take options`);
    return [];
  }
  const cleaned = raw.map((option) => (typeof option === 'string' ? option.trim() : ''));
  if (cleaned.length === 0) throw new CustomFieldError('Option fields need at least one option');
  if (cleaned.length > MAX_CUSTOM_FIELD_OPTIONS) {
    throw new CustomFieldError(`Option fields allow at most ${MAX_CUSTOM_FIELD_OPTIONS} options`);
  }
  if (cleaned.some((option) => !option || option.length > 80)) {
    throw new CustomFieldError('Options must be 1-80 characters');
  }
  if (new Set(cleaned).size !== cleaned.length) throw new CustomFieldError('Options must be unique');
  return cleaned;
}

export function normalizeCustomFieldDefinition(
  input: CustomFieldDefinitionInput,
): NormalizedCustomFieldDefinition {
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  if (!KEY_PATTERN.test(key)) {
    throw new CustomFieldError('Field key must be a lowercase slug (a-z, 0-9, _), starting with a letter, max 40 chars');
  }
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label || label.length > 80) throw new CustomFieldError('Field label must be 1-80 characters');
  if (!isCustomFieldType(input.type)) {
    throw new CustomFieldError(`Field type must be one of: ${CUSTOM_FIELD_TYPES.join(', ')}`);
  }
  const helpText = input.helpText?.trim() ? input.helpText.trim() : null;
  if (helpText && helpText.length > 300) throw new CustomFieldError('Help text must be at most 300 characters');
  const position = input.position === undefined ? null : input.position;
  if (position !== null && (!Number.isInteger(position) || position < 0 || position > 10_000)) {
    throw new CustomFieldError('Field position must be an integer between 0 and 10000');
  }
  return {
    key,
    label,
    type: input.type,
    helpText,
    required: input.required === true,
    options: normalizeOptions(input.type, input.options),
    position,
  };
}

/** Validate a definition patch. Type and key are immutable: changing either
 * would orphan or reinterpret the historical values archive-not-delete
 * exists to preserve. */
export function normalizeCustomFieldPatch(
  existing: CustomFieldDefinition,
  patch: Partial<CustomFieldDefinitionInput>,
): NormalizedCustomFieldDefinition {
  if (patch.key !== undefined && patch.key !== existing.key) {
    throw new CustomFieldError('Field key cannot be changed; archive the field and define a new one');
  }
  if (patch.type !== undefined && patch.type !== existing.type) {
    throw new CustomFieldError('Field type cannot be changed; archive the field and define a new one');
  }
  return normalizeCustomFieldDefinition({
    key: existing.key,
    label: patch.label ?? existing.label,
    type: existing.type,
    helpText: patch.helpText ?? existing.helpText,
    required: patch.required ?? existing.required,
    options: patch.options ?? existing.options,
    position: patch.position ?? existing.position,
  });
}

function isRealCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.getUTCFullYear() === Number(year)
    && date.getUTCMonth() === Number(month) - 1
    && date.getUTCDate() === Number(day);
}

/**
 * Validate one value against its field type. Returns the normalized value,
 * or null for empty (null/undefined/blank string). Throws CustomFieldError
 * on any type mismatch — callers fail closed and write nothing.
 */
export function validateCustomFieldValue(
  field: CustomFieldDefinition,
  raw: unknown,
): CustomFieldValue {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return null;
  }
  switch (field.type) {
    case 'text': {
      if (typeof raw !== 'string') throw new CustomFieldError(`Field "${field.key}" expects text`);
      const value = raw.trim();
      if (value.length > MAX_CUSTOM_FIELD_TEXT_LENGTH) {
        throw new CustomFieldError(`Field "${field.key}" allows at most ${MAX_CUSTOM_FIELD_TEXT_LENGTH} characters`);
      }
      return value;
    }
    case 'number': {
      const value = typeof raw === 'number' ? raw
        : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim())
          : Number.NaN;
      if (!Number.isFinite(value) || Math.abs(value) > 1e15) {
        throw new CustomFieldError(`Field "${field.key}" expects a finite number`);
      }
      return value;
    }
    case 'date': {
      if (typeof raw !== 'string' || !isRealCalendarDate(raw.trim())) {
        throw new CustomFieldError(`Field "${field.key}" expects a date as YYYY-MM-DD`);
      }
      return raw.trim();
    }
    case 'option': {
      if (typeof raw !== 'string' || !field.options.includes(raw.trim())) {
        throw new CustomFieldError(`Field "${field.key}" must be one of its defined options`);
      }
      return raw.trim();
    }
    case 'boolean': {
      if (typeof raw !== 'boolean') throw new CustomFieldError(`Field "${field.key}" expects yes/no (true/false)`);
      return raw;
    }
    default:
      throw new CustomFieldError(`Field "${field.key}" has an unknown type`);
  }
}
