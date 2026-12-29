import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { formatMigrateCheck, runMigrateCheck, type MigrateCheckReport, type StoreMigrationCheck } from '../src/persistence/migrate-check';
import { dataFileSpec } from '../src/persistence/sqlite/data-files';
import { openReadOnlyDatabase } from '../src/persistence/sqlite/datastore';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';
import { buildAtVersion, seedRows, type StoreUnderTest } from '../src/persistence/sqlite/migration-matrix';

// #950: the preflight an operator runs before upgrading. It works on a copy, reports what the
// upgrade would change, and never opens the live directory for writing.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-check-test-'));
  dirs.push(dir);
  return dir;
}

/** The stream with the most migrations is the one the main database file carries. */
function mainStream(report: MigrateCheckReport): StoreMigrationCheck {
  const [first] = report.stores.toSorted((a, b) => b.toVersion - a.toVersion);
  if (!first) throw new Error('the check reported no stores');
  return first;
}

const mainStore: StoreUnderTest = {
  fileIn: (dir) => join(dir, dataFileSpec('main').file),
  open: (dir) => { new MemoryStore({ dataDir: dir }).close(); },
};

/** The version this build migrates to, read from a store it builds itself. */
function latestVersion(): number {
  const dir = scratch();
  mainStore.open(dir);
  const db = openReadOnlyDatabase(mainStore.fileIn(dir));
  try {
    return Math.max(...readSchemaVersions(db).map((entry) => entry.version));
  } finally {
    db.close();
  }
}

/** A data directory at the version before the latest, with rows in every table it has. */
function olderDirectory(): { dir: string; version: number; latest: number } {
  const latest = latestVersion();
  const version = latest - 1;
  const dir = scratch();
  buildAtVersion(mainStore, dir, version);
  const db = openReadOnlyDatabase(mainStore.fileIn(dir));
  try {
    seedRows(db);
  } finally {
    db.close();
  }
  return { dir, version, latest };
}

describe('runMigrateCheck', () => {
  it('reports the versions an older directory would be migrated through, and loses no rows', async () => {
    const { dir, version, latest } = olderDirectory();
    const report = await runMigrateCheck({ dataDir: dir });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    const main = mainStream(report);
    expect(main.fromVersion).toBe(version);
    expect(main.toVersion).toBe(latest);
    expect(main.appliedVersions).toContain(latest);
    expect(report.database?.lostRows).toEqual([]);
    expect(report.database?.integrity).toBe('ok');
    expect(main.gaps).toEqual([]);
  });

  it('reports the tables and columns the upgrade adds', async () => {
    const { dir, latest } = olderDirectory();
    const report = await runMigrateCheck({ dataDir: dir });
    const main = mainStream(report);
    const database = report.database;
    if (!database) throw new Error('the check reported no database');
    const added = database.tablesAdded.length + database.columnsAdded.reduce((total, entry) => total + entry.columns.length, 0);
    expect(added).toBeGreaterThan(0);
    expect(main.toVersion).toBe(latest);
  });

  it('leaves the live data directory untouched', async () => {
    const { dir } = olderDirectory();
    const before = openReadOnlyDatabase(mainStore.fileIn(dir));
    let versionsBefore: number[];
    try {
      versionsBefore = readSchemaVersions(before).map((entry) => entry.version);
    } finally {
      before.close();
    }
    await runMigrateCheck({ dataDir: dir });
    const after = openReadOnlyDatabase(mainStore.fileIn(dir));
    try {
      expect(readSchemaVersions(after).map((entry) => entry.version)).toEqual(versionsBefore);
    } finally {
      after.close();
    }
  });

  it('reports nothing pending for a directory already at the latest version', async () => {
    const dir = scratch();
    mainStore.open(dir);
    const report = await runMigrateCheck({ dataDir: dir });
    expect(report.ok).toBe(true);
    const main = mainStream(report);
    expect(main.appliedVersions).toEqual([]);
    expect(main.fromVersion).toBe(main.toVersion);
  });

  it('reports a directory it cannot copy as a problem instead of a clean result', async () => {
    const report = await runMigrateCheck({ dataDir: join(scratch(), 'does-not-exist') });
    expect(report.ok).toBe(false);
    expect(report.problems.length).toBeGreaterThan(0);
    expect(report.stores).toEqual([]);
  });

  it('reports the database once and names the copy only when it was kept', async () => {
    const { dir } = olderDirectory();
    const removed = await runMigrateCheck({ dataDir: dir });
    expect(removed.copyDir).toBeUndefined();
    const text = formatMigrateCheck(removed);
    expect(text.match(/integrity /g)).toHaveLength(1);
    expect(text).not.toContain('copy kept at');
    const kept = await runMigrateCheck({ dataDir: dir, keep: true });
    if (!kept.copyDir) throw new Error('expected the kept copy');
    dirs.push(kept.copyDir);
    expect(formatMigrateCheck(kept)).toContain(`copy kept at: ${kept.copyDir}`);
  });
});
