import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createBackup, restoreBackup, verifyBackup } from '../persistence/backup';
import { ACCOUNT_ISOLATION_INVENTORY, multiplexingBlocked } from '../persistence/account-isolation-inventory';
import { DataDirectoryUse } from '../persistence/data-directory-use';
import { combinedDigest, dataDirDigest } from '../persistence/install-drills';
import { collectSchemaStatus } from '../persistence/sqlite/db-status';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';
import type { SchemaVersion } from '../persistence/sqlite/migrations';
import type { AccountRecord, AccountRegistry, AccountRegistryReader } from './account-registry';

/**
 * #220 (AC-25): move today's single-session data directory into a registered account's own
 * directory. `planAccountMigration` only reads: it reports what would move and every reason the
 * move is refused. `runAccountMigration` works in journaled phases (plan, backup, copy, verify,
 * switch) that resume after an interruption. The source directory is never written or removed; a
 * partial copy is moved aside into the work folder before the copy runs again.
 */

export const MIGRATION_PHASES = ['plan', 'backup', 'copy', 'verify', 'switch'] as const;
export type MigrationPhase = (typeof MIGRATION_PHASES)[number];

export type MigrationBlocker =
  | 'account_not_found'
  | 'account_not_active'
  | 'source_missing'
  | 'source_is_target'
  | 'target_not_empty'
  | 'session_outside_data_dir'
  | 'number_conflict'
  | 'unreadable_store';

export interface MigrationPlan {
  accountId: string;
  sourceDataDir: string;
  targetDataDir: string;
  /** Each SQLite file with the schema versions it holds, sorted by file name. */
  stores: { file: string; versions: string[] }[];
  sessionPaired: boolean;
  /** The paired number found in the source session, when there is one. */
  pairedNumber: string | null;
  /** Logical fingerprint of the source; the copy must match it. */
  sourceFingerprint: string;
  /** Scopes the isolation inventory has not proven. One process per account keeps them apart. */
  unprovenScopes: string[];
  blockers: MigrationBlocker[];
}

function filesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).toSorted() : [];
}

function readPairedNumber(sessionDir: string): string | null {
  const path = join(sessionDir, 'creds.json');
  if (!existsSync(path)) return null;
  try {
    const creds: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof creds !== 'object' || creds === null || !('me' in creds)) return null;
    const me: unknown = creds.me;
    if (typeof me !== 'object' || me === null || !('id' in me) || typeof me.id !== 'string') return null;
    // A Baileys id may carry a device suffix (123:4@s.whatsapp.net); the number is the part before it.
    const [user = '', server = ''] = me.id.split('@');
    const number = user.split(':')[0] ?? '';
    return number && server ? `${number}@${server}` : null;
  } catch {
    return null;
  }
}

function targetBlockers(account: AccountRecord | undefined, source: string): MigrationBlocker[] {
  if (!account) return ['account_not_found'];
  const blockers: MigrationBlocker[] = [];
  if (account.status !== 'active') blockers.push('account_not_active');
  if (resolve(account.dataDir) === source) blockers.push('source_is_target');
  else if (filesIn(account.dataDir).length > 0) blockers.push('target_not_empty');
  if (resolve(account.sessionDir) !== join(resolve(account.dataDir), DATA_DIRECTORIES.session.dir)) blockers.push('session_outside_data_dir');
  return blockers;
}

