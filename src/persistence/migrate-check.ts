/**
 * #950: what an upgrade would change, answered before the operator upgrades.
 *
 * The drills prove the upgrade story on synthetic data and the doctor checks a running install;
 * neither opens the operator's own directory. This copies it, applies the pending migrations to
 * the copy, and reports the difference. The live directory is only ever read.
 *
 * The copy goes through the backup path on purpose: a backup of the live directory, its manifest
 * checksums verified, then restored into a scratch directory. That is the same copy a restore
 * would produce, so a directory this preflight cannot even copy is reported as such instead of
 * being migrated on a half-written copy.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { MemoryStore } from '../domain/memory-store';
import { createBackup, restoreBackup, verifyBackup } from './backup';
import { dataFileSpec } from './sqlite/data-files';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { readSchemaVersions, type SchemaVersion } from './sqlite/migrations';
import { schemaSnapshot, versionGaps, type SchemaSnapshot } from './sqlite/migration-matrix';

export interface MigrateCheckOptions {
  dataDir: string;
  /** Where the copy is built. Defaults to a fresh directory under the OS temp dir. */
  workDir?: string;
  /** Keep the copy for inspection instead of removing it. */
  keep?: boolean;
}

export interface StoreMigrationCheck {
  store: string;
  fromVersion: number;
  toVersion: number;
  /** The versions this run applied to the copy, in order. */
  appliedVersions: number[];
  tablesAdded: string[];
  columnsAdded: { table: string; columns: string[] }[];
  rowsBefore: Record<string, number>;
  rowsAfter: Record<string, number>;
  /** Tables that held rows before the upgrade and fewer after. */
  lostRows: string[];
  /** `ok`, or the integrity_check result when it is not ok. */
  integrity: string;
  /** Version gaps after the upgrade; the runner never fills a gap it skipped. */
  gaps: number[];
}

export interface MigrateCheckReport {
  ok: boolean;
  dataDir: string;
  copyDir: string;
  stores: StoreMigrationCheck[];
  problems: string[];
}

