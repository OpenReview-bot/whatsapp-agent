import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  isRecord,
  readChoice,
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from './sqlite-values';
import {
  META_FLOW_STATUSES,
  META_FLOW_TARGET_RECORDS,
  metaFlowFromProvider,
  type FlowScreenDefinition,
  type FlowValidationError,
  type MetaFlowRecord,
  type MetaFlowSyncState,
  type MetaFlowTargetRecord,
  type MetaProviderFlow,
} from './meta-flow';

/**
 * #900: durable store and cursor-paginated sync for synced WhatsApp Flows and
 * submission audit receipts (keys/counts/status only — never raw form values).
 */

export interface MetaFlowListPage {
  flows: MetaProviderFlow[];
  nextCursor?: string;
}

export interface MetaFlowSubmissionRecord {
  id: string;
  chatId: string;
  nativeMessageId: string;
  flowId?: string;
  targetRecord?: MetaFlowTargetRecord;
  targetId?: string;
  fieldKeys: string[];
  fieldCount: number;
  droppedFields: number;
  status: 'landed' | 'rejected' | 'disabled' | 'duplicate';
  reason?: string;
  receivedAt: number;
}

const FLOW_COLUMNS = [
  'flow_id', 'name', 'status', 'provider_status', 'categories_json',
  'validation_errors_json', 'entry_screen', 'screens_json',
  'structure_valid', 'structure_errors_json', 'target_record',
  'field_map_json', 'last_synced_at', 'missing_since',
].join(', ');

function parseJsonArray<T>(raw: string | null, guard: (entry: unknown) => entry is T): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(guard) : [];
  } catch {
    return [];
  }
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isValidationError(value: unknown): value is FlowValidationError {
  return isRecord(value) && typeof value.field === 'string' && typeof value.message === 'string';
}

function isScreen(value: unknown): value is FlowScreenDefinition {
  return isRecord(value) && typeof value.id === 'string';
}

function parseFieldMap(raw: string | null): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function mapFlow(raw: unknown): MetaFlowRecord {
  const row = readSqliteRow(raw);
  const entryScreen = readNullableSqliteText(row, 'entry_screen');
  const screensRaw = readNullableSqliteText(row, 'screens_json');
  const targetRaw = readNullableSqliteText(row, 'target_record');
  const fieldMap = parseFieldMap(readNullableSqliteText(row, 'field_map_json'));
  const missingSince = readNullableSqliteNumber(row, 'missing_since');
  return {
    flowId: readSqliteText(row, 'flow_id'),
    name: readSqliteText(row, 'name'),
    status: readChoice(row.status, META_FLOW_STATUSES, 'meta flow status'),
    providerStatus: readSqliteText(row, 'provider_status'),
    categories: parseJsonArray(readNullableSqliteText(row, 'categories_json'), isString),
    validationErrors: parseJsonArray(readNullableSqliteText(row, 'validation_errors_json'), isString),
    ...(entryScreen ? { entryScreen } : {}),
    ...(screensRaw ? { screens: parseJsonArray(screensRaw, isScreen) } : {}),
    structureValid: readSqliteNumber(row, 'structure_valid') !== 0,
    structureErrors: parseJsonArray(readNullableSqliteText(row, 'structure_errors_json'), isValidationError),
    ...(targetRaw ? { targetRecord: readChoice(targetRaw, META_FLOW_TARGET_RECORDS, 'meta flow target record') } : {}),
    ...(fieldMap ? { fieldMap } : {}),
    lastSyncedAt: readSqliteNumber(row, 'last_synced_at'),
    ...(missingSince !== null ? { missingSince } : {}),
  };
}

function mapSubmission(raw: unknown): MetaFlowSubmissionRecord {
  const row = readSqliteRow(raw);
  const flowId = readNullableSqliteText(row, 'flow_id');
  const targetRaw = readNullableSqliteText(row, 'target_record');
  const targetId = readNullableSqliteText(row, 'target_id');
  const reason = readNullableSqliteText(row, 'reason');
  return {
    id: readSqliteText(row, 'id'),
    chatId: readSqliteText(row, 'chat_id'),
    nativeMessageId: readSqliteText(row, 'native_message_id'),
    ...(flowId ? { flowId } : {}),
    ...(targetRaw ? { targetRecord: readChoice(targetRaw, META_FLOW_TARGET_RECORDS, 'meta flow target record') } : {}),
    ...(targetId ? { targetId } : {}),
    fieldKeys: parseJsonArray(readNullableSqliteText(row, 'field_keys_json'), isString),
    fieldCount: readSqliteNumber(row, 'field_count'),
    droppedFields: readSqliteNumber(row, 'dropped_fields'),
    status: readChoice(row.status, ['landed', 'rejected', 'disabled', 'duplicate'] as const, 'meta flow submission status'),
    ...(reason ? { reason } : {}),
    receivedAt: readSqliteNumber(row, 'received_at'),
  };
}