/** Reads the source and the registry; writes nothing anywhere. */
export function planAccountMigration(options: { registry: AccountRegistryReader; accountId: string; sourceDataDir: string }): MigrationPlan {
  const source = resolve(options.sourceDataDir);
  const account = options.registry.get(options.accountId);
  const blockers = targetBlockers(account, source);
  const sourceExists = existsSync(source);
  if (!sourceExists) blockers.push('source_missing');

  const status = sourceExists ? collectSchemaStatus(source) : [];
  if (status.some((file) => file.error !== undefined)) blockers.push('unreadable_store');
  const stores = status
    .filter((file) => file.error === undefined)
    .map((file) => ({ file: file.file, versions: file.stores.map(({ store, version }) => `${store}=${version}`) }))
    .toSorted((a, b) => a.file.localeCompare(b.file));

  const pairedNumber = sourceExists ? readPairedNumber(join(source, DATA_DIRECTORIES.session.dir)) : null;
  if (pairedNumber && options.registry.findByNumber(pairedNumber).some((other) => other.id !== options.accountId)) {
    blockers.push('number_conflict');
  }

  let sourceFingerprint = '';
  if (sourceExists && !blockers.includes('unreadable_store')) sourceFingerprint = combinedDigest(dataDirDigest(source));

  return {
    accountId: options.accountId,
    sourceDataDir: source,
    targetDataDir: account ? resolve(account.dataDir) : '',
    stores,
    sessionPaired: pairedNumber !== null,
    pairedNumber,
    sourceFingerprint,
    unprovenScopes: ACCOUNT_ISOLATION_INVENTORY.filter(multiplexingBlocked).map((scope) => scope.id).toSorted(),
    blockers: [...new Set(blockers)].toSorted(),
  };
}

export interface MigrationJournal {
  accountId: string;
  sourceDataDir: string;
  targetDataDir: string;
  sourceFingerprint: string;
  phases: Partial<Record<MigrationPhase, { at: number; detail: string }>>;
  quarantined: string[];
}

export type MigrationOutcome =
  | { ok: true; journal: MigrationJournal; ranPhases: MigrationPhase[] }
  | { ok: false; reason: 'blocked'; blockers: MigrationBlocker[] }
  | { ok: false; reason: 'source_changed' | 'source_in_use' | 'journal_mismatch' | 'verify_failed'; detail: string; journal?: MigrationJournal };

const JOURNAL_FILE = 'journal.json';
const BACKUP_DIR = 'backup';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string';
}

function phaseEntry(value: unknown): { at: number; detail: string } | undefined {
  if (typeof value !== 'object' || value === null || !('at' in value) || !('detail' in value)) return undefined;
  return typeof value.at === 'number' && text(value.detail) ? { at: value.at, detail: value.detail } : undefined;
}

function readJournal(workDir: string): MigrationJournal | undefined {
  const path = join(workDir, JOURNAL_FILE);
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const unreadable = new Error(`The migration journal in ${workDir} is not readable`);
  if (!isRecord(parsed)) throw unreadable;
  const { accountId, sourceDataDir, targetDataDir, sourceFingerprint, phases, quarantined } = parsed;
  if (!text(accountId) || !text(sourceDataDir) || !text(targetDataDir) || !text(sourceFingerprint)) throw unreadable;
  if (!isRecord(phases) || !Array.isArray(quarantined) || !quarantined.every(text)) throw unreadable;
  const journal: MigrationJournal = { accountId, sourceDataDir, targetDataDir, sourceFingerprint, phases: {}, quarantined: [...quarantined] };
  for (const phase of MIGRATION_PHASES) {
    const entry = phaseEntry(phases[phase]);
    if (entry) journal.phases[phase] = entry;
  }
  return journal;
}

