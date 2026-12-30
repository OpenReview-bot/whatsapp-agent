import { afterEach, describe, expect, it } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import {
  formatPreUpgradeSnapshot,
  pendingStores,
  preUpgradeSnapshot,
  hasMainFile,
  recordedSchemaVersions,
  UPGRADE_SNAPSHOT_DIR,
} from '../src/persistence/upgrade-snapshot';
import { dataFileSpec } from '../src/persistence/sqlite/data-files';
import { bootRuntimeProbe } from '../src/persistence/supported-versions';
import { openReadOnlyDatabase } from '../src/persistence/sqlite/datastore';
import { readSchemaVersions, runMigrations } from '../src/persistence/sqlite/migrations';
import { buildAtVersion, type StoreUnderTest } from '../src/persistence/sqlite/migration-matrix';

// #952: the snapshot an upgrade takes for itself, before any migration runs. Flag off by default;
// with the flag on, a directory with pending migrations gets a snapshot stamped with the version
// it is leaving, and a snapshot that cannot be written stops the start instead of being skipped.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix = 'upgrade-snapshot-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const mainStore: StoreUnderTest = {
  fileIn: (dir) => join(dir, dataFileSpec('main').file),
  open: (dir) => { new MemoryStore({ dataDir: dir }).close(); },
};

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

/** A data directory one version behind this build. */
function olderDirectory(): { dir: string; version: number } {
  const version = latestVersion() - 1;
  const dir = scratch();
  buildAtVersion(mainStore, dir, version);
  return { dir, version };
}

/** The canary rows a test wrote into a main file, in insert order. */
function canary(file: string): string[] {
  const db = openReadOnlyDatabase(file);
  try {
    return db.query<{ note: string }, []>('SELECT note FROM upgrade_canary ORDER BY id').all().map((row) => row.note);
  } finally {
    db.close();
  }
}

const snapshotsOf = (dir: string): string[] => {
  const root = join(dir, '..', UPGRADE_SNAPSHOT_DIR);
  return existsSync(root) ? readdirSync(root) : [];
};

