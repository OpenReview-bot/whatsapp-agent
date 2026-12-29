import { afterEach, describe, expect, it } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import {
  formatPreUpgradeSnapshot,
  pendingStores,
  preUpgradeSnapshot,
  recordedSchemaVersions,
  UPGRADE_SNAPSHOT_DIR,
} from '../src/persistence/upgrade-snapshot';
import { dataFileSpec } from '../src/persistence/sqlite/data-files';
import { openReadOnlyDatabase } from '../src/persistence/sqlite/datastore';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';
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
    mainStore.open(dataDir);
    const result = preUpgradeSnapshot({ dataDir, env: { WA_UPGRADE_SNAPSHOT: '1' } });
    expect(result.taken).toBe(false);
    expect(result.reason).toBe('nothing_pending');
    expect(snapshotsOf(dataDir)).toHaveLength(0);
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

  it('treats only a missing main file as a fresh install, and fails on one it cannot read', () => {
    expect(recordedSchemaVersions(scratch())).toEqual([]);
    const dir = scratch();
    writeFileSync(join(dir, dataFileSpec('main').file), 'not a database');
    expect(() => recordedSchemaVersions(dir)).toThrow();
  });
});
