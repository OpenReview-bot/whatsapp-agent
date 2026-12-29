/**
 * #900: WhatsApp Flows domain contract — lifecycle states, structure validation
 * on import and pre-send, Meta Graph API payload construction, and bounded
 * deterministic `nfm_reply` parsing. Pure and browser-safe so the UI composer
 * shares the exact same validation rules without Node/Bun imports.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type MetaFlowStatus = 'draft' | 'published' | 'deprecated' | 'blocked' | 'throttled' | 'unknown';

export const META_FLOW_STATUSES: readonly MetaFlowStatus[] = [
  'draft', 'published', 'deprecated', 'blocked', 'throttled', 'unknown',
];

export type MetaFlowTargetRecord = 'dossier' | 'booking' | 'lead';

export const META_FLOW_TARGET_RECORDS: readonly MetaFlowTargetRecord[] = ['dossier', 'booking', 'lead'];

export const META_FLOW_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export const META_FLOW_LIMITS = {
  idMax: 64,
  nameMax: 200,
  bodyMax: 1024,
  headerMax: 60,
  footerMax: 60,
  ctaMax: 20,
  tokenMax: 256,
  screenMax: 128,
  maxScreens: 20,
  maxCategories: 10,
  maxFields: 25,
  fieldKeyMax: 64,
  fieldValueMax: 500,
  rawResponseMaxBytes: 16_384,
  maxBindings: 25,
  maxArrayItems: 10,
  maxArrayItemChars: 100,
} as const;

const FLOW_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
const FIELD_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

const PROVIDER_STATUS_MAP: Record<string, MetaFlowStatus> = {
  DRAFT: 'draft',
  PUBLISHED: 'published',
  DEPRECATED: 'deprecated',
  BLOCKED: 'blocked',
  THROTTLED: 'throttled',
};

export interface FlowValidationError {
  field: string;
  message: string;
}

export interface FlowScreenDefinition {
  id: string;
  title?: string;
  fields?: string[];
}

export interface FlowStructureInput {
  flowId: string;
  name: string;
  categories?: string[];
  entryScreen?: string;
  screens?: FlowScreenDefinition[];
  validationErrors?: unknown[];
}

export interface ValidatedFlowStructure {
  flowId: string;
  name: string;
  categories: string[];
  entryScreen?: string;
  screens?: FlowScreenDefinition[];
  validationErrors: string[];
}

export interface FlowSendPayload {
  flowId: string;
  body: string;
  cta: string;
  header?: string;
  footer?: string;
  flowToken?: string;
  screen?: string;
  mode: 'draft' | 'published';
  flowAction: 'navigate' | 'data_exchange';
}

export interface MetaProviderFlow {
  flowId: string;
  name: string;
  providerStatus: string;
  categories: string[];
  validationErrors: unknown[];
  entryScreen?: string;
  screens?: FlowScreenDefinition[];
}

export interface MetaFlowRecord {
  flowId: string;
  name: string;
  status: MetaFlowStatus;
  providerStatus: string;
  categories: string[];
  validationErrors: string[];
  entryScreen?: string;
  screens?: FlowScreenDefinition[];
  structureValid: boolean;
  structureErrors: FlowValidationError[];
  targetRecord?: MetaFlowTargetRecord;
  fieldMap?: Record<string, string>;
  lastSyncedAt: number;
  missingSince?: number;
}

export interface MetaFlowSyncState {
  lastSyncAt: number;
  lastSyncComplete: boolean;
  flowCount: number;
  lastError?: string;
  lastErrorAt?: number;
}

export interface MetaFlowSummary extends MetaFlowRecord {
  sendable: boolean;
  stale: boolean;
  blockReason: string | null;
}

export type FlowFieldValue = string | number | boolean | string[];

export interface MetaFlowSubmission {
  flowToken?: string;
  responseName?: string;
  fields: Record<string, FlowFieldValue>;
  droppedFields: number;
}

export class MetaCloudFlowSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaCloudFlowSyncError';
  }
}

const charCount = (value: string): number => Array.from(value).length;

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += char;
  }
  return out;
}

/** Default-off feature flag helper (pure; callers pass env explicitly or use server helper). */
export function isMetaFlowsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.META_FLOWS_ENABLED === '1';
}

