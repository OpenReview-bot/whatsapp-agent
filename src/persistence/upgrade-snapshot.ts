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
import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { createBackup, verifyBackup } from './backup';
import { collectSchemaStatus } from './sqlite/db-status';
import { dataFileSpec } from './sqlite/data-files';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { readSchemaVersions, type SchemaVersion } from './sqlite/migrations';
import { supportedSchemaVersions } from './supported-versions';

/**
 * Where snapshots live: beside the data directory, never inside it, because the schema status
 * and other tools walk the data directory recursively and would read a snapshot as live data.
 * Container setups mount this folder as its own volume so a snapshot outlives the container.
 */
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
  /**
   * Test seam: the versions this build would write. Defaults to the probe runtime in
   * supported-versions.ts, which covers every store a fresh start opens, not only the main file.
   */
  supportedVersions?: () => readonly SchemaVersion[];
}

function flagEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.WA_UPGRADE_SNAPSHOT;
  return value === '1' || value === 'true';
}

/**
 * The versions the main database file is written at by this build, read from a store built empty
 * in a scratch directory. migrate-check uses it to restore a copy of the main file.
 */
export function mainStoreSchemaVersions(): SchemaVersion[] {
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

/**
 * True when the main file exists, even as a dangling link or one this process cannot read. Only a
 * plain missing entry counts as a fresh install; anything else must go through the snapshot.
 */
export function hasMainFile(dataDir: string): boolean {
  try {
    lstatSync(join(dataDir, dataFileSpec('main').file));
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Stops the start when the main entry exists but is no readable regular file, such as a dangling
 * link. The schema scan only reads regular files, so without this a dangling main link beside an
 * up-to-date side file would pass as nothing pending, and the store would then create a fresh
 * main database at the link target and migrate it with no snapshot of the main data.
 */
export function assertMainIsFile(dataDir: string): void {
  const main = join(dataDir, dataFileSpec('main').file);
  let isFile: boolean;
  try {
    isFile = statSync(main).isFile();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Main data file ${main} cannot be read; no migration was run. ${detail}`, { cause: error });
  }
  if (!isFile) throw new Error(`Main data file ${main} is not a regular file; no migration was run.`);
}

/**
 * The versions recorded in every data file of this directory. A file whose versions cannot be read
 * stops the check: a start with the flag on never migrates past a file it could not inspect. A
 * populated legacy file with no version table records nothing, so all its stores count as pending.
 */
export function recordedSchemaVersions(dataDir: string): SchemaVersion[] {
  const statuses = collectSchemaStatus(dataDir);
  const unreadable = statuses.filter((status) => status.error !== undefined);
  if (unreadable.length > 0) {
    throw new Error(`Cannot read schema versions in ${unreadable.map((status) => `${status.file} (${status.error})`).join(', ')}`);
  }
  return statuses.flatMap((status) => status.stores);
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

  if (!hasMainFile(options.dataDir)) return { taken: false, fromVersions: [], reason: 'no_data' };
  assertMainIsFile(options.dataDir);
  const recorded = recordedSchemaVersions(options.dataDir);

  const supported = (options.supportedVersions ?? supportedSchemaVersions)();
  // #976: a store this build knows and the directory does not carry has never been created here,
  // which is absent, not behind. Compare only the stores the directory actually records; a
  // directory that records no versions at all keeps the full list, because that is the legacy
  // populated file that must be snapshotted before it is migrated.
  const carried = new Set(recorded.map((entry) => entry.store));
  const comparable = recorded.length === 0 ? supported : supported.filter((entry) => carried.has(entry.store));
  if (pendingStores(recorded, comparable).length === 0) {
    return { taken: false, fromVersions: recorded, reason: 'nothing_pending' };
  }

  const stamp = new Date(options.now ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  const fromVersions = recorded.toSorted((a, b) => a.store.localeCompare(b.store));
  const highest = Math.max(0, ...fromVersions.map((entry) => entry.version));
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
