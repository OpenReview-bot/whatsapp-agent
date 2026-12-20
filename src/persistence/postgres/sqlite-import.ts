import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPgClient, migratePostgres, type PgClient, type PgTransaction } from './migrate';
import { isSqlRow, readPgInteger, readSqlRow } from './sql-values';
import { openReadOnlyDatabase } from '../sqlite/datastore';
import { DATA_FILES, type DataFileId, type DataFileSpec } from '../sqlite/data-files';

interface TableSpec {
  databaseFile: string;
  table: string;
  columns: readonly string[];
  primaryKey: readonly string[];
  addLegacyBrand?: boolean;
}
const table = (
  file: DataFileId, name: string, columns: string[], primaryKey: string[], addLegacyBrand = false
): TableSpec => ({ databaseFile: DATA_FILES[file].file, table: name, columns, primaryKey, addLegacyBrand });

export const SQLITE_TABLES: readonly TableSpec[] = [
  table('main', 'chats',
    ['id','name','phone_number','unread_count','last_message','last_timestamp','is_group','agent_mode','avatar_url','group_policy',
      'conversation_status','assignee','status_changed_at','resolved_at','reopened_at','reopen_count','lifecycle_version',
      'first_inbound_at','first_response_at','first_response_kind','first_human_response_at'], ['id'], true),
  table('main', 'conversation_lifecycle_events',
    ['id','chat_id','kind','from_status','to_status','assignee','actor','created_at'], ['id'], true),
  table('main', 'messages',
    ['id','chat_id','sender','sender_name','text','timestamp','is_from_me','type','reply_to_id','quoted_json','reactions_json','transcription','status','edited_at','edit_count','deleted_at','media_kind','media_mimetype','media_file_name','media_size_bytes','duration_seconds','waveform_present','location_json','contact_json','live_location_json'], ['id'], true),
  table('main', 'message_edits',
    ['id','chat_id','message_id','kind','previous_text','new_text','actor','edited_at','created_at'], ['id'], true),
  table('main', 'contact_dossiers',
    ['chat_id','name','phone','stage','facts_json','commitments_json','preferred_tone','notes','updated_at'], ['chat_id'], true),
  table('main', 'drafts',
    ['id','chat_id','incoming_message_id','incoming_text','proposed_reply','reasoning','confidence','status','created_at','share_selection'], ['id'], true),
  table('main', 'contact_memories',
    ['id','brand_id','jid','content','created_at'], ['id']),
  table('main', 'webhook_archive',
    ['id','dedupe_key','provider','received_at','signature_valid','status','attempts','replay_count','dropped_count','last_error','reason_code','raw_body','truncated','headers_json','historical','next_attempt_at','processed_at','updated_at'], ['id'], true),
  table('main', 'webhook_archive_contacts',
    ['archive_id','chat_id'], ['archive_id','chat_id'], true),
  table('knowledge', 'brand_sources',
    ['source_id','brand_id','type','locator','authority','locale','retired'], ['source_id']),
  table('knowledge', 'brand_source_versions',
    ['version_id','source_id','hash','current','last_checked'], ['version_id']),
  table('knowledge', 'knowledge_chunks',
    ['id','source_id','version_id','content','location','embedding_json'], ['id']),
  table('actions', 'agent_workflows',
    ['workflow_id','brand_id','contact_id','goal','state','created_at','updated_at'], ['workflow_id']),
  table('actions', 'agent_tool_runs',
    ['brand_id','key','workflow_id','tool_name','input_hash','status','output_json','created_at','updated_at'], ['brand_id','key']),
  table('connectors', 'brand_sheet_connectors',
    ['brand_id','sheet_id','gid','enabled','updated_at'], ['brand_id']),
  table('customers', 'customer_facts',
    ['brand_id','contact_id','key','value','source_message_id','confidence','verified_at','expires_at'], ['brand_id','contact_id','key']),
  table('customers', 'customer_cases',
    ['case_id','brand_id','contact_id','intent','source_message_id','status','provider_receipt_id','updated_at'], ['case_id']),
  table('followups', 'engagement_triggers',
    ['trigger_id','brand_id','contact_id','reason','due_at','source_workflow_id','consent_ref','template_ref','status','receipt_id','updated_at'], ['trigger_id']),
  table('followups', 'engagement_optouts',
    ['brand_id','contact_id','created_at'], ['brand_id','contact_id']),
  table('quality', 'agent_evaluations',
    ['brand_id','scenario_id','intent','resolved','supported','missing_source','question_hash','created_at'], ['brand_id','scenario_id']),
  // #454: receipts migrate with the data so the 24h replay window survives
  // the cutover instead of re-executing writes clients already made.
  table('main', 'idempotency_receipts',
    ['scope','idempotency_key','request_hash','state','status_code','response_json','chat_id','reserved_at','created_at','expires_at'],
    ['scope','idempotency_key']),
  // #451: durable watchdog state migrates with the main store so the recycle
  // cap and alert dedupe survive a move to PostgreSQL.
  table('main', 'transport_health',
    ['id','state','state_changed_at','last_inbound_at','last_receipt_at','alert_active_since','alert_episode_started_at'], ['id']),
  table('main', 'transport_recycle_attempts',
    ['id','attempted_at','reason'], ['id']),
  // #500: the call log migrates with the main store so call history and
  // fallback cooldowns survive the cutover.
  table('main', 'call_log',
    ['call_id','chat_id','caller_jid','direction','is_video','is_group','status','offered_at','updated_at',
      'accepted_at','ended_at','reject_outcome','reject_error','fallback_outcome','fallback_reason',
      'fallback_intent_id','fallback_at'], ['call_id'], true),
  // #321: per-turn rule traces migrate with the main store so the dashboard
  // keeps showing which rules produced each sent reply after the cutover.
  table('main', 'rule_traces',
    ['inbound_message_id','chat_id','trace_json','created_at'], ['inbound_message_id'], true),
  // #504: Chatwoot bridge state migrates with the main store so identity
  // mappings, pending mirror deliveries, and reply-back dedupe survive
  // the cutover instead of re-mirroring history into duplicate conversations.
  table('main', 'chatwoot_settings',
    ['brand_id','enabled','base_url','account_id','inbox_id','default_agent_id','agent_map_json','media_mirror','labels_sync','assignment_sync','status_sync','inbox_routes_json','group_mirror','lid_mirror','snooze_sync','updated_at'], ['brand_id']),
  table('main', 'chatwoot_bridge_state',
    ['brand_id','paused_reason','paused_at','last_error','last_sync_at','bot_sender_id','updated_at'], ['brand_id']),
  table('main', 'chatwoot_mappings',
    ['brand_id','chat_id','contact_id','conversation_id','inbox_id','snooze_until','last_status','labels_json','labels_origin','assignee_local','assignee_origin','status_origin','created_at','updated_at'], ['brand_id','chat_id']),
  table('main', 'chatwoot_message_map',
    ['brand_id','wa_message_id','chatwoot_message_id','chat_id','origin','created_at'], ['brand_id','wa_message_id']),
  table('main', 'chatwoot_outbox',
    ['id','brand_id','idempotency_key','event','chat_id','payload_json','state','attempt_count','next_attempt_at',
      'claim_token','claim_until','last_error','enqueued_at','delivered_at','updated_at'], ['id']),
  table('main', 'chatwoot_inbound',
    ['id','brand_id','delivery_key','event','conversation_id','chatwoot_message_id','state','detail','body_json',
      'received_at','processed_at'], ['id']),
  // #504 depth: staged media (transient, TTL-bound) and the sync audit.
  table('main', 'chatwoot_media_stage',
    ['id','brand_id','chat_id','wa_message_id','kind','mime_type','file_name','bytes','byte_size','created_at','expires_at'], ['id']),
  table('main', 'chatwoot_sync_audit',
    ['id','brand_id','chat_id','kind','origin','detail','created_at'], ['id']),
  // #504 remainder: live mirror sessions migrate so ordering and the
  // rate bound survive the cutover mid-share.
  table('main', 'chatwoot_live_sessions',
    ['brand_id','chat_id','sender_id','direction','sender_name','anchor_wa_message_id','last_sequence','mirrored_latitude','mirrored_longitude',
      'last_latitude','last_longitude','last_mirrored_at','last_update_at','started_at','expires_at','ended_at','updated_at'],
    ['brand_id','chat_id','sender_id']),
  // #504 remainder: owner live-share sessions migrate so an active
  // share keeps its sequence discipline across the cutover.
  table('main', 'live_share_sessions',
    ['id','chat_id','anchor_message_id','state','caption','duration_seconds','started_at','expires_at','ended_at','end_reason',
      'last_sequence','last_client_sequence','last_latitude','last_longitude','last_sent_latitude','last_sent_longitude',
      'last_sent_at','last_update_at','source_kind','source_id','created_at','updated_at'], ['id'])
];

