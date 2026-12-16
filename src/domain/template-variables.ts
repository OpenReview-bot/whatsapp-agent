/**
 * #417 slice 1: ordered Meta template body variables.
 *
 * A Meta template body binds values positionally (`{{1}}`, `{{2}}`, ...).
 * Bindings declare, in order, where each position comes from: a contact
 * field or an explicit named value supplied per recipient (with campaign
 * defaults merged underneath). Resolution is pure and runs before any
 * network send, so a recipient missing a variable fails preflight with the
 * variable named instead of receiving a malformed template.
 */

import { scrubCredentials } from './credential-scrubber';

export type TemplateContactField = 'name' | 'first_name' | 'phone' | 'stage' | 'chat_id';

export type TemplateVariableBinding =
  | { source: 'contact'; field: TemplateContactField }
  | { source: 'explicit'; name: string };

export interface TemplateVariableContact {
  name?: string;
  phoneNumber?: string;
  stage?: string;
  chatId?: string;
}

const CONTACT_FIELDS: readonly TemplateContactField[] = ['name', 'first_name', 'phone', 'stage', 'chat_id'];
// Mirrors the transport's per-component parameter cap and text parameter cap.
const MAX_TEMPLATE_VARIABLES = 16;
const MAX_TEMPLATE_PARAMETER_LENGTH = 1024;
const VARIABLE_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;
const EXPLICIT_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** A template variable could not be bound; the message always names it. */
export class TemplateVariableError extends Error {
  readonly variableIndex?: number;
  readonly variableName?: string;

