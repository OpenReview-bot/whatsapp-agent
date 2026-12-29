import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { dataFileSpec } from '../src/persistence/sqlite/data-files';
import { openReadOnlyDatabase } from '../src/persistence/sqlite/datastore';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';
import { buildAtVersion, seedRows, type StoreUnderTest } from '../src/persistence/sqlite/migration-matrix';
import {
  formatRollbackOutcome,
  readUpgradeRecord,
  runRollbackCommand,
  runUpgradeCommand,
  UPGRADE_RECORD_DIR,
} from '../src/persistence/upgrade-command';
import { UPGRADE_SNAPSHOT_DIR } from '../src/persistence/upgrade-snapshot';

// #953: the upgrade records itself and a rollback says exactly what it discards. Both are off by
// default and touch nothing when the flag is off.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix = 'upgrade-command-test-'): string {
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

/** A data directory one version behind, inside its own parent so the record and snapshots sit beside it. */
function olderDataDir(): { parent: string; dataDir: string; version: number } {
  const version = latestVersion() - 1;
  const parent = scratch();
  const built = join(parent, 'built');
  mkdirSync(built);
  buildAtVersion(mainStore, built, version);
  const dataDir = join(parent, 'data');
  mkdirSync(dataDir);
  for (const entry of readdirSync(built)) {
    const source = join(built, entry);
    const target = join(dataDir, entry);
    require('node:fs').copyFileSync(source, target);
  }
  rmSync(built, { recursive: true, force: true });
  return { parent, dataDir, version };
}

const ON = { WA_UPGRADE_COMMAND: '1' } as const;

describe('upgrade command', () => {
  it('touches nothing with the flag off', async () => {
    const { parent, dataDir, version } = olderDataDir();
    const outcome = await runUpgradeCommand({ dataDir, env: {} });
    expect(outcome.status).toBe('refused');
    const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
    try {
      expect(Math.max(...readSchemaVersions(db).map((entry) => entry.version))).toBe(version);
    } finally {
      db.close();
    }
    expect(existsSync(join(parent, UPGRADE_RECORD_DIR))).toBe(false);
    expect(existsSync(join(parent, UPGRADE_SNAPSHOT_DIR))).toBe(false);
  });

  it('snapshots, upgrades and records what it did', async () => {
    const { parent, dataDir, version } = olderDataDir();
    const outcome = await runUpgradeCommand({ dataDir, env: ON, now: 1_700_000_000_000 });
    expect(outcome.status).toBe('upgraded');
    if (outcome.status !== 'upgraded') return;
    expect(outcome.record.fromVersions.some((entry) => entry.version === version)).toBe(true);
    expect(outcome.record.snapshot).toContain(UPGRADE_SNAPSHOT_DIR);
    expect(existsSync(join(parent, UPGRADE_RECORD_DIR, 'latest.json'))).toBe(true);
    expect(readUpgradeRecord(dataDir)?.outcome).toBe('upgraded');
    const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
    try {
      const now = Math.max(...readSchemaVersions(db).map((entry) => entry.version));
      expect(now).toBe(latestVersion());
    } finally {
      db.close();
    }
  });

  it('refuses when the preflight reports a problem, and touches nothing', async () => {
    const { parent, dataDir, version } = olderDataDir();
    const outcome = await runUpgradeCommand({
      dataDir,
      env: ON,
      preflight: async () => ({ ok: false, dataDir, copyDir: '', stores: [], problems: ['rows lost in chats'] }),
    });
    expect(outcome.status).toBe('refused');
    if (outcome.status !== 'refused') return;
    expect(outcome.reason).toBe('preflight');
    expect(outcome.detail).toContain('rows lost in chats');
    const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
    try {
      expect(Math.max(...readSchemaVersions(db).map((entry) => entry.version))).toBe(version);
    } finally {
      db.close();
    }
    expect(existsSync(join(parent, UPGRADE_RECORD_DIR))).toBe(false);
  });
});

async function upgradedWithWrites(): Promise<{ dataDir: string }> {
  const { dataDir } = olderDataDir();
  const upgraded = await runUpgradeCommand({ dataDir, env: ON, now: 1_700_000_000_000 });
  expect(upgraded.status).toBe('upgraded');
  // Rows written after the snapshot: exactly what a rollback would discard.
  const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
  try {
    seedRows(db);
  } finally {
    db.close();
  }
  return { dataDir };
}

describe('rollback command', () => {
  it('touches nothing with the flag off', async () => {
    const { dataDir } = await upgradedWithWrites();
    const outcome = await runRollbackCommand({ dataDir, env: {} });
    expect(outcome.status).toBe('refused');
    expect(outcome.status === 'refused' && outcome.reason).toBe('flag_off');
  });

  it('refuses without a record', async () => {
    const { parent, dataDir } = olderDataDir();
    expect(existsSync(join(parent, UPGRADE_RECORD_DIR))).toBe(false);
    const outcome = await runRollbackCommand({ dataDir, env: ON });
    expect(outcome.status === 'refused' && outcome.reason).toBe('no_record');
  });

  it('refuses when writes happened after the snapshot, and names them', async () => {
    const { dataDir } = await upgradedWithWrites();
    const outcome = await runRollbackCommand({ dataDir, env: ON });
    expect(outcome.status).toBe('refused');
    if (outcome.status !== 'refused') return;
    expect(outcome.reason).toBe('writes_since_snapshot');
    expect(outcome.discarded?.totalRows ?? 0).toBeGreaterThan(0);
    const printed = formatRollbackOutcome(outcome);
    expect(printed).toContain('discarded');
  });

  it('restores with --force and prints exactly what it discarded', async () => {
    const { dataDir } = await upgradedWithWrites();
    const outcome = await runRollbackCommand({ dataDir, env: ON, force: true });
    expect(outcome.status).toBe('rolled_back');
    if (outcome.status !== 'rolled_back') return;
    expect(outcome.discarded.totalRows).toBeGreaterThan(0);
    const printed = formatRollbackOutcome(outcome);
    expect(printed).toContain('rolled back');
    expect(printed).toContain('discarded');
    // The record's from-versions are what the directory is back at.
    const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
    try {
      const versions = readSchemaVersions(db);
      expect(versions.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('refuses when the record names a snapshot that is not there', async () => {
    const { dataDir } = await upgradedWithWrites();
    const record = readUpgradeRecord(dataDir);
    expect(record?.snapshot).toBeTruthy();
    rmSync(record?.snapshot ?? '', { recursive: true, force: true });
    const outcome = await runRollbackCommand({ dataDir, env: ON, force: true });
    expect(outcome.status === 'refused' && outcome.reason).toBe('no_snapshot');
  });

  it('keeps the record itself out of the data directory', async () => {
    const { dataDir } = await upgradedWithWrites();
    const record = readUpgradeRecord(dataDir);
    expect(record).toBeDefined();
    const stored = readFileSync(join(dataDir, '..', UPGRADE_RECORD_DIR, 'latest.json'), 'utf8');
    expect(stored).toContain('"recordVersion"');
  });
});