export interface ImportManifest {
  dataDir: string;
  legacyBrand: string;
  sources: { file: string; actualFile: string; exists: boolean }[];
  tables: { table: string; count: number; sha256: string }[];
}
export interface ImportResult { applied: boolean; fingerprint: string; manifest: ImportManifest }

function requireBrand(brand: string): void {
  const hasControlChar = Array.from(brand).some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  if (!brand || brand.length > 128 || hasControlChar || brand.trim() !== brand) {
    throw new Error('Explicit valid --legacy-brand is required for legacy conversations');
  }
}
const ALLOWED_TABLES = new Set(SQLITE_TABLES.map(s => s.table));
const ALLOWED_COLUMNS = new Set([
  ...SQLITE_TABLES.flatMap(s => [...s.columns, ...s.primaryKey]),
  'brand_id'
]);

function quoted(name: string): string {
  if (!ALLOWED_TABLES.has(name) && !ALLOWED_COLUMNS.has(name)) {
    throw new Error(`Unrecognized SQL identifier: ${name}`);
  }
  return '"' + name + '"';
}
function columnNames(spec: TableSpec): string[] {
  return spec.addLegacyBrand ? ['brand_id', ...spec.columns] : [...spec.columns];
}
function numericSafe(value: unknown): unknown {
  // #504: BLOB/BYTEA values (staged media) normalize to base64 so the
  // SQLite source digest and the PostgreSQL read-back digest compare the
  // same bytes regardless of the driver's binary representation.
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (typeof value === 'bigint') {
    const converted = Number(value);
    if (!Number.isSafeInteger(converted)) throw new Error('Unsafe integer in database; aborting import');
    return converted;
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error('Unsafe integer in database; aborting import');
  }
  return value;
}
const NUMERIC_COLUMNS: Record<string, readonly string[]> = {
  chats: ['unread_count','last_timestamp','is_group','status_changed_at','resolved_at','reopened_at','reopen_count','lifecycle_version','first_inbound_at','first_response_at','first_human_response_at'],
  conversation_lifecycle_events: ['created_at'],
  messages: ['timestamp','is_from_me','edited_at','edit_count','deleted_at'],
  message_edits: ['edited_at','created_at'],
  contact_dossiers: ['updated_at'],
  drafts: ['confidence','created_at'],
  rule_traces: ['created_at'],
  contact_memories: ['created_at'],
  brand_sources: ['retired'],
  brand_source_versions: ['current','last_checked'],
  knowledge_chunks: ['id'],
  agent_workflows: ['created_at','updated_at'],
  agent_tool_runs: ['created_at','updated_at'],
  brand_sheet_connectors: ['enabled','updated_at'],
  customer_facts: ['confidence','verified_at','expires_at'],
  customer_cases: ['updated_at'],
  engagement_triggers: ['due_at','updated_at'],
  engagement_optouts: ['created_at'],
  agent_evaluations: ['resolved','supported','created_at'],
  idempotency_receipts: ['status_code','reserved_at','created_at','expires_at'],
  transport_health: ['id','state_changed_at','last_inbound_at','last_receipt_at','alert_active_since','alert_episode_started_at'],
  transport_recycle_attempts: ['attempted_at'],
  call_log: ['is_video','is_group','offered_at','updated_at','accepted_at','ended_at','fallback_at'],
  chatwoot_settings: ['enabled','account_id','inbox_id','default_agent_id','media_mirror','labels_sync','assignment_sync','status_sync','group_mirror','lid_mirror','snooze_sync','updated_at'],
  chatwoot_bridge_state: ['paused_at','last_sync_at','bot_sender_id','updated_at'],
  chatwoot_mappings: ['contact_id','conversation_id','inbox_id','snooze_until','created_at','updated_at'],
  chatwoot_message_map: ['chatwoot_message_id','created_at'],
  chatwoot_outbox: ['attempt_count','next_attempt_at','claim_until','enqueued_at','delivered_at','updated_at'],
  chatwoot_inbound: ['conversation_id','chatwoot_message_id','received_at','processed_at'],
  chatwoot_media_stage: ['byte_size','created_at','expires_at'],
  chatwoot_sync_audit: ['created_at'],
  chatwoot_live_sessions: ['last_sequence','mirrored_latitude','mirrored_longitude','last_latitude','last_longitude','last_mirrored_at','last_update_at','started_at','expires_at','ended_at','updated_at'],
  live_share_sessions: ['duration_seconds','started_at','expires_at','ended_at','last_sequence','last_client_sequence','last_latitude','last_longitude','last_sent_latitude','last_sent_longitude','last_sent_at','last_update_at','created_at','updated_at']
};
function pgField(spec: TableSpec, column: string, value: unknown): unknown {
  if (typeof value === 'string' && NUMERIC_COLUMNS[spec.table]?.includes(column)) {
    const number = Number(value);
    if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
      throw new Error(`Unsafe numeric value from PostgreSQL in ${spec.table}.${column}`);
    }
    return number;
  }
  return numericSafe(value);
}
function hashRow(hash: ReturnType<typeof createHash>, values: unknown[]): void {
  hash.update(JSON.stringify(values.map(numericSafe)) + '\n');
}
function sourceValues(spec: TableSpec, row: Record<string, unknown>, brand: string): unknown[] {
  return columnNames(spec).map(col => col === 'brand_id' && spec.addLegacyBrand ? brand : numericSafe(row[col]));
}
const LEGACY_CHAT_DEFAULTS: Readonly<Partial<Record<string, string>>> = {
  conversation_status: "'open'",
  reopen_count: '0',
  lifecycle_version: '0',
};
// #504 depth: a slice-1 (chatwoot v1) source lacks the depth columns; the
// PG columns are NOT NULL, so the import supplies the same defaults the
// SQLite migration would have written.
const CHATWOOT_DEPTH_DEFAULTS: Readonly<Record<string, Readonly<Partial<Record<string, string>>>>> = {
  chatwoot_settings: {
    default_agent_id: '0', agent_map_json: "'{}'",
    media_mirror: '1', labels_sync: '1', assignment_sync: '1', status_sync: '1',
    // #504 final: a pre-final source lacks the routing/toggle columns.
    inbox_routes_json: "'[]'", group_mirror: '0', lid_mirror: '1', snooze_sync: '1',
  },
  // #504 remainder: a pre-direction source mirrors only incoming shares.
  chatwoot_live_sessions: { direction: "'incoming'" },
};
function sourceColumns(db: Database, tableName: string): Set<string> {
  return new Set(
    db.query(`PRAGMA table_info(${quoted(tableName)})`).all()
      .map((value) => readSqlRow(value).name)
      .filter((name): name is string => typeof name === 'string'),
  );
}
function* getSourceRows(db: Database, spec: TableSpec): Iterable<Record<string, unknown>> {
  if (!ALLOWED_TABLES.has(spec.table)) {
    throw new Error(`Table not allowed: ${spec.table}`);
  }
  const existing = sourceColumns(db, spec.table);
  if (spec.table === 'conversation_lifecycle_events' && existing.size === 0 && isPreLifecycleSource(db)) return;
  if (spec.table === 'call_log' && existing.size === 0 && isPreCallLogSource(db)) return;
  if (spec.table === 'rule_traces' && existing.size === 0 && isPreRuleTraceSource(db)) return;
  if (spec.table === 'message_edits' && existing.size === 0 && isPreEditDeleteSource(db)) return;
  if (spec.table.startsWith('chatwoot_') && existing.size === 0 && isPreChatwootSource(db)) return;
  if ((spec.table === 'chatwoot_media_stage' || spec.table === 'chatwoot_sync_audit') && existing.size === 0 && isPreChatwootDepthSource(db)) return;
  if (spec.table === 'chatwoot_live_sessions' && existing.size === 0 && isPreChatwootLiveSource(db)) return;
  if (spec.table === 'live_share_sessions' && existing.size === 0 && isPreLiveShareSource(db)) return;
  const columns = spec.columns.map((col) => {
    if (existing.has(col)) return quoted(col);
    const fallback = spec.table === 'chats' ? LEGACY_CHAT_DEFAULTS[col] : CHATWOOT_DEPTH_DEFAULTS[spec.table]?.[col];
    return `${fallback ?? 'NULL'} AS ${quoted(col)}`;
  }).join(', ');
  const keys = spec.primaryKey.map(quoted).join(', ');
  const selectQuery = `SELECT ${columns} FROM ${quoted(spec.table)} ORDER BY ${keys}`;
  for (const row of db.query(selectQuery).iterate()) yield readSqlRow(row);
}
function sourceTableDigest(db: Database, spec: TableSpec, brand: string): { count: number; sha256: string } {
  const hash = createHash('sha256');
  let count = 0;
  for (const row of getSourceRows(db, spec)) {
    hashRow(hash, sourceValues(spec, row, brand));
    count++;
  }
  return { count, sha256: hash.digest('hex') };
}
function openReadonly(dataDir: string, filename: string): Database {
  const sourcePath = join(dataDir, filename);
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new Error(`SQLite source disappeared: ${filename}`);
  }
  const db = openReadOnlyDatabase(sourcePath);
  const check = db.query('PRAGMA quick_check').get();
  if (!isSqlRow(check) || Object.values(check)[0] !== 'ok') {
    db.close();
    throw new Error(`SQLite integrity check failed: ${filename}`);
  }
  const violations = db.query('PRAGMA foreign_key_check').all();
  if (violations.length) {
    db.close();
    throw new Error(`SQLite foreign key check failed: ${filename}`);
  }
  return db;
}
function isPreLifecycleSource(db: Database): boolean {
  const columns = sourceColumns(db, 'chats');
  return columns.size > 0 && Object.keys(LEGACY_CHAT_DEFAULTS).every(name => !columns.has(name));
}
function isPreRuleTraceSource(db: Database): boolean {
  // A source the #321 app never opened records memory.core below version 7
  // (or has no version record at all); version 7 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 7;
}
function isPreEditDeleteSource(db: Database): boolean {
  // A source the #495 app never opened records memory.core below version 9
  // (or has no version record at all); version 9 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 9;
}
function isPreChatwootSource(db: Database): boolean {
  // A source the #504 app never opened has neither the bridge tables nor a
  // chatwoot schema version record; a recorded chatwoot version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'chatwoot'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreChatwootDepthSource(db: Database): boolean {
  // A slice-1 source records chatwoot schema version 1; the depth tables
  // arrive with version 2. Version 2 without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'chatwoot'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 2;
}
function isPreChatwootLiveSource(db: Database): boolean {
  // Live sessions arrive with chatwoot schema version 4; an earlier
  // recorded version without the table is a pre-live source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'chatwoot'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 4;
}
function isPreLiveShareSource(db: Database): boolean {
  // Owner share sessions arrive with memory.core version 11; an earlier
  // recorded version without the table is a pre-share source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 11;
}
function isPreCallLogSource(db: Database): boolean {
  // A source the #500 app never opened has neither the table nor its schema
  // version record; a recorded calls.log version without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'calls.log'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function assertSourceTables(db: Database, filename: string): void {
  const names = db.query("SELECT name FROM sqlite_master WHERE type='table'").all();
  const found = new Set(names.map(value => {
    const { name } = readSqlRow(value);
    if (typeof name !== 'string') throw new Error(`Invalid SQLite table name in ${filename}`);
    return name;
  }));
  const known = new Set(SQLITE_TABLES.filter(t => t.databaseFile === filename).map(t => t.table));
  for (const expected of known) {
    if (expected === 'conversation_lifecycle_events' && !found.has(expected) && isPreLifecycleSource(db)) continue;
    if (expected === 'call_log' && !found.has(expected) && isPreCallLogSource(db)) continue;
    if (expected === 'rule_traces' && !found.has(expected) && isPreRuleTraceSource(db)) continue;
    if (expected === 'message_edits' && !found.has(expected) && isPreEditDeleteSource(db)) continue;
    if (expected.startsWith('chatwoot_') && !found.has(expected) && isPreChatwootSource(db)) continue;
    if ((expected === 'chatwoot_media_stage' || expected === 'chatwoot_sync_audit') && !found.has(expected) && isPreChatwootDepthSource(db)) continue;
    if (expected === 'chatwoot_live_sessions' && !found.has(expected) && isPreChatwootLiveSource(db)) continue;
    if (expected === 'live_share_sessions' && !found.has(expected) && isPreLiveShareSource(db)) continue;
    if (!found.has(expected)) throw new Error(`Missing expected SQLite table ${filename} / ${expected}`);
  }
  // An import receipt must account for every durable source table, even a
  // newly introduced one that has zero rows. Only SQLite bookkeeping, the schema
  // version record and the rebuildable knowledge FTS5 virtual table/shadow tables are exempt.
  const unknown = [...found].filter(name =>
    !known.has(name) && !name.startsWith('sqlite_') && name !== 'schema_migrations' &&
    !(filename === DATA_FILES.knowledge.file &&
      (name === 'knowledge_fts' || name.startsWith('knowledge_fts_')))
  );
  if (unknown.length) {
    throw new Error(`Unaccounted SQLite tables in ${filename}: ${unknown.toSorted().join(', ')}; extend the PostgreSQL schema and importer before migration`);
  }
}
/** A store's data under its older file name, from the data file registry. */
const REGISTERED_FILES: readonly DataFileSpec[] = Object.values(DATA_FILES);
const SOURCE_ALIASES: Record<string, string> = Object.fromEntries(
  REGISTERED_FILES.flatMap((spec) => spec.legacyName ? [[spec.file, spec.legacyName] as const] : [])
);
function resolveSource(dataDir: string, file: string): ImportManifest['sources'][number] {
  const alias = SOURCE_ALIASES[file];
  const canonicalExists = existsSync(join(dataDir, file));
  const aliasExists = Boolean(alias && existsSync(join(dataDir, alias)));
  if (canonicalExists && aliasExists) {
    throw new Error(`Ambiguous SQLite sources: both ${file} and ${alias} exist; inspect and consolidate them before migration`);
  }
  const actualFile = alias && aliasExists ? alias : file;
  return {file, actualFile, exists: canonicalExists || aliasExists};
}
export function inspectSqliteSources({ dataDir, legacyBrand }: {dataDir: string; legacyBrand: string}): ImportManifest {
  requireBrand(legacyBrand);
  const directory = resolve(dataDir);
  const files = [...new Set(SQLITE_TABLES.map(t => t.databaseFile))];
  const knownFilenames = new Set([...files, ...Object.values(SOURCE_ALIASES)]);
  const unknownFiles = readdirSync(directory).filter(filename =>
    /\.(?:db|sqlite)$/i.test(filename) && !knownFilenames.has(filename)
  );
  if (unknownFiles.length) {
    throw new Error(`Unaccounted SQLite source files: ${unknownFiles.toSorted().join(', ')}; extend the importer before migration`);
  }
  const sources = files.map(file => resolveSource(directory, file));
  if (!sources.some(source => source.exists)) throw new Error('No existing SQLite source databases found');
  const summaries: ImportManifest['tables'] = [];
  for (const source of sources) {
    if (!source.exists) {
      for (const spec of SQLITE_TABLES.filter(t => t.databaseFile === source.file)) {
        summaries.push({table: spec.table, count: 0, sha256: createHash('sha256').digest('hex')});
      }
      continue;
    }
    const db = openReadonly(directory, source.actualFile);
    try {
      db.run('BEGIN');
      assertSourceTables(db, source.file);
      for (const spec of SQLITE_TABLES.filter(t => t.databaseFile === source.file)) {
        summaries.push({table: spec.table, ...sourceTableDigest(db, spec, legacyBrand)});
      }
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  return { dataDir: directory, legacyBrand, sources, tables: summaries };
}
export function getImportFingerprint(manifest: ImportManifest, maxDepth = 1): string {
  if (maxDepth < 1) return '';
  // A fingerprint must be portable between directories on different hosts.
  return createHash('sha256').update(JSON.stringify({
    brand: manifest.legacyBrand,
    sources: manifest.sources,
    tables: manifest.tables
  })).digest('hex');
}
function sameTableDigests(a: ImportManifest, b: ImportManifest): boolean {
  return getImportFingerprint(a) === getImportFingerprint(b);
}
async function targetDigest(tx: PgTransaction, spec: TableSpec): Promise<{count: number; sha256: string}> {
  const cols = columnNames(spec).map(quoted).join(', ');
  const keys = [...(spec.addLegacyBrand ? ['brand_id'] : []), ...spec.primaryKey];
  // SQLite default BINARY comparison follows UTF-8 byte order; PostgreSQL's
  // "C" collation keeps the same ordering for deterministic fingerprints.
  const order = keys.map(key => key === 'id' && (spec.table === 'knowledge_chunks' || spec.table === 'transport_health')
    ? quoted(key) : `${quoted(key)} COLLATE "C"`).join(', ');
  const hash = createHash('sha256');
  let count = 0;
  let cursor: unknown[] | undefined;
  const PAGE = 250;
  while (true) {
    const params = cursor ? [...cursor, PAGE] : [PAGE];
    const where = cursor
      ? `WHERE (${order}) > (${cursor.map((_, i) => '$' + (i + 1)).join(', ')}) `
      : '';
    const rows = await tx.unsafe(
      `SELECT ${cols} FROM wa_agent.${quoted(spec.table)} ${where}ORDER BY ${order} LIMIT $${params.length}`,
      params
    );
    for (const row of rows) {
      hashRow(hash, columnNames(spec).map(name => pgField(spec, name, row[name])));
      count++;
    }
    if (rows.length < PAGE) break;
    const lastRow = rows[rows.length - 1];
    if (!lastRow) break;
    cursor = keys.map(key => lastRow[key]);
  }
  return { count, sha256: hash.digest('hex') };
}
async function writeSource(tx: PgTransaction, spec: TableSpec, dataDir: string, brand: string, filename: string): Promise<void> {
  const db = openReadonly(dataDir, filename);
  try {
    db.run('BEGIN');
    const columns = columnNames(spec);
    const batch: unknown[][] = [];
    const insertBatch = async () => {
      if (!batch.length) return;
      const placeholders: string[] = [];
      const params: unknown[] = [];
      for (const row of batch) {
        placeholders.push('(' + row.map(value => {
          params.push(value);
          return '$' + params.length;
        }).join(', ') + ')');
      }
      await tx.unsafe(
        `INSERT INTO wa_agent.${quoted(spec.table)} (${columns.map(quoted).join(', ')}) VALUES ${placeholders.join(', ')}`,
        params
      );
      batch.length = 0;
    };
    for (const row of getSourceRows(db, spec)) {
      // Digests compare base64 (numericSafe); the INSERT binds real bytes
      // for BYTEA columns so PostgreSQL stores the media, not its encoding.
      const values = sourceValues(spec, row, brand).map((value, index) =>
        spec.table === 'chatwoot_media_stage' && columns[index] === 'bytes' && typeof value === 'string'
          ? Buffer.from(value, 'base64')
          : value);
      batch.push(values);
      if (batch.length === 100) await insertBatch();
    }
    await insertBatch();
    db.run('COMMIT');
  } catch (error) {
    db.run('ROLLBACK');
    throw error;
  } finally { db.close(); }
}
export async function importSqliteToPostgres(options: {
  dataDir: string; legacyBrand: string; apply: boolean; client?: PgClient; databaseUrl?: string;
}): Promise<ImportResult> {
  const manifest = inspectSqliteSources(options);
  const fingerprint = getImportFingerprint(manifest);
  if (!options.apply) return {applied: false, fingerprint, manifest};
  const client = options.client ?? createPgClient(options.databaseUrl ?? process.env.DATABASE_URL ?? '');
  const ownsClient = !options.client;
  try {
    await migratePostgres(client);
    await client.begin(async tx => {
      await tx.unsafe('SELECT pg_advisory_xact_lock(20261106, 2)');
      const previous = await tx.unsafe('SELECT fingerprint FROM wa_agent.data_imports LIMIT 1');
      if (previous.length) throw new Error('Target already contains a data import; refusing to overwrite');
      for (const spec of SQLITE_TABLES) {
        const rows = await tx.unsafe(`SELECT COUNT(*) AS count FROM wa_agent.${quoted(spec.table)}`);
        if (readPgInteger(rows[0]?.count, 'count') !== 0) {
          throw new Error(`Target table ${spec.table} is not empty; refusing to overwrite`);
        }
      }
      for (const spec of SQLITE_TABLES) {
        const source = manifest.sources.find(s => s.file === spec.databaseFile);
        if (source?.exists) {
          await writeSource(tx, spec, manifest.dataDir, manifest.legacyBrand, source.actualFile);
        }
      }
      // Explicit IDs were imported into an identity column; advance its next value.
      await tx.unsafe(`SELECT setval(pg_get_serial_sequence('wa_agent.knowledge_chunks', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM wa_agent.knowledge_chunks), 0), 1), true)`);
      const after = inspectSqliteSources(options);
      if (!sameTableDigests(manifest, after)) {
        throw new Error('SQLite sources changed during import; stop all writers and retry');
      }
      for (const expected of manifest.tables) {
        const spec = SQLITE_TABLES.find(t => t.table === expected.table);
        if (!spec) throw new Error(`Unknown SQLite table spec: ${expected.table}`);
        const actual = await targetDigest(tx, spec);
        if (actual.count !== expected.count || actual.sha256 !== expected.sha256) {
          throw new Error(`PostgreSQL verification mismatch for ${expected.table}`);
        }
      }
      await tx.unsafe(
        'INSERT INTO wa_agent.data_imports(fingerprint, legacy_brand_id, manifest_json, imported_at) VALUES ($1,$2,$3,$4)',
        [fingerprint, manifest.legacyBrand, JSON.stringify({sources:manifest.sources,tables:manifest.tables}), Date.now()]
      );
    });
    return {applied: true, fingerprint, manifest};
  } finally {
    if (ownsClient) await client.close?.();
  }
}