/**
 * Syncs Meta flows via opaque cursor pagination only (never follows paging.next
 * URLs). Complete sync marks missing flows; partial sync never does.
 */
export async function syncMetaFlows(input: {
  client: { listFlows: (options?: { limit?: number; after?: string }) => Promise<MetaFlowListPage> };
  store: MetaFlowStore;
  now?: () => number;
  maxPages?: number;
}): Promise<{ synced: number; complete: boolean; pages: number }> {
  const now = input.now ?? Date.now;
  const maxPages = Math.max(1, Math.min(50, Math.trunc(input.maxPages ?? 20)));
  const byId = new Map<string, MetaFlowRecord>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let complete = false;
  try {
    while (pages < maxPages) {
      const page = await input.client.listFlows({ limit: 100, ...(cursor ? { after: cursor } : {}) });
      pages++;
      const syncedAt = now();
      for (const provider of page.flows) {
        byId.set(provider.flowId, metaFlowFromProvider(provider, syncedAt));
      }
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
        complete = !page.nextCursor;
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  } catch (err) {
    input.store.recordSyncFailure(err instanceof Error ? err.message : 'Meta flow sync failed', now());
    throw err;
  }
  const records = [...byId.values()];
  input.store.applySync(records, now(), complete);
  return { synced: records.length, complete, pages };
}

export class MetaFlowStore {
  constructor(private readonly db: Database) {
    runMigrations(this.db, 'memory.meta-flows', [
      { version: 1, name: 'baseline', up: () => this.init() },
    ]);
  }

  private init(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS meta_flows (
        flow_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_status TEXT NOT NULL,
        categories_json TEXT NOT NULL,
        validation_errors_json TEXT NOT NULL,
        entry_screen TEXT,
        screens_json TEXT,
        structure_valid INTEGER NOT NULL,
        structure_errors_json TEXT NOT NULL,
        target_record TEXT,
        field_map_json TEXT,
        last_synced_at INTEGER NOT NULL,
        missing_since INTEGER
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS meta_flow_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_sync_at INTEGER NOT NULL,
        last_sync_complete INTEGER NOT NULL,
        flow_count INTEGER NOT NULL,
        last_error TEXT,
        last_error_at INTEGER
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS meta_flow_submissions (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        native_message_id TEXT NOT NULL UNIQUE,
        flow_id TEXT,
        flow_token_hash TEXT,
        target_record TEXT,
        target_id TEXT,
        field_keys_json TEXT NOT NULL,
        field_count INTEGER NOT NULL,
        dropped_fields INTEGER NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_meta_flow_submissions_chat
        ON meta_flow_submissions(chat_id, received_at DESC);
    `);
  }

  getFlow(flowId: string): MetaFlowRecord | undefined {
    const row = this.db.query<unknown, [string]>(
      `SELECT ${FLOW_COLUMNS} FROM meta_flows WHERE flow_id = ?`,
    ).get(flowId);
    return row ? mapFlow(row) : undefined;
  }

  listFlows(): MetaFlowRecord[] {
    return this.db.query<unknown, []>(
      `SELECT ${FLOW_COLUMNS} FROM meta_flows ORDER BY name, flow_id`,
    ).all().map(mapFlow);
  }

  getSyncState(): MetaFlowSyncState | undefined {
    const raw = this.db.query<unknown, []>(
      'SELECT last_sync_at, last_sync_complete, flow_count, last_error, last_error_at FROM meta_flow_sync_state WHERE id = 1',
    ).get();
    if (!raw) return undefined;
    const row = readSqliteRow(raw);
    const lastError = readNullableSqliteText(row, 'last_error');
    const lastErrorAt = readNullableSqliteNumber(row, 'last_error_at');
    return {
      lastSyncAt: readSqliteNumber(row, 'last_sync_at'),
      lastSyncComplete: readSqliteNumber(row, 'last_sync_complete') !== 0,
      flowCount: readSqliteNumber(row, 'flow_count'),
      ...(lastError ? { lastError } : {}),
      ...(lastErrorAt !== null ? { lastErrorAt } : {}),
    };
  }

  applySync(records: readonly MetaFlowRecord[], syncedAt: number, complete: boolean): void {
    sqliteTransaction(this.db, 'immediate', () => {
      for (const record of records) {
        // Preserve owner-configured mapping across provider syncs.
        const existing = this.getFlow(record.flowId);
        this.upsert({
          ...record,
          ...(record.targetRecord !== undefined ? {} : existing?.targetRecord ? { targetRecord: existing.targetRecord } : {}),
          ...(record.fieldMap !== undefined ? {} : existing?.fieldMap ? { fieldMap: existing.fieldMap } : {}),
        });
      }
      if (complete) {
        const seen = new Set(records.map((r) => r.flowId));
        for (const existing of this.listFlows()) {
          if (!seen.has(existing.flowId) && existing.missingSince === undefined) {
            this.db.query('UPDATE meta_flows SET missing_since = ? WHERE flow_id = ?')
              .run(syncedAt, existing.flowId);
          }
        }
      }
      this.db.query(`
        INSERT INTO meta_flow_sync_state (id, last_sync_at, last_sync_complete, flow_count, last_error, last_error_at)
        VALUES (1, ?, ?, ?, NULL, NULL)
        ON CONFLICT(id) DO UPDATE SET last_sync_at = excluded.last_sync_at,
          last_sync_complete = excluded.last_sync_complete,
          flow_count = excluded.flow_count, last_error = NULL, last_error_at = NULL
      `).run(syncedAt, complete ? 1 : 0, records.length);
    });
  }

  setMapping(flowId: string, targetRecord: MetaFlowTargetRecord | null, fieldMap: Record<string, string>): MetaFlowRecord | undefined {
    const existing = this.getFlow(flowId);
    if (!existing) return undefined;
    this.db.query('UPDATE meta_flows SET target_record = ?, field_map_json = ? WHERE flow_id = ?')
      .run(targetRecord, Object.keys(fieldMap).length > 0 ? JSON.stringify(fieldMap) : null, flowId);
    return this.getFlow(flowId);
  }

  recordSyncFailure(error: string, at: number): void {
    const bounded = error.slice(0, 500);
    this.db.query(`
      INSERT INTO meta_flow_sync_state (id, last_sync_at, last_sync_complete, flow_count, last_error, last_error_at)
      VALUES (1, 0, 0, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at
    `).run(bounded, at);
  }

  hasSubmission(nativeMessageId: string): boolean {
    const row = this.db.query<unknown, [string]>(
      'SELECT 1 FROM meta_flow_submissions WHERE native_message_id = ? LIMIT 1',
    ).get(nativeMessageId);
    return row !== null;
  }

  recordSubmission(input: {
    id: string;
    chatId: string;
    nativeMessageId: string;
    flowId?: string;
    flowTokenHash?: string;
    targetRecord?: MetaFlowTargetRecord;
    targetId?: string;
    fieldKeys: string[];
    fieldCount: number;
    droppedFields: number;
    status: 'landed' | 'rejected' | 'disabled' | 'duplicate';
    reason?: string;
    receivedAt: number;
  }): boolean {
    const result = this.db.query(`
      INSERT OR IGNORE INTO meta_flow_submissions (
        id, chat_id, native_message_id, flow_id, flow_token_hash, target_record,
        target_id, field_keys_json, field_count, dropped_fields, status, reason, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.chatId,
      input.nativeMessageId,
      input.flowId ?? null,
      input.flowTokenHash ?? null,
      input.targetRecord ?? null,
      input.targetId ?? null,
      JSON.stringify(input.fieldKeys),
      input.fieldCount,
      input.droppedFields,
      input.status,
      input.reason ?? null,
      input.receivedAt,
    );
    return result.changes === 1;
  }

  listSubmissions(limit = 50): MetaFlowSubmissionRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return this.db.query<unknown, [number]>(
      'SELECT id, chat_id, native_message_id, flow_id, target_record, target_id, field_keys_json, field_count, dropped_fields, status, reason, received_at FROM meta_flow_submissions ORDER BY received_at DESC LIMIT ?',
    ).all(bounded).map(mapSubmission);
  }

  private upsert(record: MetaFlowRecord): void {
    this.db.query(`
      INSERT INTO meta_flows (${FLOW_COLUMNS})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(flow_id) DO UPDATE SET
        name = excluded.name, status = excluded.status, provider_status = excluded.provider_status,
        categories_json = excluded.categories_json, validation_errors_json = excluded.validation_errors_json,
        entry_screen = excluded.entry_screen, screens_json = excluded.screens_json,
        structure_valid = excluded.structure_valid, structure_errors_json = excluded.structure_errors_json,
        target_record = excluded.target_record, field_map_json = excluded.field_map_json,
        last_synced_at = excluded.last_synced_at, missing_since = excluded.missing_since
    `).run(
      record.flowId,
      record.name,
      record.status,
      record.providerStatus,
      JSON.stringify(record.categories),
      JSON.stringify(record.validationErrors),
      record.entryScreen ?? null,
      record.screens ? JSON.stringify(record.screens) : null,
      record.structureValid ? 1 : 0,
      JSON.stringify(record.structureErrors),
      record.targetRecord ?? null,
      record.fieldMap ? JSON.stringify(record.fieldMap) : null,
      record.lastSyncedAt,
      record.missingSince ?? null,
    );
  }
}
