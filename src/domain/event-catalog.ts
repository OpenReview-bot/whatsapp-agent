/**
 * #492: the transport event catalog — one typed taxonomy for every event
 * external integrators can subscribe to, emitted once and fanned out to
 * webhook endpoints (per-endpoint filter through the durable outbox), SSE
 * (same event name + envelope), and the delivery log.
 *
 * This module is the single source of truth: `WEBHOOK_EVENTS` in
 * `src/crm/types.ts` re-exports `CATALOG_EVENT_NAMES`, endpoint validation,
 * the UI picker, and the MCP webhook tools all read this catalog.
 *
 * Envelope contract (version 1): every catalog emission carries
 * `{ event, version: 1, occurredAt, source, chatId?, data: {...} }` AND the
 * legacy payload fields at the top level, so existing consumers reading
 * `data.<field>` on the signed webhook body keep working unchanged.
 *
 * Boundary: internal-only SSE events (`draft_updated`, `agent_thought`, …)
 * stay internal; parity applies to catalog events only. `message.edited`
 * carries the corrected text only; `message.deleted` carries no text at
 * all, so retracted content never reaches integrators (#495).
 * `presence.updated` and `call.received` are defined with schemas so the
 * sibling lanes (#508/#496, #500) wire their emitters against a stable
 * contract after this catalog merges.
 */
import { MESSAGING_EVENTS } from './event-catalog-entries-messaging';
import { GROUP_AND_LABEL_EVENTS } from './event-catalog-entries-groups';
import { OPERATIONS_EVENTS } from './event-catalog-entries-operations';

export type CatalogSource = 'baileys' | 'meta-cloud' | 'crm';

export interface CatalogField {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'string|null';
  required?: boolean;
  /** Closed value set for string fields, when the contract is an enum. */
  values?: readonly string[];
}

export interface CatalogEntry {
  name: string;
  version: 1;
  description: string;
  sources: readonly CatalogSource[];
  fields: readonly CatalogField[];
  sample: Record<string, unknown>;
}

export const EVENT_CATALOG = [
  ...MESSAGING_EVENTS,
  ...GROUP_AND_LABEL_EVENTS,
  ...OPERATIONS_EVENTS,
] as const satisfies readonly CatalogEntry[];

export type CatalogEventName = (typeof EVENT_CATALOG)[number]['name'];
export const CATALOG_EVENT_NAMES: readonly CatalogEventName[] = EVENT_CATALOG.map((entry) => entry.name);

const ENTRY_BY_NAME = new Map<string, CatalogEntry>(EVENT_CATALOG.map((entry) => [entry.name, entry]));

export function isCatalogEvent(value: unknown): value is CatalogEventName {
  return typeof value === 'string' && ENTRY_BY_NAME.has(value);
}

export function catalogEntry(name: CatalogEventName): CatalogEntry {
  const entry = ENTRY_BY_NAME.get(name);
  if (!entry) throw new Error(`Unknown catalog event: ${name}`);
  return entry;
}

/** Public catalog view for API/UI/MCP surfaces: no sample payloads, no internals. */
export function publicEventCatalog(): Array<{
  name: string; version: number; description: string; sources: readonly CatalogSource[];
  fields: Array<{ name: string; required: boolean }>;
}> {
  return EVENT_CATALOG.map((entry) => ({
    name: entry.name,
    version: entry.version,
    description: entry.description,
    sources: entry.sources,
    fields: catalogEntry(entry.name).fields.map((field) => ({ name: field.name, required: field.required === true })),
  }));
}

export function catalogSampleData(name: CatalogEventName): Record<string, unknown> {
  return { ...catalogEntry(name).sample };
}

const SECRET_KEY = /token|secret|passw|authorization|api[-_]?key|qrdataurl|pairingcode|appsecret|credential|invite[-_]?code/i;

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 4) return undefined;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      const clean = sanitizeValue(item, depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return value;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strip secret-shaped fields (tokens, QR/pairing credentials) from catalog data, recursively. */
export function sanitizeCatalogData(data: Record<string, unknown>): Record<string, unknown> {
  const clean = sanitizeValue(data, 0);
  return isRecordValue(clean) ? clean : {};
}

function fieldTypeOk(field: CatalogField, value: unknown): boolean {
  switch (field.type) {
    case 'string': return typeof value === 'string' && value.length > 0;
    case 'string|null': return value === null || typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    default: return false;
  }
}

export function validateCatalogData(
  name: CatalogEventName,
  data: Record<string, unknown>,
): { ok: true } | { ok: false; field: string } {
  for (const field of catalogEntry(name).fields) {
    const value = data[field.name];
    if (value === undefined) {
      if (field.required) return { ok: false, field: field.name };
      continue;
    }
    if (!fieldTypeOk(field, value)) return { ok: false, field: field.name };
    if (field.values && typeof value === 'string' && !field.values.includes(value)) {
      return { ok: false, field: field.name };
    }
  }
  return { ok: true };
}

export interface CatalogEnvelope {
  event: CatalogEventName;
  version: 1;
  occurredAt: string;
  source: CatalogSource;
  chatId?: string;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

export function isCatalogEnvelope(value: unknown): value is CatalogEnvelope {
  if (!isRecordValue(value)) return false;
  return isCatalogEvent(value.event) && value.version === 1 &&
    typeof value.occurredAt === 'string' && isRecordValue(value.data);
}

/**
 * Build the versioned envelope. Legacy payload fields stay at the top level
 * (existing `data.<field>` readers keep working) and are mirrored under
 * `data`; envelope keys win on collision.
 */
export function buildCatalogEnvelope(
  event: CatalogEventName,
  data: Record<string, unknown>,
  { source = 'crm', occurredAtMs = Date.now() }: { source?: CatalogSource; occurredAtMs?: number } = {},
): CatalogEnvelope {
  const clean = sanitizeCatalogData(data);
  const chatId = typeof clean.chatId === 'string' ? clean.chatId : undefined;
  return {
    ...clean,
    event,
    version: 1,
    occurredAt: new Date(occurredAtMs).toISOString(),
    source,
    ...(chatId ? { chatId } : {}),
    data: clean,
  };
}

export interface CatalogEmission {
  event: CatalogEventName;
  data: Record<string, unknown>;
}

export * from './event-catalog-message-mappers';
export * from './event-catalog-platform-mappers';
