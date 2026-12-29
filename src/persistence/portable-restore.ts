import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { sqliteTransaction } from '../domain/sqlite-values';
import { openDatabase } from './sqlite/datastore';
import { DATA_DIRECTORIES, existingDataFilePath, type DataFileId } from './sqlite/data-files';
import { PORTABLE_TABLES, decodePortableExport, type PortableTable } from './portable-export';

/**
 * #929 part 2: a guarded restore of a portable export. It refuses another install's file and an
 * oversized one, saves the rows it is about to change first, and merges: each row in the file is
 * written over the same row here (only the exported columns), and nothing here is deleted, so the
 * secrets and settings the export left out stay as they are. Undo puts the saved rows back and
 * removes the rows the restore added.
 */
export class PortableRestoreError extends Error {}

const SNAPSHOT_FORMAT = 'fable-whatsapp-restore-snapshot';
const KEEP_SNAPSHOTS = 3;
const SNAPSHOT_ID = /^rs_\d{1,16}_[0-9a-f-]{36}$/;

type Row = Record<string, SQLQueryBindings>;
interface TableSnapshot { file: DataFileId; key: string[]; before: Row[]; added: Row[] }
interface RestoreSnapshot { format: typeof SNAPSHOT_FORMAT; installId: string; createdAt: number; tables: Record<string, TableSnapshot> }

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const snapshotDir = (dataDir: string): string => join(dataDir, DATA_DIRECTORIES.restoreSnapshots.dir);

/** This install's id, made on first use; a portable export carries it and a restore checks it. */
export function installId(dataDir: string): string {
  const db = openDatabase(existingDataFilePath('main', dataDir));
  try {
    db.run('CREATE TABLE IF NOT EXISTS portable_install (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)');
    db.run('INSERT INTO portable_install (id, created_at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM portable_install)', [`inst_${randomUUID()}`, Date.now()]);
    const row = db.query<{ id: string }, []>('SELECT id FROM portable_install ORDER BY created_at LIMIT 1').get();
    if (!row) throw new Error('Install id was not saved');
    return row.id;
  } finally {
    db.close();
  }
}

function tableInfo(db: Database, table: string): { columns: Set<string>; key: string[] } | undefined {
  const info = db.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${quote(table)})`).all();
  if (info.length === 0) return undefined;
  const key = info.filter((column) => column.pk > 0).toSorted((a, b) => a.pk - b.pk).map((column) => column.name);
  return { columns: new Set(info.map((column) => column.name)), key };
}

const keyWhere = (key: readonly string[]): string => key.map((column) => `${quote(column)} = ?`).join(' AND ');
const keyValues = (row: Row, key: readonly string[]): SQLQueryBindings[] => key.map((column) => row[column] ?? null);

function upsert(db: Database, table: string, key: readonly string[], row: Row): void {
  const columns = Object.keys(row);
  const updates = columns.filter((column) => !key.includes(column));
  const set = updates.length > 0 ? `DO UPDATE SET ${updates.map((column) => `${quote(column)} = excluded.${quote(column)}`).join(', ')}` : 'DO NOTHING';
  db.query(`INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT (${key.map(quote).join(', ')}) ${set}`).run(...columns.map((column) => row[column] ?? null));
}

const asRow = (value: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>): Row => {
  const row: Row = {};
  for (const [column, cell] of Object.entries(value)) {
    if (!allowed.has(column)) continue;
    row[column] = typeof cell === 'string' || typeof cell === 'number' || cell === null ? cell : JSON.stringify(cell);
  }
  return row;
};

function withFile<T>(dataDir: string, file: DataFileId, work: (db: Database) => T): T {
  const db = openDatabase(existingDataFilePath(file, dataDir));
  try {
    return sqliteTransaction(db, 'immediate', () => work(db));
  } finally {
    db.close();
  }
}

function writeSnapshot(dataDir: string, snapshot: RestoreSnapshot, id: string): void {
  const dir = snapshotDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${id}.json.gz`);
  writeFileSync(path, gzipSync(JSON.stringify(snapshot)), { mode: 0o600 });
  chmodSync(path, 0o600);
  for (const old of listRestoreSnapshots(dataDir).slice(KEEP_SNAPSHOTS)) rmSync(join(dir, `${old}.json.gz`), { force: true });
}

/** Restore snapshots on disk, newest first. */
export function listRestoreSnapshots(dataDir: string): string[] {
  const dir = snapshotDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.json.gz')).map((name) => name.slice(0, -'.json.gz'.length))
    .filter((id) => SNAPSHOT_ID.test(id)).toSorted().toReversed();
}

