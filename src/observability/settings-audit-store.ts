import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  isRecord,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
} from '../domain/sqlite-values';
import {
  computeAuditDiff,
  isAuditAction,
  isAuditResourceType,
  normalizeAuditActor,
  normalizeAuditResourceId,
  normalizeAuditSummary,
  type AuditAction,
  type AuditEntry,
  type AuditFieldDiff,
  type AuditRecorder,
  type AuditResourceType,
  type RecordAuditInput,
} from './settings-audit';

export interface AuditListQuery {
  readonly resourceType?: AuditResourceType;
  readonly resourceId?: string;
  readonly action?: AuditAction;
  readonly limit?: number;
  readonly beforeCreatedAt?: number;
  readonly beforeId?: string;
}

export interface AuditCursor {
  readonly createdAt: number;
  readonly id: string;
}

export interface AuditListResult {
  readonly entries: AuditEntry[];
  readonly nextCursor: AuditCursor | null;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function parseDiffs(raw: string): AuditFieldDiff[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: AuditFieldDiff[] = [];
    for (const item of parsed) {
      if (!isRecord(item) || typeof item.field !== 'string') continue;
      out.push({ field: item.field, from: item.from ?? null, to: item.to ?? null });
    }
    return out;
  } catch {
    return [];
  }
}

function rowToEntry(value: unknown): AuditEntry {
  const row = readSqliteRow(value);
  const rawType = readSqliteText(row, 'resource_type');
  const rawAction = readSqliteText(row, 'action');
  if (!isAuditResourceType(rawType)) throw new TypeError(`Invalid audit resource_type: ${rawType}`);
  if (!isAuditAction(rawAction)) throw new TypeError(`Invalid audit action: ${rawAction}`);
  const summary = readNullableSqliteText(row, 'summary');
  return {
    id: readSqliteText(row, 'id'),
    createdAt: readSqliteNumber(row, 'created_at'),
    actor: readSqliteText(row, 'actor'),
    resourceType: rawType,
    resourceId: readSqliteText(row, 'resource_id'),
    action: rawAction,
    diffs: parseDiffs(readSqliteText(row, 'diffs_json')),
    ...(summary !== null ? { summary } : {}),
  };
}

/**
 * Append-only SQLite store for unified operator settings/resource audit diffs.
 * Exposes no update or delete methods; SQLite rejects row updates via trigger,
 * while old rows are aged out solely by the retention sweep (#452).
 */
/** #930: the hash chain a settings change is also written to. */
export interface SettingsChangeChain {
  recordChange(entry: { actor: string; action: string; entity: string; entityId: string }, before: unknown, after: unknown): unknown;
}

export class SettingsAuditStore implements AuditRecorder {
  private chain?: SettingsChangeChain;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    runMigrations(this.db, 'settings_audit', [
      {
        version: 1,
        name: 'baseline',
        up: (migrationDb) => {
          migrationDb.run(`
            CREATE TABLE IF NOT EXISTS settings_audit_log (
              id TEXT PRIMARY KEY,
              created_at INTEGER NOT NULL,
              actor TEXT NOT NULL,
              resource_type TEXT NOT NULL,
              resource_id TEXT NOT NULL,
              action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete', 'sync')),
              diffs_json TEXT NOT NULL,
              summary TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_settings_audit_created
              ON settings_audit_log (created_at DESC, id DESC);
            CREATE INDEX IF NOT EXISTS idx_settings_audit_resource
              ON settings_audit_log (resource_type, resource_id, created_at DESC, id DESC);
            CREATE TRIGGER IF NOT EXISTS trg_settings_audit_no_update
              BEFORE UPDATE ON settings_audit_log
              BEGIN
                SELECT RAISE(ABORT, 'settings_audit_log is append-only');
              END;
          `);
        },
      },
    ]);
  }

  record(input: RecordAuditInput): AuditEntry | null {
    const diffs = computeAuditDiff(input.resourceType, input.action, input.before, input.after);
    if (diffs.length === 0) return null;

    const entry: AuditEntry = {
      id: randomUUID(),
      createdAt: this.now(),
      actor: normalizeAuditActor(input.actor),
      resourceType: input.resourceType,
      resourceId: normalizeAuditResourceId(input.resourceId),
      action: input.action,
      diffs,
      ...(input.summary !== undefined ? { summary: normalizeAuditSummary(input.summary) } : {}),
    };

    this.db.query(`
      INSERT INTO settings_audit_log (id, created_at, actor, resource_type, resource_id, action, diffs_json, summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.createdAt,
      entry.actor,
      entry.resourceType,
      entry.resourceId,
      entry.action,
      JSON.stringify(entry.diffs),
      entry.summary ?? null,
    );
    // #930: the same change goes into the tamper-evident chain, redacted there by field name.
    this.chain?.recordChange(
      { actor: entry.actor, action: `${entry.resourceType}.${entry.action}`, entity: entry.resourceType, entityId: entry.resourceId },
      input.before, input.after,
    );
    return entry;
  }

  /** #930: from now on every recorded change is also appended to the audit chain. */
  mirrorTo(chain: SettingsChangeChain): void {
    this.chain = chain;
  }

  list(query: AuditListQuery = {}): AuditListResult {
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(query.limit ?? DEFAULT_LIMIT)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.resourceType) {
      conditions.push('resource_type = ?');
      params.push(query.resourceType);
    }
    if (query.resourceId) {
      conditions.push('resource_id = ?');
      params.push(query.resourceId);
    }
    if (query.action) {
      conditions.push('action = ?');
      params.push(query.action);
    }
    if (query.beforeCreatedAt !== undefined && Number.isFinite(query.beforeCreatedAt)) {
      if (query.beforeId) {
        conditions.push(
          '(created_at < ? OR (created_at = ? AND rowid < COALESCE((SELECT rowid FROM settings_audit_log WHERE id = ?), 0)))',
        );
        params.push(query.beforeCreatedAt, query.beforeCreatedAt, query.beforeId);
      } else {
        conditions.push('created_at < ?');
        params.push(query.beforeCreatedAt);
      }
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.query(
      `SELECT id, created_at, actor, resource_type, resource_id, action, diffs_json, summary
       FROM settings_audit_log ${where}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    ).all(...params, limit + 1);

    const hasMore = rows.length > limit;
    const entries = rows.slice(0, limit).map(rowToEntry);
    const last = entries[entries.length - 1];
    return {
      entries,
      nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  count(): number {
    const row = this.db.query('SELECT COUNT(*) AS c FROM settings_audit_log').get();
    return row === null || row === undefined ? 0 : readSqliteNumber(readSqliteRow(row), 'c');
  }
}
