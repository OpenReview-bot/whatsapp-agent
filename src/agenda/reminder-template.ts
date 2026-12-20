import { isRecord } from '../domain/sqlite-values';

// #461 remainder (named exclusions in #673): Meta template fallback for
// WhatsApp reminders. On the Meta Cloud transport free-form text refuses
// outside the 24-hour customer-service window, so an out-of-window reminder
// rides an owner-configured approved template instead of burning its retry
// ladder against a closed window. The template is validated against the
// synced Meta registry at save time and re-checked at dispatch (per #666);
// anything unapproved holds the delivery with a named reason — a hold never
// burns a delivery attempt and re-plans on every tick, because the window
// may reopen or the template may be approved. Baileys and in-window Meta
// reminders keep the free-form text path unchanged.

/** Meta's customer-service window; parity with the transport's own check. */
export const WHATSAPP_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Fixed agenda vocabulary a reminder template's body variables bind from. */
export const REMINDER_TEMPLATE_BINDINGS = [
  'name', 'service', 'provider', 'start', 'link', 'minutes_left',
] as const;
export type ReminderTemplateBinding = typeof REMINDER_TEMPLATE_BINDINGS[number];

export interface WhatsAppReminderTemplate {
  name: string;
  languageCode: string;
  /** Ordered body-variable bindings; length must match the synced body. */
  bindings: ReminderTemplateBinding[];
}

const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_CODE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
const MAX_BINDINGS = 10;

function isBinding(value: unknown): value is ReminderTemplateBinding {
  return typeof value === 'string' &&
    (REMINDER_TEMPLATE_BINDINGS as readonly string[]).includes(value);
}

/** Strict parse: any malformed shape refuses whole, like every reminder config. */
export function parseWhatsAppReminderTemplate(
  value: unknown,
): { ok: true; value: WhatsAppReminderTemplate | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isRecord(value)) return { ok: false };
  if (!Object.keys(value).every(key => ['name', 'languageCode', 'bindings'].includes(key))) {
    return { ok: false };
  }
  if (typeof value.name !== 'string' || !TEMPLATE_NAME.test(value.name)) return { ok: false };
  if (typeof value.languageCode !== 'string' || !LANGUAGE_CODE.test(value.languageCode)) {
    return { ok: false };
  }
  if (!Array.isArray(value.bindings) || value.bindings.length > MAX_BINDINGS ||
      !value.bindings.every(isBinding)) return { ok: false };
  return {
    ok: true,
    value: { name: value.name, languageCode: value.languageCode, bindings: [...value.bindings] },
  };
}

/**
 * One synced-registry entry as the agenda consumes it (mirrors the fields of
 * MetaTemplateRecord the save/dispatch checks need; the agenda never imports
 * the registry store directly).
 */
export interface ReminderTemplateRegistryEntry {
  status: 'approved' | 'pending' | 'rejected' | 'paused' | 'disabled' | 'unknown';
  /** Set when a complete sync stopped returning this template. */
  missing?: boolean;
  bodyVariableCount?: number;
  headerVariableCount?: number;
  headerFormat?: string;
  urlButtonVariable?: boolean;
}

export type TemplateSaveValidation = { ok: true } | { ok: false; reason: string };

/**
 * Save-time validation against the synced registry. Agenda templates fail
 * closed with no synced approval record (stricter than the legacy broadcast
 * path): a reminder template the registry cannot vouch for is refused with
 * the registry's reason. Agenda templates are body-only — header media,
 * header variables, and URL-button variables are refused because the agenda
 * binding vocabulary cannot fill them honestly.
 */