export function normalizeMetaFlowStatus(providerStatus: unknown): MetaFlowStatus {
  if (typeof providerStatus !== 'string') return 'unknown';
  return PROVIDER_STATUS_MAP[providerStatus.trim().toUpperCase()] ?? 'unknown';
}

export function isMetaFlowTargetRecord(value: unknown): value is MetaFlowTargetRecord {
  return value === 'dossier' || value === 'booking' || value === 'lead';
}

function summarizeValidationErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw.slice(0, 20)) {
    if (typeof entry === 'string' && entry.trim()) {
      out.push(entry.trim().slice(0, 200));
    } else if (isRecord(entry)) {
      const label = typeof entry.error === 'string' ? entry.error
        : typeof entry.message === 'string' ? entry.message : 'validation_error';
      out.push(label.trim().slice(0, 200));
    }
  }
  return out;
}

function validateScreens(
  raw: unknown,
  errors: FlowValidationError[],
): FlowScreenDefinition[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > META_FLOW_LIMITS.maxScreens) {
    errors.push({ field: 'screens', message: `must contain 1 to ${META_FLOW_LIMITS.maxScreens} screens` });
    return undefined;
  }
  const seen = new Set<string>();
  const screens: FlowScreenDefinition[] = [];
  raw.forEach((entry, index) => {
    const prefix = `screens[${index}]`;
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id.trim() || hasControlCharacter(entry.id)) {
      errors.push({ field: `${prefix}.id`, message: 'must be a non-empty screen id' });
      return;
    }
    const id = entry.id.trim();
    if (charCount(id) > META_FLOW_LIMITS.screenMax) {
      errors.push({ field: `${prefix}.id`, message: `must be at most ${META_FLOW_LIMITS.screenMax} characters` });
      return;
    }
    if (seen.has(id)) {
      errors.push({ field: `${prefix}.id`, message: `duplicate screen id "${id}"` });
      return;
    }
    seen.add(id);
    const title = typeof entry.title === 'string' && entry.title.trim()
      ? entry.title.trim().slice(0, META_FLOW_LIMITS.nameMax) : undefined;
    const fields = Array.isArray(entry.fields)
      ? entry.fields.filter((f): f is string => typeof f === 'string' && FIELD_KEY_PATTERN.test(f)).slice(0, META_FLOW_LIMITS.maxFields)
      : undefined;
    screens.push({ id, ...(title ? { title } : {}), ...(fields ? { fields } : {}) });
  });
  return screens;
}

/** Validates an imported flow's structure before it may ever be marked sendable. */
export function validateFlowStructure(input: unknown):
  | { ok: true; value: ValidatedFlowStructure }
  | { ok: false; errors: FlowValidationError[] } {
  const errors: FlowValidationError[] = [];
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'flow', message: 'must be an object' }] };
  }
  const flowId = typeof input.flowId === 'string' ? input.flowId.trim() : '';
  if (!FLOW_ID_PATTERN.test(flowId) || hasControlCharacter(flowId)) {
    errors.push({ field: 'flowId', message: 'must be 1 to 64 alphanumeric, underscore, or hyphen characters' });
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || charCount(name) > META_FLOW_LIMITS.nameMax || hasControlCharacter(name)) {
    errors.push({ field: 'name', message: `must be a non-empty string up to ${META_FLOW_LIMITS.nameMax} characters` });
  }
  const categories = Array.isArray(input.categories)
    ? input.categories.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim().slice(0, 64)).slice(0, META_FLOW_LIMITS.maxCategories)
    : [];
  const validationErrors = summarizeValidationErrors(input.validationErrors);
  if (validationErrors.length > 0) {
    errors.push({ field: 'validationErrors', message: `Meta reported ${validationErrors.length} validation error(s)` });
  }
  const screens = validateScreens(input.screens, errors);
  const entryScreen = typeof input.entryScreen === 'string' && input.entryScreen.trim()
    ? input.entryScreen.trim() : undefined;
  if (entryScreen && charCount(entryScreen) > META_FLOW_LIMITS.screenMax) {
    errors.push({ field: 'entryScreen', message: `must be at most ${META_FLOW_LIMITS.screenMax} characters` });
  } else if (entryScreen && screens && !screens.some((s) => s.id === entryScreen)) {
    errors.push({ field: 'entryScreen', message: 'must reference an existing screen id' });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      flowId,
      name,
      categories,
      validationErrors,
      ...(entryScreen ? { entryScreen } : {}),
      ...(screens ? { screens } : {}),
    },
  };
}

