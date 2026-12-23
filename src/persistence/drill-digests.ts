import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { Database } from 'bun:sqlite';
import { DATA_FILE_IDS, dataFileSpec, existingDataFilePath } from './sqlite/data-files';
import { openImmutableDatabase, openReadOnlyDatabase } from './sqlite/datastore';
import { collectSchemaStatus } from './sqlite/db-status';
import {
  schemaSnapshot,
} from './sqlite/migration-matrix';
import { readSchemaVersions } from './sqlite/migrations';
import type { CanaryHit, DataDirDigest } from './install-drills';

/** Data-dir digests, canary helpers and integrity checks used by the install drills. Split out of install-drills.ts for #270. */

export const SESSION_GUARD = '.wa-session-owner';
export const HASH_CHUNK_BYTES = 1024 * 1024;

export function sha256File(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(HASH_CHUNK_BYTES);
  const fd = openSync(path, 'r');
  try {
    let read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Canaries are built per run (FL-015): nothing secret-shaped is ever written to source. */
export function makeDrillCanaries(): string[] {
  return [0, 1].map((index) => ['drill', 'canary', index, crypto.randomUUID()].join('-'));
}

/** Reports which surface carried which canary, by index only — the value never leaves this scan. */
/** Replaces every canary value in `text` with a fixed placeholder naming its index. */
export function redactCanaries(text: string, canaries: readonly string[]): string {
  let redacted = text;
  canaries.forEach((canary, index) => {
    if (canary.length > 0) redacted = redacted.split(canary).join(`[canary#${index} redacted]`);
  });
  return redacted;
}

export function scanForCanaries(surfaces: Record<string, string>, canaries: readonly string[]): CanaryHit[] {
  const hits: CanaryHit[] = [];
  for (const [surface, text] of Object.entries(surfaces)) {
    canaries.forEach((canary, canaryIndex) => {
      if (canary.length > 0 && text.includes(canary)) hits.push({ surface, canaryIndex });
    });
  }
  return hits;
}

/** A complete file opens immutable (no side files); with a WAL or journal present, read-only. */
export function openForRead(path: string): Database {
  if (existsSync(`${path}-wal`) || existsSync(`${path}-journal`)) return openReadOnlyDatabase(path);
  return openImmutableDatabase(path);
}

export function databaseFiles(dataDir: string): string[] {
  return DATA_FILE_IDS
    .map((id) => existingDataFilePath(id, dataDir))
    .filter((path) => existsSync(path))
    .toSorted();
}

export function serializeValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Uint8Array) return `blob:${Buffer.from(value).toString('hex')}`;
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? 'null';
}

export function tableRowsDigest(db: Database, table: string): string {
  // schema_migrations carries an applied_at timestamp per row; the version facts are the
  // schema, the timestamps are not, so they stay out of the content digest.
  const sql = table === 'schema_migrations'
    ? 'SELECT store, version, name FROM schema_migrations'
    : `SELECT * FROM "${table}"`;
  const rows = db.query<Record<string, unknown>, []>(sql).all()
    .map((row) => Object.keys(row).toSorted().map((key) => `${key}=${serializeValue(row[key])}`).join(','))
    .toSorted();
  return sha256Text(rows.join('\n'));
}

export function allTables(db: Database): string[] {
  return db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((row) => row.name);
}

export function stateFilesDigest(dataDir: string): string {
  const databaseNames = new Set<string>();
  for (const id of DATA_FILE_IDS) {
    const spec = dataFileSpec(id);
    databaseNames.add(spec.file);
    if (spec.legacyName) databaseNames.add(spec.legacyName);
  }
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === SESSION_GUARD) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && !entry.name.endsWith('.tmp') && !/-(wal|shm|journal)$/.test(entry.name) && !databaseNames.has(entry.name)) {
        parts.push(`${relative(dataDir, path).split(sep).join('/')}:${sha256File(path)}`);
      }
    }
  };
  if (existsSync(dataDir)) walk(dataDir);
  return sha256Text(parts.toSorted().join('\n'));
}

/**
 * A logical fingerprint of a data directory: schema shape and versions, row content, and state
 * files. Two directories with the same digest hold the same data even when their database files
 * differ byte-wise (a VACUUM INTO copy, a checkpointed WAL).
 */
export function dataDirDigest(dataDir: string): DataDirDigest {
  const schemaParts: string[] = [];
  const contentParts: string[] = [];
  for (const path of databaseFiles(dataDir)) {
    const file = relative(dataDir, path);
    const db = openForRead(path);
    try {
      const versions = readSchemaVersions(db).map(({ store, version }) => `${store}=${version}`).join(',');
      schemaParts.push(`${file}:${JSON.stringify(schemaSnapshot(db))}:${versions}`);
      for (const table of allTables(db)) contentParts.push(`${file}:${table}:${tableRowsDigest(db, table)}`);
    } finally {
      db.close();
    }
  }
  return {
    schema: sha256Text(schemaParts.join('\n')),
    content: sha256Text(contentParts.join('\n')),
    files: stateFilesDigest(dataDir),
  };
}

export function combinedDigest(digest: DataDirDigest): string {
  return `${digest.schema}:${digest.content}`;
}

export function integrityOk(db: Database): boolean {
  const rows = db.query<Record<string, unknown>, []>('PRAGMA integrity_check').all();
  return rows.length > 0 && rows.every((row) => Object.values(row)[0] === 'ok');
}

export function countsSnapshot(dataDir: string): string {
  const parts: string[] = [];
  for (const path of databaseFiles(dataDir)) {
    const db = openForRead(path);
    try {
      for (const table of allTables(db)) {
        const count = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0;
        parts.push(`${relative(dataDir, path)}:${table}=${count}`);
      }
    } finally {
      db.close();
    }
  }
  const versions = collectSchemaStatus(dataDir)
    .map((status) => `${status.file}:${status.stores.map(({ store, version }) => `${store}=${version}`).join(',')}`)
    .join(';');
  return `${versions}|${parts.join(';')}`;
}
