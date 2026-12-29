/**
 * #952: the snapshot an upgrade takes for itself, before any migration runs.
 *
 * An upgrade is: stop the process, replace the code, start it, and the store migrates on first
 * open. Nothing tied a backup to that moment, so the safe path depended on the operator
 * remembering to run `backup` first. This takes one automatically, stamped with the version being
 * left, and only when the data directory actually has pending migrations.
 *
 * Flag off by default (`WA_UPGRADE_SNAPSHOT`): with the flag off this reads nothing it would not
 * already read and writes nothing. With the flag on, a snapshot that cannot be written fails the
 * start rather than letting the migration run without one.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { createBackup, verifyBackup } from './backup';
import { dataFileSpec } from './sqlite/data-files';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { readSchemaVersions, type SchemaVersion } from './sqlite/migrations';

/** Where snapshots live: beside the data directory, so a snapshot never contains earlier snapshots. */
export const UPGRADE_SNAPSHOT_DIR = 'upgrade-snapshots';

export interface PreUpgradeSnapshotResult {
  taken: boolean;
  /** The snapshot directory, when one was taken. */
  path?: string;
  /** The versions the snapshot was taken at, per store. */
  fromVersions: SchemaVersion[];
  /** Why no snapshot was taken, when none was. */
  reason?: 'flag_off' | 'no_data' | 'nothing_pending';
}

export interface PreUpgradeSnapshotOptions {
  dataDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: number;
  /** Test seam: the versions this build would write. Defaults to opening a store in a scratch directory. */
  supportedVersions?: () => readonly SchemaVersion[];
}

function flagEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.WA_UPGRADE_SNAPSHOT;
  return value === '1' || value === 'true';
}

/**
 * The versions this build writes, read from a store built empty in a scratch directory. The same
 * read the migrate-check preflight uses, kept here so a boot does not spawn the probe runtime.
 */
export function supportedSchemaVersions(): SchemaVersion[] {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-snapshot-supported-'));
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

/** The versions already recorded in this data directory, or none when it has no main file yet. */
export function recordedSchemaVersions(dataDir: string): SchemaVersion[] {
  // A missing file is a fresh install. Any other failure to open it propagates, so a start with the
  // flag on never runs its migrations past a main file it could not read.
  const mainFile = join(dataDir, dataFileSpec('main').file);
  if (!existsSync(mainFile)) return [];
  const db = openReadOnlyDatabase(mainFile);
  try {
    return readSchemaVersions(db);
  } finally {
    db.close();
  }
}

/** The stores whose recorded version is behind what this build writes. */
export function pendingStores(recorded: readonly SchemaVersion[], supported: readonly SchemaVersion[]): SchemaVersion[] {
  const current = new Map(recorded.map((entry) => [entry.store, entry.version]));
  return supported
    .filter((entry) => (current.get(entry.store) ?? 0) < entry.version)
    .map((entry) => ({ store: entry.store, version: current.get(entry.store) ?? 0 }));
}

export function preUpgradeSnapshot(options: PreUpgradeSnapshotOptions): PreUpgradeSnapshotResult {
  const env = options.env ?? process.env;
  if (!flagEnabled(env)) return { taken: false, fromVersions: [], reason: 'flag_off' };

  const recorded = recordedSchemaVersions(options.dataDir);
  if (recorded.length === 0) return { taken: false, fromVersions: [], reason: 'no_data' };

  const supported = (options.supportedVersions ?? supportedSchemaVersions)();
  if (pendingStores(recorded, supported).length === 0) {
    return { taken: false, fromVersions: recorded, reason: 'nothing_pending' };
  }

  const stamp = new Date(options.now ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  const fromVersions = recorded.toSorted((a, b) => a.store.localeCompare(b.store));
  const highest = Math.max(...fromVersions.map((entry) => entry.version));
  const path = join(dirname(options.dataDir), UPGRADE_SNAPSHOT_DIR, `pre-upgrade-v${highest}-${stamp}`);
  try {
    mkdirSync(dirname(path), { recursive: true });
    createBackup({ dataDir: options.dataDir, outDir: path, appVersion: `pre-upgrade-v${highest}` });
    verifyBackup(path);
  } catch (error) {
    // Fail closed: a migration without the snapshot it was supposed to have is worse than a start
    // that stops and says so.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Pre-upgrade snapshot failed at ${path}; no migration was run. ${detail}`, { cause: error });
  }
  return { taken: true, path, fromVersions };
}

/** One line for the boot log, naming the snapshot and the versions it was taken at. */
export function formatPreUpgradeSnapshot(result: PreUpgradeSnapshotResult): string {
  if (!result.taken) return `pre-upgrade snapshot skipped: ${result.reason}`;
  const versions = result.fromVersions.map((entry) => `${entry.store} v${entry.version}`).join(', ');
  return `pre-upgrade snapshot taken at ${result.path} (${versions})`;
}
