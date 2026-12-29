/**
 * #953: the upgrade and rollback commands, with a record and a discard report.
 *
 * The preflight (#950) says what an upgrade would change and the snapshot (#952) gives the
 * upgrade something to go back to. Neither records that an upgrade happened, and a rollback that
 * silently drops everything written since the snapshot is worse than no rollback at all.
 *
 * Both commands are off by default (`WA_UPGRADE_COMMAND`). With the flag off they report that and
 * touch nothing. The record is written beside the data directory, next to the snapshots, so a
 * restore of the data directory cannot carry it away.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { isRecord } from '../mcp/records';
import { restoreBackup, verifyBackup } from './backup';
import { runMigrateCheck, type MigrateCheckReport } from './migrate-check';
import { dataFileSpec } from './sqlite/data-files';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { readSchemaVersions, type SchemaVersion } from './sqlite/migrations';
import { schemaSnapshot } from './sqlite/migration-matrix';
import { mainStoreSchemaVersions, preUpgradeSnapshot } from './upgrade-snapshot';

export const UPGRADE_RECORD_DIR = 'upgrade-records';
export const UPGRADE_RECORD_FILE = 'latest.json';
const RECORD_VERSION = 1;

export interface UpgradeRecord {
  recordVersion: number;
  dataDir: string;
  fromVersions: SchemaVersion[];
  toVersions: SchemaVersion[];
  snapshot: string | null;
  preflightOk: boolean;
  preflightProblems: string[];
  completedAt: number;
  outcome: 'upgraded' | 'failed';
}

export interface UpgradeCommandOptions {
  dataDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: number;
  /** Test seam: the preflight, so a test can make it refuse without building a broken directory. */
  preflight?: (dataDir: string) => Promise<MigrateCheckReport>;
}

export interface RollbackCommandOptions {
  dataDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: number;
  force?: boolean;
}

export type UpgradeOutcome =
  | { status: 'refused'; reason: 'flag_off' | 'preflight' | 'snapshot_failed'; detail: string }
  | { status: 'upgraded'; record: UpgradeRecord };

export type RollbackOutcome =
  | { status: 'refused'; reason: 'flag_off' | 'no_record' | 'no_snapshot' | 'writes_since_snapshot'; detail: string; discarded?: DiscardedWrites }
  | { status: 'rolled_back'; record: UpgradeRecord; discarded: DiscardedWrites; keptAt: string };

/** What a rollback would drop: the rows and versions the snapshot does not contain. */
export interface DiscardedWrites {
  stores: Array<{ store: string; versionNow: number; versionInSnapshot: number; rowsNow: number; rowsInSnapshot: number }>;
  totalRows: number;
}

function flagEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.WA_UPGRADE_COMMAND;
  return value === '1' || value === 'true';
}

function recordPath(dataDir: string): string {
  return join(dirname(dataDir), UPGRADE_RECORD_DIR, UPGRADE_RECORD_FILE);
}

function isUpgradeRecord(value: unknown): value is UpgradeRecord {
  if (!isRecord(value)) return false;
  const candidate = value;
  return candidate.recordVersion === RECORD_VERSION
    && typeof candidate.dataDir === 'string'
    && Array.isArray(candidate.fromVersions)
    && Array.isArray(candidate.toVersions)
    && (candidate.snapshot === null || typeof candidate.snapshot === 'string');
}

export function readUpgradeRecord(dataDir: string): UpgradeRecord | undefined {
  const path = recordPath(dataDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isUpgradeRecord(parsed) ? parsed : undefined;
  } catch {
    // An unreadable record is not a missing one: the caller refuses either way, but says which.
    throw new Error(`The upgrade record at ${path} cannot be read; refusing to guess which snapshot to restore`);
  }
}