function optionalText(value: unknown, field: string, max: number, errors: FlowValidationError[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    errors.push({ field, message: 'must be a non-empty string when present' });
    return undefined;
  }
  const trimmed = value.trim();
  if (charCount(trimmed) > max || hasControlCharacter(trimmed)) {
    errors.push({ field, message: `must be at most ${max} characters without control characters` });
    return undefined;
  }
  return trimmed;
}

/** Validates an outbound WhatsApp Flow send payload before ledger insert or network call. */
export function validateFlowSendPayload(input: unknown):
  | { ok: true; value: FlowSendPayload }
  | { ok: false; errors: FlowValidationError[] } {
  const errors: FlowValidationError[] = [];
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'payload', message: 'must be an object' }] };
  }
  const allowed = new Set(['flowId', 'body', 'cta', 'header', 'footer', 'flowToken', 'screen', 'mode', 'flowAction']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) errors.push({ field: key, message: 'unknown field' });
  }
  const flowId = typeof input.flowId === 'string' ? input.flowId.trim() : '';
  if (!FLOW_ID_PATTERN.test(flowId)) {
    errors.push({ field: 'flowId', message: 'must be a valid flow id' });
  }
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (!body || charCount(body) > META_FLOW_LIMITS.bodyMax) {
    errors.push({ field: 'body', message: `must be 1 to ${META_FLOW_LIMITS.bodyMax} characters` });
  }
  const cta = typeof input.cta === 'string' ? input.cta.trim() : '';
  if (!cta || charCount(cta) > META_FLOW_LIMITS.ctaMax || hasControlCharacter(cta)) {
    errors.push({ field: 'cta', message: `must be 1 to ${META_FLOW_LIMITS.ctaMax} characters` });
  }
  const header = optionalText(input.header, 'header', META_FLOW_LIMITS.headerMax, errors);
  const footer = optionalText(input.footer, 'footer', META_FLOW_LIMITS.footerMax, errors);
  const flowToken = optionalText(input.flowToken, 'flowToken', META_FLOW_LIMITS.tokenMax, errors);
  const screen = optionalText(input.screen, 'screen', META_FLOW_LIMITS.screenMax, errors);
  const mode = input.mode === undefined ? 'published' : input.mode;
  if (mode !== 'draft' && mode !== 'published') {
    errors.push({ field: 'mode', message: 'must be "draft" or "published"' });
  }
  const flowAction = input.flowAction === undefined ? 'navigate' : input.flowAction;
  if (flowAction !== 'navigate' && flowAction !== 'data_exchange') {
    errors.push({ field: 'flowAction', message: 'must be "navigate" or "data_exchange"' });
  }
  if (errors.length > 0 || (mode !== 'draft' && mode !== 'published') ||
      (flowAction !== 'navigate' && flowAction !== 'data_exchange')) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      flowId,
      body,
      cta,
      mode,
      flowAction,
      ...(header ? { header } : {}),
      ...(footer ? { footer } : {}),
      ...(flowToken ? { flowToken } : {}),
      ...(screen ? { screen } : {}),
    },
  };
}

