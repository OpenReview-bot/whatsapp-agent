import { existsSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Database } from 'bun:sqlite';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { existingDataFilePath, type DataFileId } from './sqlite/data-files';

/**
 * #929 part 1: a portable, secret-free export the owner can keep or move. Unlike the disaster
 * backup (#249), it never carries the WhatsApp session, keys, tokens or connector settings: only the
 * tables and columns listed here are read, and a JSON column keeps only the nested keys listed for
 * it, at any depth. Anything not on the list is left out, so a new secret column stays out by
 * default. Inspired by matheusmongarde/zapflow (MIT).
 */
export const PORTABLE_EXPORT_FORMAT = 'fable-whatsapp-portable';
export const PORTABLE_EXPORT_VERSION = 1;
/** The largest export file a restore will open, compressed. */
export const MAX_PORTABLE_EXPORT_BYTES = 200 * 1024 * 1024;
/** The largest it may grow to once unpacked, so a small file can't expand without bound. */
export const MAX_PORTABLE_EXPORT_UNPACKED_BYTES = 1024 * 1024 * 1024;

export interface PortableTable {
  readonly file: DataFileId;
  readonly table: string;
  readonly columns: readonly string[];
  /** JSON text columns, each with the nested keys it may keep; scalars and arrays pass through. */
  readonly json?: Readonly<Record<string, readonly string[]>>;
}

/** What the owner's export holds. Every column is named; nothing else is read. */
export const PORTABLE_TABLES: readonly PortableTable[] = [
  { file: 'main', table: 'chats', columns: ['id', 'name', 'phone_number', 'is_group', 'conversation_status', 'last_timestamp', 'first_inbound_at'] },
  {
    file: 'main', table: 'messages',
    columns: ['id', 'chat_id', 'sender', 'sender_name', 'text', 'timestamp', 'is_from_me', 'type', 'reply_to_id', 'transcription',
      'edited_at', 'deleted_at', 'media_kind', 'media_mimetype', 'media_file_name', 'media_size_bytes', 'duration_seconds'],
  },
  { file: 'main', table: 'conversation_notes', columns: ['id', 'chat_id', 'author_id', 'body', 'created_at', 'updated_at'] },
  { file: 'main', table: 'contact_agreements', columns: ['id', 'chat_id', 'kind', 'body', 'author_id', 'status', 'created_at', 'closed_at', 'closed_by'] },
  { file: 'main', table: 'crm_tags', columns: ['id', 'brand_id', 'name', 'color', 'created_at'] },
  { file: 'main', table: 'crm_contact_tags', columns: ['brand_id', 'chat_id', 'tag_id', 'created_at'] },
  {
    file: 'main', table: 'crm_custom_fields',
    columns: ['id', 'brand_id', 'key', 'label', 'type', 'help_text', 'required', 'options_json', 'position', 'archived_at', 'created_at', 'updated_at'],
    json: { options_json: [] },
  },
  { file: 'main', table: 'crm_custom_field_values', columns: ['brand_id', 'chat_id', 'field_id', 'value_json', 'updated_at'], json: { value_json: [] } },
  { file: 'main', table: 'crm_quick_replies', columns: ['id', 'brand_id', 'title', 'shortcut', 'content_text', 'category', 'created_at', 'updated_at'] },
  {
    file: 'salesCatalog', table: 'sales_catalog',
    columns: ['brand_id', 'sku', 'name', 'category', 'price_cents', 'currency', 'stock_count', 'benefits_json', 'anchor_price_cents', 'active', 'updated_at'],
    json: { benefits_json: [] },
  },
  {
    file: 'salesPipeline', table: 'sales_delivery_zones',
    columns: ['id', 'brand_id', 'name', 'normalized_name', 'aliases_json', 'fee_minor', 'currency', 'free_above_minor', 'estimated_minutes', 'archived_at', 'created_at', 'updated_at'],
    json: { aliases_json: [] },
  },
];

