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
import { mainStoreSchemaVersions } from './upgrade-snapshot';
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
  /** Version gaps after the upgrade; the runner never fills a gap it skipped. */
  gaps: number[];
}

/** What the upgrade did to the main database file as a whole; every store shares this file. */
export interface DatabaseMigrationCheck {
  tablesAdded: string[];
  columnsAdded: { table: string; columns: string[] }[];
  rowsBefore: Record<string, number>;
  rowsAfter: Record<string, number>;
  /** Tables that held rows before the upgrade and fewer after. */
  lostRows: string[];
  /** `ok`, or the integrity_check result when it is not ok. */
  integrity: string;
}

export interface MigrateCheckReport {
  ok: boolean;
  dataDir: string;
  /** The copy's directory while it still exists (`--keep`); absent once it was removed. */
  copyDir?: string;
  stores: StoreMigrationCheck[];
  /** Absent when the directory could not be copied and checked. */
  database?: DatabaseMigrationCheck;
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

function versionsOf(versions: readonly SchemaVersion[], store: string): number {
  return Math.max(0, ...versions.filter((entry) => entry.store === store).map((entry) => entry.version));
}

/** The copy is reported only when it outlives the check: kept on request, or built in a caller's directory. */
function keptCopy(options: MigrateCheckOptions, workDir: string): { copyDir?: string } {
  return options.keep || options.workDir !== undefined ? { copyDir: workDir } : {};
}

export async function runMigrateCheck(options: MigrateCheckOptions): Promise<MigrateCheckReport> {
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), 'wa-migrate-check-'));
  const archiveDir = join(workDir, 'archive');
  const copyDir = join(workDir, 'data');
  const problems: string[] = [];
  try {
    createBackup({ dataDir: options.dataDir, outDir: archiveDir, appVersion: 'migrate-check' });
    verifyBackup(archiveDir);
    restoreBackup({ archiveDir, dataDir: copyDir, supportedVersions: mainStoreSchemaVersions });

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
      return {
        store,
        fromVersion,
        toVersion: versionsOf(afterVersions, store),
        appliedVersions: afterVersions
          .filter((entry) => entry.store === store && entry.version > fromVersion)
          .map((entry) => entry.version)
          .toSorted((a, b) => a - b),
        gaps: gapsByStore[store] ?? [],
      };
    });

    const columnsAdded: { table: string; columns: string[] }[] = [];
    for (const [table, columns] of Object.entries(afterSnapshot.tables)) {
      const previous = beforeSnapshot.tables[table];
      if (!previous) continue;
      const added = columns.filter((column) => !previous.includes(column));
      if (added.length > 0) columnsAdded.push({ table, columns: added });
    }
    const database: DatabaseMigrationCheck = {
      tablesAdded: Object.keys(afterSnapshot.tables).filter((table) => !(table in beforeSnapshot.tables)),
      columnsAdded,
      rowsBefore,
      rowsAfter,
      lostRows: Object.keys(rowsBefore).filter((table) => (rowsBefore[table] ?? 0) > (rowsAfter[table] ?? 0)),
      integrity: integrityResult,
    };

    for (const check of checks) {
      if (check.gaps.length > 0) problems.push(`${check.store}: version gaps ${check.gaps.join(', ')}`);
    }
    if (database.lostRows.length > 0) problems.push(`rows lost in ${database.lostRows.join(', ')}`);
    if (database.integrity !== 'ok') problems.push(`integrity_check ${database.integrity}`);

    return { ok: problems.length === 0, dataDir: options.dataDir, ...keptCopy(options, workDir), stores: checks, database, problems };
  } catch (error) {
    // A directory that cannot even be copied and restored is a finding, not a crash.
    problems.push(error instanceof Error ? error.message : String(error));
    return { ok: false, dataDir: options.dataDir, ...keptCopy(options, workDir), stores: [], problems };
  } finally {
    if (!options.keep && options.workDir === undefined) rmSync(workDir, { recursive: true, force: true });
  }
}

export function formatMigrateCheck(report: MigrateCheckReport): string {
  const lines = [`migrate-check ${report.ok ? 'OK' : 'PROBLEMS'} for ${report.dataDir}`];
  for (const store of report.stores) {
    lines.push(`  ${store.store}: v${store.fromVersion} -> v${store.toVersion}${store.appliedVersions.length > 0 ? ` (applied ${store.appliedVersions.join(', ')})` : ' (nothing pending)'}`);
  }
  const database = report.database;
  if (database) {
    if (database.tablesAdded.length > 0) lines.push(`  tables added: ${database.tablesAdded.join(', ')}`);
    for (const { table, columns } of database.columnsAdded) lines.push(`  ${table}: columns added ${columns.join(', ')}`);
    const lost = database.lostRows.length > 0 ? `, rows lost in ${database.lostRows.join(', ')}` : ', no rows lost';
    lines.push(`  integrity ${database.integrity}${lost}`);
  }
  for (const problem of report.problems) lines.push(`  problem: ${problem}`);
  if (report.copyDir) lines.push(`  copy kept at: ${report.copyDir}`);
  return lines.join('\n');
}