/** Written to a temporary file and renamed, so an interruption never leaves half a journal. */
function writeJournal(workDir: string, journal: MigrationJournal): void {
  const path = join(workDir, JOURNAL_FILE);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function sourceInUse(source: string): string | undefined {
  try {
    DataDirectoryUse.takeOver(source).release();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A partial copy goes into the work folder, never deleted, and the target starts empty again. */
function quarantineTarget(journal: MigrationJournal, workDir: string, now: number): void {
  if (filesIn(journal.targetDataDir).length === 0) return;
  const aside = join(workDir, `quarantine-${now}-${journal.quarantined.length + 1}`);
  renameSync(journal.targetDataDir, aside);
  mkdirSync(journal.targetDataDir, { recursive: true, mode: 0o700 });
  journal.quarantined.push(aside);
}

export interface MigrationRunOptions {
  registry: AccountRegistry;
  accountId: string;
  sourceDataDir: string;
  /** Owner-only folder for the journal, the backup and anything quarantined. Reuse it to resume. */
  workDir: string;
  appVersion: string;
  supportedVersions: () => readonly SchemaVersion[];
  now: () => number;
  /** Test hook: runs before a phase starts, to simulate an interruption. */
  beforePhase?: (phase: MigrationPhase) => void;
}

function resumeOrStart(options: MigrationRunOptions, source: string): MigrationOutcome | MigrationJournal {
  const existing = readJournal(options.workDir);
  if (existing) {
    if (existing.accountId !== options.accountId || existing.sourceDataDir !== source) {
      return { ok: false, reason: 'journal_mismatch', detail: `The journal in ${options.workDir} belongs to another migration` };
    }
    return existing;
  }
  options.beforePhase?.('plan');
  const plan = planAccountMigration({ registry: options.registry, accountId: options.accountId, sourceDataDir: source });
  if (plan.blockers.length > 0) return { ok: false, reason: 'blocked', blockers: plan.blockers };
  const journal: MigrationJournal = {
    accountId: plan.accountId,
    sourceDataDir: plan.sourceDataDir,
    targetDataDir: plan.targetDataDir,
    sourceFingerprint: plan.sourceFingerprint,
    phases: { plan: { at: options.now(), detail: `${plan.stores.length} stores, session ${plan.sessionPaired ? 'paired' : 'not paired'}` } },
    quarantined: [],
  };
  writeJournal(options.workDir, journal);
  return journal;
}

/**
 * Runs or resumes the migration. Each finished phase is journaled before the next starts, so a rerun
 * after any interruption skips what is done and repeats only the phase that was cut short.
 */
export function runAccountMigration(options: MigrationRunOptions): MigrationOutcome {
  const source = resolve(options.sourceDataDir);
  mkdirSync(options.workDir, { recursive: true, mode: 0o700 });
  const started = resumeOrStart(options, source);
  if (!('phases' in started)) return started;
  const journal = started;
  const ranPhases: MigrationPhase[] = [];
  const backupDir = join(options.workDir, BACKUP_DIR);
  const finish = (phase: MigrationPhase, detail: string): void => {
    journal.phases[phase] = { at: options.now(), detail };
    writeJournal(options.workDir, journal);
    ranPhases.push(phase);
  };

  if (!journal.phases.switch) {
    // Freeze: no agent may be running on the source while it is copied and checked.
    const busy = sourceInUse(source);
    if (busy) return { ok: false, reason: 'source_in_use', detail: busy, journal };
    const now = combinedDigest(dataDirDigest(source));
    if (now !== journal.sourceFingerprint) {
      return { ok: false, reason: 'source_changed', detail: 'The source data changed since the plan; start a new migration with a fresh work folder', journal };
    }
  }

  if (!journal.phases.backup) {
    options.beforePhase?.('backup');
    rmSync(backupDir, { recursive: true, force: true });
    const manifest = createBackup({ dataDir: source, outDir: backupDir, appVersion: options.appVersion });
    finish('backup', `${manifest.entries.length} entries`);
  }

  if (!journal.phases.copy) {
    options.beforePhase?.('copy');
    verifyBackup(backupDir);
    quarantineTarget(journal, options.workDir, options.now());
    const restored = restoreBackup({ archiveDir: backupDir, dataDir: journal.targetDataDir, supportedVersions: options.supportedVersions });
    finish('copy', `${restored.files} files`);
  }

  if (!journal.phases.verify) {
    options.beforePhase?.('verify');
    const copied = combinedDigest(dataDirDigest(journal.targetDataDir));
    if (copied !== journal.sourceFingerprint) {
      quarantineTarget(journal, options.workDir, options.now());
      delete journal.phases.copy;
      writeJournal(options.workDir, journal);
      return { ok: false, reason: 'verify_failed', detail: 'The copy does not match the source; it was moved aside and the copy will run again', journal };
    }
    finish('verify', 'copy matches the source fingerprint');
  }

  if (!journal.phases.switch) {
    options.beforePhase?.('switch');
    finish('switch', `start the account process on ${journal.targetDataDir}; the source stays untouched for rollback`);
  }

  return { ok: true, journal, ranPhases };
}
