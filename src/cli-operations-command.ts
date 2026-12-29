import { MemoryStore } from './domain/memory-store';
import { resolveDataDir } from './domain/data-dir';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DATA_DIRECTORIES } from './persistence/sqlite/data-files';
import { createBackup, restoreBackup } from './persistence/backup';
import {
  formatDrillReport,
  runCleanInstallDrill,
  runRollbackDrill,
  runUpgradeDrill,
  type DrillName,
} from './persistence/install-drills';
import { supportedSchemaVersions } from './persistence/supported-versions';
import { formatMigrateCheck, runMigrateCheck } from './persistence/migrate-check';
import { formatRollbackOutcome, formatUpgradeOutcome, runRollbackCommand, runUpgradeCommand } from './persistence/upgrade-command';
import { runCrashDrill } from './persistence/crash-drill';
import { runModeRollbackDrill } from './persistence/mode-drill';
import { runSecondOwnerDrill } from './persistence/second-owner-drill';
import { openAccountRegistry, readAccountRegistry } from './accounts/account-binding';
import { planAccountMigration, runAccountMigration } from './accounts/account-migration';
import { formatPilotEvidence, runPilotGate, writePilotEvidence } from './accounts/pilot-gate';

/** Backup, restore, archive, drills, account migration and pilot-check CLI commands. */

export function appVersion(): string {
  const pkg: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const version: unknown = typeof pkg === 'object' && pkg !== null ? Reflect.get(pkg, 'version') : undefined;
  return typeof version === 'string' ? version : 'unknown';
}

/** #249: an online snapshot of the data directory into a new folder. */
export function backup(options: string[]) {
  const outFlag = options.indexOf('--out');
  const out = outFlag >= 0 ? options[outFlag + 1] : undefined;
  if (outFlag >= 0 && (!out || out.startsWith('--'))) {
    console.log('Usage: bun run cli backup [--out <folder>] [--no-session]');
    process.exitCode = 1;
    return;
  }
  const includeSession = !options.includes('--no-session');
  // Milliseconds keep two backups started in the same second apart.
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  if (!out) mkdirSync('backups', { recursive: true });
  const outDir = resolve(out ?? join('backups', `wa-backup-${stamp}`));
  const manifest = createBackup({ dataDir: resolveDataDir(), outDir, appVersion: appVersion(), includeSession });
  const bytes = manifest.entries.reduce((sum, entry) => sum + entry.bytes, 0);
  console.log(`Backed up ${manifest.entries.length} files (${bytes} bytes) to ${outDir}`);
  if (!out) console.log('In a container, pass --out on a mounted volume, or the backup goes when the container does.');
  if (manifest.entries.some((entry) => entry.path.startsWith(`data/${DATA_DIRECTORIES.session.dir}/`))) {
    console.log('This backup holds the WhatsApp session keys: anyone who has it can use the number. Keep it private, or run with --no-session.');
  }
}

/** #249: restore a backup folder into an empty data directory. */
export function restore(options: string[]) {
  const archiveDir = options[0];
  if (!archiveDir) {
    console.log('Usage: bun run cli restore <backup folder>');
    process.exitCode = 1;
    return;
  }
  const dataDir = resolveDataDir();
  const { files, manifest, uncheckedStores } = restoreBackup({ archiveDir, dataDir, supportedVersions: supportedSchemaVersions });
  console.log(`Restored ${files} files from a ${manifest.appVersion} backup into ${dataDir}`);
  if (uncheckedStores.length > 0) {
    console.log(`Not checked before restore (opened on first use, checked then): ${uncheckedStores.join(', ')}`);
  }
  if (!manifest.includesSession) console.log('The backup had no WhatsApp session; pair the number again with: bun run cli pair');
}