  constructor(message: string, variable?: { index?: number; name?: string }) {
    super(message);
    this.name = 'TemplateVariableError';
    this.variableIndex = variable?.index;
    this.variableName = variable?.name;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isTemplateVariableBinding(value: unknown): value is TemplateVariableBinding {
  if (!isRecord(value)) return false;
  if (value.source === 'contact') {
    return typeof value.field === 'string' && (CONTACT_FIELDS as readonly string[]).includes(value.field);
  }
  if (value.source === 'explicit') {
    return typeof value.name === 'string' && EXPLICIT_NAME.test(value.name);
  }
  return false;
}

export function isTemplateVariableValues(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

export function isTemplateVariableValuesByChatId(
  value: unknown
): value is Record<string, Record<string, string>> {
  return isRecord(value) && Object.values(value).every((entry) => isTemplateVariableValues(entry));
}

function variableLabel(index: number, name?: string): string {
  return name ? `{{${index}}} (${name})` : `{{${index}}}`;
}

/**
 * Counts the positional variables a known template body requires. Meta
 * requires the indexes to run contiguously from 1, so a gap or a
 * non-numeric placeholder is a malformed body, named in the error.
 */
export function templateBodyVariableCount(body: string): number {
  const indexes = new Set<number>();
  for (const match of body.matchAll(VARIABLE_PATTERN)) {
    const raw = match[1] ?? '';
    if (!/^\d+$/.test(raw)) {
      throw new TemplateVariableError(
        `Template body variable {{${raw}}} is not a positional index`
      );
    }
    const index = Number(raw);
    if (index < 1 || index > MAX_TEMPLATE_VARIABLES) {
      throw new TemplateVariableError(
        `Template body variable {{${index}}} is outside the supported range 1-${MAX_TEMPLATE_VARIABLES}`,
        { index }
      );
    }
    indexes.add(index);
  }
  const count = indexes.size ? Math.max(...indexes) : 0;
  for (let index = 1; index <= count; index++) {
    if (!indexes.has(index)) {
      throw new TemplateVariableError(
        `Template body is missing variable {{${index}}}: indexes must run contiguously from {{1}}`,
        { index }
      );
    }
  }
  return count;
}

/**
 * Validates the binding count against a known template body. Without a
 * known body there is nothing to count against and any binding list stands.
 */
export function validateTemplateVariableCount(
  templateBody: string | undefined,
  bindings: readonly TemplateVariableBinding[] | undefined
): void {
  if (bindings && bindings.length > MAX_TEMPLATE_VARIABLES) {
    throw new TemplateVariableError(
      `Template variable count ${bindings.length} exceeds the maximum of ${MAX_TEMPLATE_VARIABLES}`
    );
  }
  if (templateBody === undefined) return;
  const required = templateBodyVariableCount(templateBody);
  const provided = bindings?.length ?? 0;
  if (provided === required) return;
  if (provided < required) {
    const missing = provided + 1;
    throw new TemplateVariableError(
      `Template variable count mismatch: template body requires ${required} variable(s) but ${provided} binding(s) provided; missing {{${missing}}}`,
      { index: missing }
    );
  }
  const extra = required + 1;
  throw new TemplateVariableError(
    `Template variable count mismatch: template body requires ${required} variable(s) but ${provided} binding(s) provided; unexpected {{${extra}}}`,
    { index: extra }
  );
}

function contactFieldValue(field: TemplateContactField, contact: TemplateVariableContact): string | undefined {
  switch (field) {
    case 'name':
      return contact.name && contact.name !== 'Unknown' ? contact.name : undefined;
    case 'first_name': {
      if (!contact.name || contact.name === 'Unknown') return undefined;
      return contact.name.split(/\s+/)[0] || undefined;
    }
    case 'phone':
      return contact.phoneNumber || contact.chatId?.replace(/@.*/, '') || undefined;
    case 'stage':
      return contact.stage || undefined;
    case 'chat_id':
      return contact.chatId || undefined;
    default:
      return undefined;
  }
}

function normalizeParameter(value: string, index: number, name: string, maxLength = MAX_TEMPLATE_PARAMETER_LENGTH): string {
  // Meta rejects template parameters containing newlines, tabs, or long
  // whitespace runs; collapse them instead of failing an otherwise good value.
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    throw new TemplateVariableError(`Missing template variable ${variableLabel(index, name)}`, { index, name });
  }
  if (normalized.length > maxLength) {
    throw new TemplateVariableError(
      `Template variable ${variableLabel(index, name)} exceeds ${maxLength} characters`,
      { index, name }
    );
  }
  return normalized;
}

/** A candidate value: whitespace-only counts as absent; overlong is an operator error. */
function candidateParameter(
  value: string | undefined, index: number, name: string, maxLength: number
): string | undefined {
  if (value === undefined || !value.replace(/\s+/g, ' ').trim()) return undefined;
  return normalizeParameter(value, index, name, maxLength);
}

function isContactFieldName(name: string): name is TemplateContactField {
  return (CONTACT_FIELDS as readonly string[]).includes(name);
}

function readExplicitValue(
  values: Record<string, string> | undefined,
  name: string
): string | undefined {
  return values && Object.hasOwn(values, name) ? values[name] : undefined;
}

export function assertNoSensitiveTemplateValues(values: Record<string, string> | undefined): void {
  if (!values) return;
  for (const [name, raw] of Object.entries(values)) {
    if (scrubCredentials(raw) !== raw || scrubCredentials(`${name}: ${raw}`) !== `${name}: ${raw}`) {
      throw new TemplateVariableError(
        `Template variable value (${name}) contains sensitive credential or OTP data and cannot be persisted`,
        { name }
      );
    }
  }
}

/**
 * Resolves one binding for one recipient. Precedence, highest first:
 * explicit values (per-recipient values are merged over campaign values by
 * the caller) beat contact fields — a contact binding can be overridden by
 * an explicit value named for its field, and an explicit binding named for a
 * contact field falls back to that field when no explicit value is set.
 */
function resolveBinding(
  binding: TemplateVariableBinding,
  index: number,
  contact: TemplateVariableContact,
  explicitValues: Record<string, string> | undefined,
  maxLength: number,
  missingMessage: (name: string) => string
): string {
  if (!isTemplateVariableBinding(binding)) {
    throw new TemplateVariableError(`Invalid template variable binding {{${index}}}`, { index });
  }
  const name = binding.source === 'contact' ? binding.field : binding.name;
  const explicit = candidateParameter(readExplicitValue(explicitValues, name), index, name, maxLength);
  if (explicit !== undefined) return explicit;
  const field = binding.source === 'contact' ? binding.field : isContactFieldName(name) ? name : undefined;
  const fromContact = field ? candidateParameter(contactFieldValue(field, contact), index, name, maxLength) : undefined;
  if (fromContact !== undefined) return fromContact;
  throw new TemplateVariableError(missingMessage(name), { index, name });
}

/**
 * Resolves the ordered body parameters for one recipient. Throws
 * TemplateVariableError naming the first variable that cannot be bound.
 */
export function resolveTemplateBodyParameters(input: {
  bindings?: readonly TemplateVariableBinding[];
  templateBody?: string;
  contact: TemplateVariableContact;
  explicitValues?: Record<string, string>;
}): string[] {
  validateTemplateVariableCount(input.templateBody, input.bindings);
  const bindings = input.bindings ?? [];
  return bindings.map((binding, position) => {
    const index = position + 1;
    return resolveBinding(binding, index, input.contact, input.explicitValues, MAX_TEMPLATE_PARAMETER_LENGTH,
      (name) => `Missing template variable ${variableLabel(index, name)}`);
  });
}

// Meta caps header text at 60 characters, so a header parameter must fit it.
const MAX_HEADER_PARAMETER_LENGTH = 60;

/** Resolves the single {{1}} variable of a TEXT template header. */
export function resolveTemplateHeaderParameter(input: {
  binding: TemplateVariableBinding;
  contact: TemplateVariableContact;
  explicitValues?: Record<string, string>;
}): string {
  return resolveBinding(input.binding, 1, input.contact, input.explicitValues, MAX_HEADER_PARAMETER_LENGTH,
    (name) => `Missing template header variable ${variableLabel(1, name)}`);
}

const BUTTON_PLACEHOLDER = /^\{\{([a-z][a-z0-9_]{0,63})\}\}$/;

/** The variable name when a button parameter is a {{name}} placeholder, else undefined. */
export function templateButtonPlaceholderName(value: string | undefined): string | undefined {
  return value?.match(BUTTON_PLACEHOLDER)?.[1];
}

/**
 * Resolves a button URL suffix / quick-reply payload. A {{name}} placeholder
 * binds per recipient (explicit value, then contact field); anything else is
 * the literal parameter every recipient shares.
 */
export function resolveTemplateButtonParameter(input: {
  value: string;
  contact: TemplateVariableContact;
  explicitValues?: Record<string, string>;
}): string {
  const name = templateButtonPlaceholderName(input.value);
  if (name === undefined) return input.value;
  const explicit = candidateParameter(readExplicitValue(input.explicitValues, name), 1, name, MAX_TEMPLATE_PARAMETER_LENGTH);
  if (explicit !== undefined) return explicit;
  const fromContact = isContactFieldName(name)
    ? candidateParameter(contactFieldValue(name, input.contact), 1, name, MAX_TEMPLATE_PARAMETER_LENGTH)
    : undefined;
  if (fromContact !== undefined) return fromContact;
  throw new TemplateVariableError(`Missing template button variable (${name})`, { name });
}

/**
 * Rejects explicit values no binding references: a typo'd name would
 * otherwise sit unused while its intended variable fails at dispatch.
 */
export function validateTemplateVariableValues(input: {
  bindings?: readonly TemplateVariableBinding[];
  headerVariable?: TemplateVariableBinding;
  buttonValues?: readonly (string | undefined)[];
  values?: Record<string, string>;
}): void {
  if (!input.values) return;
  assertNoSensitiveTemplateValues(input.values);
  const referenced = new Set<string>();
  const addBinding = (binding: TemplateVariableBinding | undefined) => {
    if (!binding || !isTemplateVariableBinding(binding)) return;
    referenced.add(binding.source === 'contact' ? binding.field : binding.name);
  };
  for (const binding of input.bindings ?? []) addBinding(binding);
  addBinding(input.headerVariable);
  for (const value of input.buttonValues ?? []) {
    const name = templateButtonPlaceholderName(value);
    if (name) referenced.add(name);
  }
  const extra = Object.keys(input.values).filter((name) => !referenced.has(name)).toSorted();
  if (extra.length) {
    throw new TemplateVariableError(
      `Unknown template variable value(s): ${extra.join(', ')} — no template variable binding references them`
    );
  }
}