/** Snapshots hold customers' rows, so erasing a contact clears them. */
export function clearRestoreSnapshots(dataDir: string): void {
  rmSync(snapshotDir(dataDir), { recursive: true, force: true });
}

export interface RestoreResult { readonly snapshotId: string; readonly rows: Readonly<Record<string, number>> }

/** Merges an export file into this install, after saving what it will change. */
export function restorePortableExport(input: { dataDir: string; bytes: Uint8Array; now?: number; tables?: readonly PortableTable[] }): RestoreResult {
  const data = decodePortableExport(input.bytes);
  const here = installId(input.dataDir);
  if (data.installId !== here) throw new PortableRestoreError('this file was exported from another install');
  const now = input.now ?? Date.now();
  const specs = (input.tables ?? PORTABLE_TABLES).filter((spec) => (data.tables[spec.table]?.length ?? 0) > 0);
  const id = `rs_${now}_${randomUUID()}`;
  const snapshot: RestoreSnapshot = { format: SNAPSHOT_FORMAT, installId: here, createdAt: now, tables: {} };
  const plans: Array<{ spec: PortableTable; key: string[]; rows: Row[] }> = [];

  // First pass: read what each row looks like now, so the snapshot is complete before anything changes.
  for (const spec of specs) {
    withFile(input.dataDir, spec.file, (db) => {
      const info = tableInfo(db, spec.table);
      if (!info || info.key.length === 0) return;
      const allowed = new Set(spec.columns.filter((column) => info.columns.has(column)));
      const rows = (data.tables[spec.table] ?? []).map((value) => asRow(value, allowed)).filter((row) => info.key.every((column) => row[column] !== undefined));
      const before: Row[] = [];
      const added: Row[] = [];
      for (const row of rows) {
        const current = db.query<Row, SQLQueryBindings[]>(`SELECT * FROM ${quote(spec.table)} WHERE ${keyWhere(info.key)}`).get(...keyValues(row, info.key));
        if (current) before.push(current); else added.push(Object.fromEntries(info.key.map((column) => [column, row[column] ?? null])));
      }
      snapshot.tables[spec.table] = { file: spec.file, key: info.key, before, added };
      plans.push({ spec, key: info.key, rows });
    });
  }
  writeSnapshot(input.dataDir, snapshot, id);

  const counts: Record<string, number> = {};
  for (const file of new Set(plans.map((plan) => plan.spec.file))) {
    withFile(input.dataDir, file, (db) => {
      for (const plan of plans.filter((entry) => entry.spec.file === file)) {
        for (const row of plan.rows) upsert(db, plan.spec.table, plan.key, row);
        counts[plan.spec.table] = plan.rows.length;
      }
    });
  }
  return { snapshotId: id, rows: counts };
}

/** Puts back the rows a restore changed and removes the rows it added. */
export function undoPortableRestore(input: { dataDir: string; snapshotId: string }): { readonly rows: Readonly<Record<string, number>> } {
  if (!SNAPSHOT_ID.test(input.snapshotId)) throw new PortableRestoreError('unknown restore snapshot');
  const path = join(snapshotDir(input.dataDir), `${input.snapshotId}.json.gz`);
  if (!existsSync(path)) throw new PortableRestoreError('unknown restore snapshot');
  const parsed: unknown = JSON.parse(gunzipSync(readFileSync(path)).toString('utf8'));
  if (!isSnapshot(parsed) || parsed.installId !== installId(input.dataDir)) throw new PortableRestoreError('restore snapshot is not readable');
  const counts: Record<string, number> = {};
  const entries = Object.entries(parsed.tables);
  for (const file of new Set(entries.map(([, table]) => table.file))) {
    withFile(input.dataDir, file, (db) => {
      for (const [table, saved] of entries.filter(([, entry]) => entry.file === file)) {
        for (const row of saved.added) db.query(`DELETE FROM ${quote(table)} WHERE ${keyWhere(saved.key)}`).run(...keyValues(row, saved.key));
        for (const row of saved.before) upsert(db, table, saved.key, row);
        counts[table] = saved.added.length + saved.before.length;
      }
    });
  }
  rmSync(path, { force: true });
  return { rows: counts };
}

function isSnapshot(value: unknown): value is RestoreSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record: Record<string, unknown> = { ...value };
  const tables = record.tables;
  if (record.format !== SNAPSHOT_FORMAT || typeof record.installId !== 'string' || tables === null || typeof tables !== 'object') return false;
  return Object.values(tables).every((entry: unknown) => {
    if (entry === null || typeof entry !== 'object') return false;
    const table: Record<string, unknown> = { ...entry };
    return typeof table.file === 'string' && Array.isArray(table.key) && Array.isArray(table.before) && Array.isArray(table.added);
  });
}