export async function archiveCommand(argv: string[]) {
  const dataDir = resolveDataDir();
  const store = new MemoryStore({ dataDir });
  try {
    const archive = store.getWebhookArchive();
    const ledger = store.getInboundJobLedger();
    const [sub, id] = argv;
    if (sub === 'requeue') {
      if (!id) {
        console.error('Usage: bun run cli archive requeue <row-id>');
        process.exitCode = 1;
        return;
      }
      const requeued = archive.requeue(id, Date.now());
      console.log(requeued
        ? `Requeued ${id}; the running agent replay sweep will re-drive it.`
        : `Archive row ${id} not found or not requeueable.`);
      if (!requeued) process.exitCode = 1;
      return;
    }
    if (sub === 'requeue-job') {
      if (!id) {
        console.error('Usage: bun run cli archive requeue-job <chatId:messageId>');
        process.exitCode = 1;
        return;
      }
      const job = ledger.requeue(id, Date.now());
      console.log(job
        ? `Requeued inbound job ${id}; the recovery sweep will re-drive it.`
        : `Inbound job ${id} not found or not failed.`);
      if (!job) process.exitCode = 1;
      return;
    }
    if (sub === 'list') {
      for (const row of archive.list(20)) {
        console.log(`${row.id} ${row.provider} ${row.status} attempts=${row.attempts} reason=${row.reasonCode ?? '-'} received=${new Date(row.receivedAt).toISOString()}`);
      }
      for (const job of ledger.listByState('failed', 20)) {
        console.log(`job ${job.id} failed attempts=${job.attemptCount} error=${job.lastError ?? '-'}`);
      }
      return;
    }
    console.log(JSON.stringify({
      archive: archive.summary(Date.now()),
      failedInboundJobs: ledger.failedCount()
    }, null, 2));
  } finally {
    store.close();
  }
}

/**
 * #950: what an upgrade would change, reported on a copy of the data directory. The live
 * directory is only read; the copy is removed unless --keep is passed.
 */
/** #953: run the preflight, then the upgrade the app already does on open, and record it. */
export async function upgradeCommand(flags: string[]) {
  const { dataDir, invalid } = readDataDirFlag(flags);
  if (invalid) return;
  const outcome = await runUpgradeCommand({ dataDir });
  console.log(formatUpgradeOutcome(outcome));
  if (outcome.status !== 'upgraded') process.exitCode = 1;
}

/** #953: restore the snapshot the upgrade record names, refusing when writes happened since. */
export async function rollbackCommand(flags: string[]) {
  const { dataDir, invalid } = readDataDirFlag(flags);
  if (invalid) return;
  const outcome = await runRollbackCommand({ dataDir, force: flags.includes('--force') });
  console.log(formatRollbackOutcome(outcome));
  if (outcome.status !== 'rolled_back') process.exitCode = 1;
}

function readDataDirFlag(flags: string[]): { dataDir: string; invalid?: boolean } {
  const index = flags.indexOf('--data-dir');
  if (index >= 0 && !flags[index + 1]) {
    console.log('Usage: bun run cli <upgrade|rollback> [--data-dir PATH] [--force]');
    process.exitCode = 1;
    return { dataDir: '', invalid: true };
  }
  return { dataDir: index >= 0 ? flags[index + 1] ?? resolveDataDir() : resolveDataDir() };
}

export async function migrateCheckCommand(flags: string[]) {
  const dataDirFlag = flags.indexOf('--data-dir');
  const dataDir = dataDirFlag >= 0 ? flags[dataDirFlag + 1] : undefined;
  if (dataDirFlag >= 0 && !dataDir) {
    console.log('Usage: bun run cli migrate-check [--data-dir PATH] [--keep]');
    process.exitCode = 1;
    return;
  }
  const report = await runMigrateCheck({ dataDir: dataDir ?? resolveDataDir(), keep: flags.includes('--keep') });
  console.log(formatMigrateCheck(report));
  if (!report.ok) process.exitCode = 1;
}

/** #226: install, upgrade and rollback drills on throwaway directories; #202: the crash drill. */
export async function drillsCommand(flags: string[]) {
  const names: DrillName[] = ['clean-install', 'upgrade', 'rollback', 'crash', 'mode-rollback', 'second-owner'];
  const requested = flags.find((flag) => !flag.startsWith('--')) ?? 'all';
  const selected = requested === 'all' ? names : names.filter((name) => name === requested);
  if (selected.length === 0) {
    console.log('Usage: bun run cli drills [clean-install|upgrade|rollback|crash|mode-rollback|second-owner|all] [--keep]');
    process.exitCode = 1;
    return;
  }
  const keep = flags.includes('--keep');
  const runners = {
    'clean-install': runCleanInstallDrill,
    upgrade: runUpgradeDrill,
    rollback: runRollbackDrill,
    crash: runCrashDrill,
    'mode-rollback': runModeRollbackDrill,
    'second-owner': runSecondOwnerDrill,
  } as const;
  let failed = false;
  for (const name of selected) {
    const report = await runners[name]({ keep, appVersion: appVersion() });
    console.log(formatDrillReport(report));
    if (keep) console.log(`  work directory kept: ${report.workDir}`);
    if (!report.ok) failed = true;
  }
  if (failed) process.exitCode = 1;
}