export function validateReminderTemplateConfig(
  config: WhatsAppReminderTemplate,
  entry: ReminderTemplateRegistryEntry | undefined,
): TemplateSaveValidation {
  if (!entry) {
    return { ok: false, reason: `template "${config.name}" (${config.languageCode}) has no synced approval record; sync Meta templates first` };
  }
  if (entry.missing) {
    return { ok: false, reason: `template "${config.name}" is no longer returned by Meta; sync templates and choose an approved template` };
  }
  if (entry.status !== 'approved') {
    return { ok: false, reason: `template "${config.name}" is ${entry.status} at Meta, not approved` };
  }
  if (entry.bodyVariableCount !== undefined && entry.bodyVariableCount !== config.bindings.length) {
    return { ok: false, reason: `template "${config.name}" body takes ${entry.bodyVariableCount} variables but ${config.bindings.length} bindings are configured` };
  }
  if ((entry.headerVariableCount ?? 0) > 0) {
    return { ok: false, reason: `template "${config.name}" has header variables; agenda reminder templates are body-only` };
  }
  if (entry.headerFormat !== undefined && entry.headerFormat !== 'TEXT') {
    return { ok: false, reason: `template "${config.name}" has a ${entry.headerFormat} header; agenda reminder templates are body-only` };
  }
  if (entry.urlButtonVariable) {
    return { ok: false, reason: `template "${config.name}" has a URL-button variable; agenda reminder templates are body-only` };
  }
  return { ok: true };
}

/** Dispatch-time sendability: the same registry truth, re-read per attempt. */
export function reminderTemplateSendable(entry: ReminderTemplateRegistryEntry | undefined): boolean {
  return entry !== undefined && !entry.missing && entry.status === 'approved';
}

export type ReminderTemplateState = 'sendable' | 'unconfigured' | 'unapproved' | 'variable_missing';

export type WhatsAppReminderRoute =
  | { route: 'text' }
  | { route: 'template' }
  | { route: 'hold'; reason: 'template_not_configured' | 'template_unapproved' | 'template_variable_missing' };

/**
 * Window parity with the Meta transport: exactly 24h after the last inbound
 * the window is closed, and a missing/future/non-finite timestamp proves
 * nothing (closed). Baileys has no service window: always text.
 */
export function planWhatsAppReminderRoute(input: {
  transportKind: 'baileys' | 'meta-cloud';
  lastInboundAtMs: number;
  nowMs: number;
  template: ReminderTemplateState;
}): WhatsAppReminderRoute {
  if (input.transportKind === 'baileys') return { route: 'text' };
  const open = Number.isFinite(input.lastInboundAtMs) && input.lastInboundAtMs > 0 &&
    input.lastInboundAtMs <= input.nowMs &&
    input.nowMs - input.lastInboundAtMs < WHATSAPP_SERVICE_WINDOW_MS;
  if (open) return { route: 'text' };
  switch (input.template) {
    case 'sendable': return { route: 'template' };
    case 'unconfigured': return { route: 'hold', reason: 'template_not_configured' };
    case 'unapproved': return { route: 'hold', reason: 'template_unapproved' };
    case 'variable_missing': return { route: 'hold', reason: 'template_variable_missing' };
    default: return { route: 'hold', reason: 'template_not_configured' };
  }
}

export interface ReminderTemplateValues {
  name: string | null;
  service: string;
  provider: string;
  /** Zoned "YYYY-MM-DD HH:MM" start in the service timezone. */
  start: string;
  link: string | null;
  minutesLeft: number;
}

/**
 * Render ordered body parameters from the binding vocabulary. A binding
 * whose value does not exist (no contact name, no meeting link) returns
 * null: the delivery holds as template_variable_missing rather than
 * sending a blank or invented value.
 */
export function renderReminderTemplateParameters(
  bindings: readonly ReminderTemplateBinding[],
  values: ReminderTemplateValues,
): string[] | null {
  const params: string[] = [];
  for (const binding of bindings) {
    switch (binding) {
      case 'name': if (!values.name) return null; params.push(values.name); break;
      case 'service': params.push(values.service); break;
      case 'provider': params.push(values.provider); break;
      case 'start': params.push(values.start); break;
      case 'link': if (!values.link) return null; params.push(values.link); break;
      case 'minutes_left': params.push(String(Math.max(0, Math.ceil(values.minutesLeft)))); break;
    }
  }
  return params;
}