describe('preUpgradeSnapshot', () => {
  it('takes a snapshot of a directory that has pending migrations, stamped with the version being left', () => {
    const parent = scratch();
    const { dir, version } = olderDirectory();
    const dataDir = join(parent, 'data');
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    for (const entry of readdirSync(dir)) {
      // A plain copy of the built directory into the parent so the snapshot root is beside it.
      copyFileSync(join(dir, entry), join(dataDir, entry));
    }
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' }, now: 1_700_000_000_000 });
    expect(result.taken).toBe(true);
    expect(result.path).toContain(UPGRADE_SNAPSHOT_DIR);
    expect(result.path).toContain(`v${version}`);
    if (!result.path) throw new Error('no snapshot path returned');
    expect(existsSync(join(result.path ?? '', 'manifest.json'))).toBe(true);
    expect(snapshotsOf(dataDir)).toHaveLength(1);
  });

  it('takes no snapshot when nothing is pending', () => {
    const parent = scratch();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir, { recursive: true });
    // A full start writes every store this build has, in every data file.
    bootRuntimeProbe(dataDir);
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } });
    expect(result.taken).toBe(false);
    expect(result.reason).toBe('nothing_pending');
    expect(snapshotsOf(dataDir)).toHaveLength(0);
  });

  it('takes no snapshot for a directory that carries only the stores it has opened', () => {
    // #976: a bare store build creates 32 of the 49 stores this build knows; the other 17 have
    // never been opened here, which is absent, not behind.
    const parent = scratch();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir);
    new MemoryStore({ dataDir }).close();
    const recorded = recordedSchemaVersions(dataDir);
    expect(recorded.length).toBeGreaterThan(0);
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } });
    expect(result.reason).toBe('nothing_pending');
    expect(result.taken).toBe(false);
    expect(snapshotsOf(dataDir)).toHaveLength(0);
  });

  it('still snapshots a store the directory carries that is behind', () => {
    const parent = scratch();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir);
    new MemoryStore({ dataDir }).close();
    const recorded = recordedSchemaVersions(dataDir);
    const [behind] = recorded;
    if (!behind) throw new Error('the directory recorded no stores');
    const supported = recorded.map((entry) => (entry.store === behind.store ? { store: entry.store, version: entry.version + 1 } : entry));
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' }, supportedVersions: () => supported });
    expect(result.taken).toBe(true);
  });

  it('does nothing at all with the flag off', () => {
    const { dir } = olderDirectory();
    const result = preUpgradeSnapshot({ dataDir: dir, env: {} });
    expect(result.taken).toBe(false);
    expect(result.reason).toBe('flag_off');
    expect(snapshotsOf(dir)).toHaveLength(0);
  });

  it('takes no snapshot for a directory with no data yet', () => {
    const parent = scratch();
    const dataDir = join(parent, 'empty');
    mkdirSync(dataDir, { recursive: true });
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } });
    expect(result.taken).toBe(false);
    expect(result.reason).toBe('no_data');
  });

  it('fails closed when the snapshot cannot be written', () => {
    const parent = scratch();
    const { dir } = olderDirectory();
    const dataDir = join(parent, 'data');
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    for (const entry of readdirSync(dir)) copyFileSync(join(dir, entry), join(dataDir, entry));
    // A file where the snapshot root should be makes the snapshot impossible.
    writeFileSync(join(parent, UPGRADE_SNAPSHOT_DIR), 'not a directory');
    expect(() => preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } }))
      .toThrow(/Pre-upgrade snapshot failed/);
  });

  it('names the stores that are behind, and only those', () => {
    const recorded = [{ store: 'a', version: 1 }, { store: 'b', version: 3 }];
    const supported = [{ store: 'a', version: 2 }, { store: 'b', version: 3 }, { store: 'c', version: 1 }];
    expect(pendingStores(recorded, supported)).toEqual([{ store: 'a', version: 1 }, { store: 'c', version: 0 }]);
  });

  it('formats one line for the boot log either way', () => {
    expect(formatPreUpgradeSnapshot({ taken: false, fromVersions: [], reason: 'flag_off' }))
      .toBe('pre-upgrade snapshot skipped: flag_off');
    expect(formatPreUpgradeSnapshot({ taken: true, path: '/tmp/x', fromVersions: [{ store: 'a', version: 2 }] }))
      .toBe('pre-upgrade snapshot taken at /tmp/x (a v2)');
  });

  it('reads the versions a directory records', () => {
    const { dir } = olderDirectory();
    const recorded = recordedSchemaVersions(dir);
    expect(recorded.length).toBeGreaterThan(0);
    expect(recorded.every((entry) => entry.version >= 1)).toBe(true);
  });

  it('treats only a missing main file as a fresh install', () => {
    const fresh = scratch();
    expect(hasMainFile(fresh)).toBe(false);
    expect(preUpgradeSnapshot({ dataDir: fresh, env: { WA_UPGRADE_SNAPSHOT: '1' }, supportedVersions: () => [] }).reason).toBe('no_data');
    // A main file that is not a database, or a dangling link, is never mistaken for a fresh install:
    // the start either snapshots it or stops.
    const broken = scratch();
    writeFileSync(join(broken, dataFileSpec('main').file), 'not a database');
    const dangling = scratch();
    symlinkSync(join(dangling, 'gone.db'), join(dangling, dataFileSpec('main').file));
    for (const dataDir of [broken, dangling]) {
      expect(hasMainFile(dataDir)).toBe(true);
      let reason: string | undefined;
      try {
        reason = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' }, supportedVersions: () => [{ store: 'memory.core', version: 1 }] }).reason;
      } catch {
        reason = 'stopped';
      }
      expect(reason).not.toBe('no_data');
    }
  });

  it('stops on a dangling main link even when a side file is up to date', () => {
    // A side file at the latest version records stores, so without the main check the start
    // would see nothing pending and the store would create a fresh main file behind the link.
    const parent = scratch();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir);
    bootRuntimeProbe(dataDir);
    const main = join(dataDir, dataFileSpec('main').file);
    rmSync(main, { force: true });
    symlinkSync(join(parent, 'gone.db'), main);
    expect(recordedSchemaVersions(dataDir).length).toBeGreaterThan(0);
    expect(() => preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } })).toThrow(/cannot be read; no migration was run/);
    expect(existsSync(join(parent, 'gone.db'))).toBe(false);
  });

  it('snapshots a populated legacy main file that records no versions', () => {
    const parent = scratch();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir);
    const db = new Database(join(dataDir, dataFileSpec('main').file));
    db.run('CREATE TABLE chats (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    db.run("INSERT INTO chats VALUES ('c1', 'Legacy')");
    db.close();
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' }, supportedVersions: () => [{ store: 'memory.core', version: 3 }] });
    expect(result.taken).toBe(true);
    expect(result.path).toContain('pre-upgrade-v0-');
  });

  it('counts stores in separate data files, not only the main file', () => {
    const parent = scratch();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir);
    mainStore.open(dataDir);
    const side = new Database(join(dataDir, 'side-store.sqlite'));
    runMigrations(side, 'side.store', [{ version: 1, name: 'baseline', up: (db) => { db.run('CREATE TABLE side_rows (id INTEGER PRIMARY KEY)'); } }]);
    side.close();
    const current = recordedSchemaVersions(dataDir);
    expect(current).toContainEqual({ store: 'side.store', version: 1 });
    const supported = [...current.filter((entry) => entry.store !== 'side.store'), { store: 'side.store', version: 2 }];
    expect(preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' }, supportedVersions: () => supported }).taken).toBe(true);
  });

  it('archives the data as it was, and the directory still migrates afterwards', () => {
    const parent = scratch();
    const { dir, version } = olderDirectory();
    const dataDir = join(parent, 'data');
    mkdirSync(dataDir);
    for (const entry of readdirSync(dir)) copyFileSync(join(dir, entry), join(dataDir, entry));
    // Rows written before the upgrade must be in the snapshot and must survive the migration.
    const seed = new Database(join(dataDir, dataFileSpec('main').file));
    seed.run('CREATE TABLE upgrade_canary (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
    seed.run("INSERT INTO upgrade_canary (note) VALUES ('before-1'), ('before-2')");
    seed.close();
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } });
    if (!result.path) throw new Error('no snapshot path returned');
    const archived = readdirSync(result.path, { recursive: true }).map(String).find((name) => name.endsWith(dataFileSpec('main').file));
    if (!archived) throw new Error('the snapshot holds no main file');
    const snapshot = openReadOnlyDatabase(join(result.path, archived));
    try {
      expect(Math.max(...readSchemaVersions(snapshot).filter((entry) => entry.store === 'memory.core').map((entry) => entry.version))).toBe(version);
    } finally {
      snapshot.close();
    }
    expect(canary(join(result.path, archived))).toEqual(['before-1', 'before-2']);
    mainStore.open(dataDir);
    expect(recordedSchemaVersions(dataDir)).toContainEqual({ store: 'memory.core', version: latestVersion() });
    expect(canary(join(dataDir, dataFileSpec('main').file))).toEqual(['before-1', 'before-2']);
  });
});