export const MIGRATE_USAGE = 'Usage: bun run cli migrate-account <account id> --work <folder> [--apply]';

/**
 * #220: move this DATA_DIR into a registered account's folder. Without --apply it only prints the
 * plan and writes nothing; with --apply it runs the journaled phases, and rerunning with the same
 * --work folder resumes after an interruption.
 */
export function migrateAccountCommand(flags: string[]) {
  const accountId = flags.find((flag) => !flag.startsWith('--'));
  const workIndex = flags.indexOf('--work');
  const workDir = workIndex >= 0 ? flags[workIndex + 1] : undefined;
  const registryDir = process.env.WA_ACCOUNT_REGISTRY_DIR?.trim();
  if (!accountId || !workDir || workDir.startsWith('--')) {
    console.log(MIGRATE_USAGE);
    process.exitCode = 1;
    return;
  }
  if (!registryDir) {
    console.error('migrate-account needs WA_ACCOUNT_REGISTRY_DIR, the shared account registry');
    process.exitCode = 1;
    return;
  }
  const sourceDataDir = resolveDataDir();
  if (!flags.includes('--apply')) {
    // #866: the dry run reads the registry as it is and writes nothing, not even the registry folder.
    const plan = planAccountMigration({ registry: readAccountRegistry(registryDir), accountId, sourceDataDir });
    console.log(JSON.stringify(plan, null, 2));
    console.log(plan.blockers.length === 0 ? 'Dry run only; nothing was written. Stop the agent, then rerun with --apply.' : `Blocked: ${plan.blockers.join(', ')}`);
    if (plan.blockers.length > 0) process.exitCode = 1;
    return;
  }
  const registry = openAccountRegistry(registryDir);
  const outcome = runAccountMigration({
    registry, accountId, sourceDataDir, workDir: resolve(workDir), appVersion: appVersion(), supportedVersions: supportedSchemaVersions, now: () => Date.now(),
  });
  if (outcome.ok) {
    console.log(outcome.ranPhases.length === 0 ? 'This migration was already complete.' : `Ran: ${outcome.ranPhases.join(', ')}`);
    console.log(`Start the account process with DATA_DIR=${outcome.journal.targetDataDir} and WA_ACCOUNT_ID=${accountId}. The old folder is untouched for rollback.`);
    return;
  }
  console.error(outcome.reason === 'blocked' ? `Blocked: ${outcome.blockers.join(', ')}` : `${outcome.reason}: ${outcome.detail}`);
  process.exitCode = 1;
}

/**
 * #220: the pilot checklist gate. Runs every drill, a migration rehearsal and the pairing-approval
 * check on throwaway data, writes the evidence bundle, and records a sign-off only on all green.
 */
export async function pilotCheckCommand(flags: string[]) {
  const outIndex = flags.indexOf('--out');
  const signIndex = flags.indexOf('--signoff');
  const out = outIndex >= 0 ? flags[outIndex + 1] : undefined;
  const signoffBy = signIndex >= 0 ? flags[signIndex + 1] : undefined;
  if (!out || out.startsWith('--') || (signIndex >= 0 && (!signoffBy || signoffBy.startsWith('--')))) {
    console.log('Usage: bun run cli pilot-check --out <folder> [--signoff "<name>"]');
    process.exitCode = 1;
    return;
  }
  const evidence = await runPilotGate({
    appVersion: appVersion(),
    now: () => Date.now(),
    signoffBy,
    drills: {
      'clean-install': runCleanInstallDrill,
      upgrade: runUpgradeDrill,
      rollback: runRollbackDrill,
      crash: runCrashDrill,
      'mode-rollback': runModeRollbackDrill,
      'second-owner': runSecondOwnerDrill,
    },
  });
  const path = writePilotEvidence(resolve(out), evidence);
  console.log(formatPilotEvidence(evidence));
  console.log(`Evidence written to ${path}`);
  if (!evidence.passed) process.exitCode = 1;
}