type Cell = unknown;
export interface PortableExport {
  readonly format: typeof PORTABLE_EXPORT_FORMAT;
  readonly version: typeof PORTABLE_EXPORT_VERSION;
  /** The install the export came from; a restore refuses another install's file. */
  readonly installId: string;
  readonly createdAt: number;
  readonly tables: Readonly<Record<string, ReadonlyArray<Readonly<Record<string, Cell>>>>>;
}

/** Keeps only the listed keys of every object, at any depth; arrays and scalars pass through. */
export function stripToAllowlist(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => stripToAllowlist(item, keys));
  if (value === null || typeof value !== 'object') return value;
  const kept: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) if (keys.has(key)) kept[key] = stripToAllowlist(inner, keys);
  return kept;
}

function jsonCell(raw: unknown, keys: ReadonlySet<string>): unknown {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.stringify(stripToAllowlist(JSON.parse(raw), keys));
  } catch {
    // Text that isn't JSON can't be filtered key by key, so it is left out.
    return null;
  }
}

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

function readTable(db: Database, spec: PortableTable): Array<Record<string, Cell>> {
  const present = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${quoteIdent(spec.table)})`).all().map((row) => row.name));
  const columns = spec.columns.filter((column) => present.has(column));
  if (columns.length === 0) return [];
  const rows = db.query<Record<string, unknown>, []>(`SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(spec.table)}`).all();
  const jsonKeys = Object.fromEntries(Object.entries(spec.json ?? {}).map(([column, keys]) => [column, new Set(keys)]));
  return rows.map((row) => Object.fromEntries(columns.map((column) => {
    const keys = jsonKeys[column];
    return [column, keys ? jsonCell(row[column], keys) : row[column] ?? null];
  })));
}

/** Reads the listed tables from a data directory; a missing file or table exports as empty. */
export function buildPortableExport(input: { dataDir: string; installId: string; now?: number; tables?: readonly PortableTable[] }): PortableExport {
  const tables: Record<string, Array<Record<string, Cell>>> = {};
  const specs = input.tables ?? PORTABLE_TABLES;
  for (const file of new Set(specs.map((spec) => spec.file))) {
    const path = existingDataFilePath(file, input.dataDir);
    const fileSpecs = specs.filter((spec) => spec.file === file);
    if (path === ':memory:' || !existsSync(path)) {
      for (const spec of fileSpecs) tables[spec.table] = [];
      continue;
    }
    const db = openReadOnlyDatabase(path);
    try {
      const existing = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
      for (const spec of fileSpecs) tables[spec.table] = existing.has(spec.table) ? readTable(db, spec) : [];
    } finally {
      db.close();
    }
  }
  return { format: PORTABLE_EXPORT_FORMAT, version: PORTABLE_EXPORT_VERSION, installId: input.installId, createdAt: input.now ?? Date.now(), tables };
}

export function encodePortableExport(data: PortableExport): Uint8Array {
  return gzipSync(JSON.stringify(data));
}

export class PortableExportError extends Error {}

/** Opens an export file, checking its size before and after unpacking, and its format. */
export function decodePortableExport(bytes: Uint8Array): PortableExport {
  if (bytes.byteLength > MAX_PORTABLE_EXPORT_BYTES) throw new PortableExportError('export file is too large');
  let text: string;
  try {
    text = gunzipSync(bytes, { maxOutputLength: MAX_PORTABLE_EXPORT_UNPACKED_BYTES }).toString('utf8');
  } catch {
    throw new PortableExportError('export file is not a readable gzip file, or unpacks too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PortableExportError('export file is not JSON');
  }
  if (!isPortableExport(parsed)) throw new PortableExportError('export file is not a portable export of a version this install reads');
  return parsed;
}

function isPortableExport(value: unknown): value is PortableExport {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record: Record<string, unknown> = { ...value };
  const tables = record.tables;
  return record.format === PORTABLE_EXPORT_FORMAT && record.version === PORTABLE_EXPORT_VERSION
    && typeof record.installId === 'string' && record.installId.length > 0 && typeof record.createdAt === 'number'
    && tables !== null && typeof tables === 'object' && !Array.isArray(tables)
    && Object.values(tables).every((rows) => Array.isArray(rows) && rows.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row)));
}