function countRows(db: Database, snapshot: SchemaSnapshot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of Object.keys(snapshot.tables)) {
    const row = db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM "${table}"`).get();
    counts[table] = row?.count ?? 0;
  }
  return counts;
}

function integrity(db: Database): string {
  const row = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
  return row?.integrity_check ?? 'unknown';
}

/** The versions the code in this build supports, read from a store built empty. */
function supportedVersions(): SchemaVersion[] {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-check-supported-'));
  try {
    new MemoryStore({ dataDir: dir }).close();
    const db = openReadOnlyDatabase(join(dir, dataFileSpec('main').file));
    try {
      return readSchemaVersions(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function versionsOf(versions: readonly SchemaVersion[], store: string): number {
  return Math.max(0, ...versions.filter((entry) => entry.store === store).map((entry) => entry.version));
}

export async function runMigrateCheck(options: MigrateCheckOptions): Promise<MigrateCheckReport> {
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), 'wa-migrate-check-'));
  const archiveDir = join(workDir, 'archive');
  const copyDir = join(workDir, 'data');
  const problems: string[] = [];
  try {
    createBackup({ dataDir: options.dataDir, outDir: archiveDir, appVersion: 'migrate-check' });
    verifyBackup(archiveDir);
    restoreBackup({ archiveDir, dataDir: copyDir, supportedVersions });

    const mainFile = join(copyDir, dataFileSpec('main').file);
    const before = openReadOnlyDatabase(mainFile);
    let beforeVersions: SchemaVersion[];
    let beforeSnapshot: SchemaSnapshot;
    let rowsBefore: Record<string, number>;
    try {
      beforeVersions = readSchemaVersions(before);
      beforeSnapshot = schemaSnapshot(before);
      rowsBefore = countRows(before, beforeSnapshot);
    } finally {
      before.close();
    }

    // Opening the copy with the current code is the upgrade: the store runs its own migrations.
    new MemoryStore({ dataDir: copyDir }).close();

    const after = openReadOnlyDatabase(mainFile);
    let afterVersions: SchemaVersion[];
    let afterSnapshot: SchemaSnapshot;
    let rowsAfter: Record<string, number>;
    let integrityResult: string;
    const gapsByStore: Record<string, number[]> = {};
    try {
      afterVersions = readSchemaVersions(after);
      afterSnapshot = schemaSnapshot(after);
      rowsAfter = countRows(after, afterSnapshot);
      integrityResult = integrity(after);
      for (const store of new Set(afterVersions.map((entry) => entry.store))) {
        gapsByStore[store] = versionGaps(after, store);
      }
    } finally {
      after.close();
    }

    const stores = [...new Set([...beforeVersions, ...afterVersions].map((entry) => entry.store))].toSorted();
    const checks: StoreMigrationCheck[] = stores.map((store) => {
      const fromVersion = versionsOf(beforeVersions, store);
      const toVersion = versionsOf(afterVersions, store);
      const appliedVersions = afterVersions
        .filter((entry) => entry.store === store && entry.version > fromVersion)
        .map((entry) => entry.version)
        .toSorted((a, b) => a - b);
      const tablesAdded = Object.keys(afterSnapshot.tables).filter((table) => !(table in beforeSnapshot.tables));
      const columnsAdded: { table: string; columns: string[] }[] = [];
      for (const [table, columns] of Object.entries(afterSnapshot.tables)) {
        const previous = beforeSnapshot.tables[table];
        if (!previous) continue;
        const added = columns.filter((column) => !previous.includes(column));
        if (added.length > 0) columnsAdded.push({ table, columns: added });
      }
      const lostRows = Object.keys(rowsBefore).filter((table) => (rowsBefore[table] ?? 0) > (rowsAfter[table] ?? 0));
      const gaps = gapsByStore[store] ?? [];
      return {
        store,
        fromVersion,
        toVersion,
        appliedVersions,
        tablesAdded,
        columnsAdded,
        rowsBefore,
        rowsAfter,
        lostRows,
        integrity: integrityResult,
        gaps,
      };
    });

    for (const check of checks) {
      if (check.lostRows.length > 0) problems.push(`${check.store}: rows lost in ${check.lostRows.join(', ')}`);
      if (check.gaps.length > 0) problems.push(`${check.store}: version gaps ${check.gaps.join(', ')}`);
      if (check.integrity !== 'ok') problems.push(`${check.store}: integrity_check ${check.integrity}`);
    }

    return { ok: problems.length === 0, dataDir: options.dataDir, copyDir: workDir, stores: checks, problems };
  } catch (error) {
    // A directory that cannot even be copied and restored is a finding, not a crash.
    problems.push(error instanceof Error ? error.message : String(error));
    return { ok: false, dataDir: options.dataDir, copyDir: workDir, stores: [], problems };
  } finally {
    if (!options.keep && options.workDir === undefined) rmSync(workDir, { recursive: true, force: true });
  }
}

export function formatMigrateCheck(report: MigrateCheckReport): string {
  const lines = [`migrate-check ${report.ok ? 'OK' : 'PROBLEMS'} for ${report.dataDir}`];
  for (const store of report.stores) {
    lines.push(`  ${store.store}: v${store.fromVersion} -> v${store.toVersion}${store.appliedVersions.length > 0 ? ` (applied ${store.appliedVersions.join(', ')})` : ' (nothing pending)'}`);
    if (store.tablesAdded.length > 0) lines.push(`    tables added: ${store.tablesAdded.join(', ')}`);
    for (const { table, columns } of store.columnsAdded) lines.push(`    ${table}: columns added ${columns.join(', ')}`);
    const lost = store.lostRows.length > 0 ? `, rows lost in ${store.lostRows.join(', ')}` : ', no rows lost';
    lines.push(`    integrity ${store.integrity}${lost}`);
  }
  for (const problem of report.problems) lines.push(`  problem: ${problem}`);
  lines.push(report.copyDir === report.dataDir ? '' : `  copy: ${report.copyDir}`);
  return lines.filter((line) => line !== '').join('\n');
}