export function buildMetaFlowMessage(to: string, payload: FlowSendPayload): Record<string, unknown> {
  const parameters: Record<string, unknown> = {
    flow_message_version: '3',
    flow_token: payload.flowToken ?? `flow_${crypto.randomUUID()}`,
    flow_id: payload.flowId,
    flow_cta: payload.cta,
    flow_action: payload.flowAction,
    mode: payload.mode,
    ...(payload.screen ? { flow_action_payload: { screen: payload.screen } } : {}),
  };
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'flow',
      ...(payload.header ? { header: { type: 'text', text: payload.header } } : {}),
      body: { text: payload.body },
      ...(payload.footer ? { footer: { text: payload.footer } } : {}),
      action: { name: 'flow', parameters },
    },
  };
}

/** Parses one entry from Meta's GET /{waba-id}/flows endpoint loudly on malformed rows. */
export function parseProviderFlow(entry: unknown): MetaProviderFlow {
  if (!isRecord(entry)) throw new MetaCloudFlowSyncError('Meta flow list contained a malformed flow entry');
  const flowId = typeof entry.id === 'string' ? entry.id.trim() : '';
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  const status = typeof entry.status === 'string' ? entry.status.trim() : '';
  if (!FLOW_ID_PATTERN.test(flowId) || !name || name.length > META_FLOW_LIMITS.nameMax || !status || status.length > 64) {
    throw new MetaCloudFlowSyncError('Meta flow list contained a malformed flow entry');
  }
  const categories = Array.isArray(entry.categories)
    ? entry.categories.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim().slice(0, 64))
    : [];
  const validationErrors = Array.isArray(entry.validation_errors) ? entry.validation_errors : [];
  let parsedScreens: FlowScreenDefinition[] | undefined;
  if (Array.isArray(entry.screens)) {
    parsedScreens = [];
    for (const s of entry.screens) {
      if (!isRecord(s)) continue;
      const screen: FlowScreenDefinition = { id: typeof s.id === 'string' ? s.id : '' };
      if (typeof s.title === 'string') screen.title = s.title;
      if (Array.isArray(s.fields)) screen.fields = s.fields.filter((f): f is string => typeof f === 'string');
      parsedScreens.push(screen);
    }
  }
  return {
    flowId,
    name,
    providerStatus: status,
    categories,
    validationErrors,
    ...(typeof entry.entry_screen === 'string' && entry.entry_screen.trim() ? { entryScreen: entry.entry_screen.trim() } : {}),
    ...(parsedScreens ? { screens: parsedScreens } : {}),
  };
}

export function metaFlowFromProvider(provider: MetaProviderFlow, syncedAt: number): MetaFlowRecord {
  const status = normalizeMetaFlowStatus(provider.providerStatus);
  const validation = validateFlowStructure({
    flowId: provider.flowId,
    name: provider.name,
    categories: provider.categories,
    entryScreen: provider.entryScreen,
    screens: provider.screens,
    validationErrors: provider.validationErrors,
  });
  return {
    flowId: provider.flowId,
    name: provider.name.slice(0, META_FLOW_LIMITS.nameMax),
    status,
    providerStatus: provider.providerStatus.trim().toUpperCase().slice(0, 64),
    categories: provider.categories.slice(0, META_FLOW_LIMITS.maxCategories),
    validationErrors: summarizeValidationErrors(provider.validationErrors),
    ...(provider.entryScreen ? { entryScreen: provider.entryScreen.slice(0, META_FLOW_LIMITS.screenMax) } : {}),
    ...(validation.ok && validation.value.screens ? { screens: validation.value.screens } : {}),
    structureValid: validation.ok,
    structureErrors: validation.ok ? [] : validation.errors,
    lastSyncedAt: syncedAt,
  };
}