function writeUpgradeRecord(dataDir: string, record: UpgradeRecord): string {
  const path = recordPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

function versionsOf(dataDir: string): SchemaVersion[] {
  const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
  try {
    return readSchemaVersions(db);
  } finally {
    db.close();
  }
}

function rowCount(dataDir: string): number {
  const db = openReadOnlyDatabase(join(dataDir, dataFileSpec('main').file));
  try {
    const tables = Object.keys(schemaSnapshot(db).tables);
    return tables.reduce((total, table) => {
      const row = db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM "${table}"`).get();
      return total + (row?.count ?? 0);
    }, 0);
  } finally {
    db.close();
  }
}

export async function runUpgradeCommand(options: UpgradeCommandOptions): Promise<UpgradeOutcome> {
  const env = options.env ?? process.env;
  if (!flagEnabled(env)) {
    return { status: 'refused', reason: 'flag_off', detail: 'WA_UPGRADE_COMMAND is off; nothing was touched' };
  }
  const preflight = await (options.preflight ?? ((dataDir: string) => runMigrateCheck({ dataDir })))(options.dataDir);
  if (!preflight.ok) {
    return {
      status: 'refused',
      reason: 'preflight',
      detail: `the preflight reported ${preflight.problems.length} problem(s): ${preflight.problems.join('; ')}`,
    };
  }

  const fromVersions = versionsOf(options.dataDir);
  // The operator asked for the upgrade, so the snapshot is not optional here.
  const snapshot = preUpgradeSnapshot({ dataDir: options.dataDir, env: { ...env, WA_UPGRADE_SNAPSHOT: '1' }, now: options.now });
  const snapshotPath = snapshot.taken ? snapshot.path ?? null : null;
  if (snapshotPath === null && snapshot.reason !== 'nothing_pending') {
    return { status: 'refused', reason: 'snapshot_failed', detail: `no snapshot was taken: ${snapshot.reason ?? 'unknown'}` };
  }

  new MemoryStore({ dataDir: options.dataDir }).close();
  const record: UpgradeRecord = {
    recordVersion: RECORD_VERSION,
    dataDir: options.dataDir,
    fromVersions,
    toVersions: versionsOf(options.dataDir),
    snapshot: snapshotPath,
    preflightOk: preflight.ok,
    preflightProblems: preflight.problems,
    completedAt: options.now ?? Date.now(),
    outcome: 'upgraded',
  };
  writeUpgradeRecord(options.dataDir, record);
  return { status: 'upgraded', record };
}

/** What the snapshot does not contain, read from the snapshot restored into a throwaway copy. */
export function discardedSinceSnapshot(dataDir: string, snapshotDir: string): DiscardedWrites {
  const copy = mkdtempSync(join(tmpdir(), 'rollback-compare-'));
  try {
    restoreBackup({ archiveDir: snapshotDir, dataDir: copy, supportedVersions: mainStoreSchemaVersions });
    const nowVersions = versionsOf(dataDir);
    const snapshotVersions = versionsOf(copy);
    const stores = nowVersions.map((entry) => {
      const inSnapshot = snapshotVersions.find((candidate) => candidate.store === entry.store)?.version ?? 0;
      return {
        store: entry.store,
        versionNow: entry.version,
        versionInSnapshot: inSnapshot,
        rowsNow: rowCount(dataDir),
        rowsInSnapshot: rowCount(copy),
      };
    });
    return { stores, totalRows: stores.reduce((total, store) => total + Math.max(0, store.rowsNow - store.rowsInSnapshot), 0) };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

export async function runRollbackCommand(options: RollbackCommandOptions): Promise<RollbackOutcome> {
  const env = options.env ?? process.env;
  if (!flagEnabled(env)) {
    return { status: 'refused', reason: 'flag_off', detail: 'WA_UPGRADE_COMMAND is off; nothing was touched' };
  }
  const record = readUpgradeRecord(options.dataDir);
  if (!record) {
    return { status: 'refused', reason: 'no_record', detail: 'there is no upgrade record beside this data directory' };
  }
  if (!record.snapshot) {
    return { status: 'refused', reason: 'no_snapshot', detail: 'the upgrade record names no snapshot' };
  }
  if (!existsSync(record.snapshot)) {
    return { status: 'refused', reason: 'no_snapshot', detail: `the snapshot ${record.snapshot} is not there` };
  }
  verifyBackup(record.snapshot);

  const discarded = discardedSinceSnapshot(options.dataDir, record.snapshot);
  const writes = discarded.totalRows > 0 || discarded.stores.some((store) => store.versionNow > store.versionInSnapshot);
  if (writes && options.force !== true) {
    return {
      status: 'refused',
      reason: 'writes_since_snapshot',
      detail: 'the data directory changed since the snapshot; re-run with --force to restore anyway and lose those writes',
      discarded,
    };
  }
  // The discarded state is kept, not deleted: the restore needs an empty directory, and an
  // operator who forced a rollback may still want what was there.
  const keptAt = join(dirname(options.dataDir), `rollback-discard-${new Date(options.now ?? Date.now()).toISOString().replace(/[:.]/g, '-')}`);
  renameSync(options.dataDir, keptAt);
  mkdirSync(options.dataDir, { recursive: true });
  restoreBackup({ archiveDir: record.snapshot, dataDir: options.dataDir, supportedVersions: mainStoreSchemaVersions });
  return { status: 'rolled_back', record, discarded, keptAt };
}

export function formatUpgradeOutcome(outcome: UpgradeOutcome): string {
  if (outcome.status === 'refused') return `upgrade refused: ${outcome.detail}`;
  const record = outcome.record;
  // Database-level facts first, then only the stores that actually moved: the full version list
  // belongs in the record, not in a line the operator has to read past.
  const moved = record.toVersions.filter((entry) => {
    const before = record.fromVersions.find((candidate) => candidate.store === entry.store)?.version ?? 0;
    return before !== entry.version;
  });
  const lines = [
    `upgrade recorded at ${record.dataDir}`,
    `  stores: ${record.toVersions.length} checked, ${moved.length} moved`,
    `  snapshot: ${record.snapshot ?? 'none (nothing was pending)'}`,
  ];
  for (const entry of moved) {
    const before = record.fromVersions.find((candidate) => candidate.store === entry.store)?.version ?? 0;
    lines.push(`    ${entry.store}: v${before} -> v${entry.version}`);
  }
  return lines.join('\n');
}

export function formatRollbackOutcome(outcome: RollbackOutcome): string {
  if (outcome.status === 'refused') {
    const lines = [`rollback refused: ${outcome.detail}`];
    if (outcome.discarded) lines.push(...discardedLines(outcome.discarded));
    return lines.join('\n');
  }
  return [
    `rolled back ${outcome.record.dataDir} to the snapshot taken at ${outcome.record.snapshot}`,
    ...discardedLines(outcome.discarded),
    `  the discarded state is kept at ${outcome.keptAt}`,
  ].join('\n');
}

/** Database-level totals first, then the per-store detail; never the same fact twice. */
function discardedLines(discarded: DiscardedWrites): string[] {
  const lines = [`  discarded ${discarded.totalRows} row(s) written after the snapshot`];
  for (const store of discarded.stores) {
    if (store.rowsNow === store.rowsInSnapshot && store.versionNow === store.versionInSnapshot) continue;
    lines.push(`    ${store.store}: v${store.versionNow} -> v${store.versionInSnapshot}, rows ${store.rowsNow} -> ${store.rowsInSnapshot}`);
  }
  return lines;
}