/** Why a flow may not dispatch right now, or null when published and valid. */
export function flowSendBlockReason(
  record: MetaFlowRecord | undefined,
  _syncState: MetaFlowSyncState | undefined,
  flowId: string,
): string | null {
  if (!record) {
    return `Meta flow "${flowId}" was not found in the synced flow list; sync flows before sending`;
  }
  if (record.missingSince !== undefined) {
    return `Meta flow "${flowId}" is no longer returned by Meta; sync flows and choose a published flow`;
  }
  if (!record.structureValid) {
    return `Meta flow "${flowId}" has invalid structure and cannot be sent`;
  }
  if (record.status !== 'published') {
    return `Meta flow "${flowId}" is ${record.status}; only published flows can be sent`;
  }
  return null;
}

export function isMetaFlowStale(record: MetaFlowRecord, now: number): boolean {
  return now - record.lastSyncedAt > META_FLOW_STALE_AFTER_MS;
}

export function validateFieldMap(raw: unknown): Record<string, string> | null {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > META_FLOW_LIMITS.maxBindings) return null;
  const result: Record<string, string> = {};
  for (const [key, label] of entries) {
    if (!FIELD_KEY_PATTERN.test(key) || typeof label !== 'string' || !label.trim() || label.trim().length > 64) {
      return null;
    }
    result[key] = stripControlChars(label.trim());
  }
  return result;
}

function sanitizeFieldValue(raw: unknown): FlowFieldValue | undefined {
  if (typeof raw === 'string') {
    const cleaned = stripControlChars(raw).trim();
    return cleaned.slice(0, META_FLOW_LIMITS.fieldValueMax);
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'boolean') return raw;
  if (Array.isArray(raw)) {
    const items = raw
      .filter((item): item is string => typeof item === 'string')
      .slice(0, META_FLOW_LIMITS.maxArrayItems)
      .map((item) => stripControlChars(item).trim().slice(0, META_FLOW_LIMITS.maxArrayItemChars));
    return items.length === raw.length && raw.length <= META_FLOW_LIMITS.maxArrayItems ? items : undefined;
  }
  return undefined;
}

/**
 * Deterministic bounded parser for Meta `interactive.nfm_reply` messages.
 * Returns null on malformed, non-object, or oversized payloads so callers fail
 * closed instead of inventing a submission.
 */
export function parseMetaFlowReply(message: unknown): MetaFlowSubmission | null {
  if (!isRecord(message) || message.type !== 'interactive' || !isRecord(message.interactive)) return null;
  if (message.interactive.type !== 'nfm_reply' || !isRecord(message.interactive.nfm_reply)) return null;
  const nfm = message.interactive.nfm_reply;
  const responseJson = nfm.response_json;
  if (typeof responseJson !== 'string' || !responseJson ||
      new TextEncoder().encode(responseJson).byteLength > META_FLOW_LIMITS.rawResponseMaxBytes) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const fields: Record<string, FlowFieldValue> = {};
  let droppedFields = 0;
  let flowToken: string | undefined;
  for (const [key, rawValue] of Object.entries(parsed)) {
    if (key === 'flow_token' && typeof rawValue === 'string') {
      const cleaned = stripControlChars(rawValue).trim();
      if (cleaned && cleaned.length <= META_FLOW_LIMITS.tokenMax) flowToken = cleaned;
      continue;
    }
    if (!FIELD_KEY_PATTERN.test(key) || Object.keys(fields).length >= META_FLOW_LIMITS.maxFields) {
      droppedFields++;
      continue;
    }
    const sanitized = sanitizeFieldValue(rawValue);
    if (sanitized === undefined) {
      droppedFields++;
      continue;
    }
    fields[key] = sanitized;
  }
  const responseName = typeof nfm.name === 'string' && nfm.name.trim()
    ? stripControlChars(nfm.name.trim()).slice(0, 64) : undefined;
  return {
    ...(flowToken ? { flowToken } : {}),
    ...(responseName ? { responseName } : {}),
    fields,
    droppedFields,
  };
}
