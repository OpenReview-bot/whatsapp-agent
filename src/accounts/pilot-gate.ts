import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import type { DrillName, DrillReport, DrillStep } from '../persistence/install-drills';
import { combinedDigest, dataDirDigest } from '../persistence/install-drills';
import { collectSchemaStatus } from '../persistence/sqlite/db-status';
import { openDatabase } from '../persistence/sqlite/datastore';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';
import { AccountRegistry } from './account-registry';
import { planAccountMigration, runAccountMigration } from './account-migration';

/**
 * #220 (AC-25): the authorized pilot checklist as a gate that runs. It runs the install, upgrade,
 * rollback, crash, mode and second-owner drills, a migration rehearsal with an interruption, and a pairing-approval
 * check, all on throwaway directories. The result is an evidence bundle. A sign-off is recorded only
 * when every check passes, so a pilot is authorized only by a named person on green evidence.
 */

export const PILOT_EVIDENCE_FORMAT = 'fable-whatsapp-pilot-evidence';
export const PILOT_EVIDENCE_VERSION = 1;
const SIGNER = /^[\p{L}\p{N} .'@-]{2,80}$/u;

export interface PilotCheck {
  id: string;
  title: string;
  ok: boolean;
  steps: DrillStep[];
}

export interface PilotEvidence {
  format: typeof PILOT_EVIDENCE_FORMAT;
  formatVersion: number;
  appVersion: string;
  createdAt: number;
  checks: PilotCheck[];
  passed: boolean;
  signoff: { by: string; at: number } | null;
  /** True only when every check passed and a person signed off. */
  authorized: boolean;
}

export type DrillRunner = (options: { appVersion: string }) => Promise<DrillReport>;

const DRILL_TITLES: Record<DrillName, string> = {
  'clean-install': 'A fresh install boots and records every store version',
  upgrade: 'An older schema upgrades without losing rows',
  rollback: 'A failed upgrade restores the pre-upgrade backup exactly',
  crash: 'A killed process recovers and never resends an in-flight message',
  'mode-rollback': 'A transport mode change rolls back cleanly',
  'second-owner': 'No second runtime can own the session, and no restore runs under a live one',
};

const DRILL_ORDER: readonly DrillName[] = ['clean-install', 'upgrade', 'rollback', 'crash', 'mode-rollback', 'second-owner'];

function step(name: string, run: () => string): DrillStep {
  try {
    return { name, ok: true, detail: run() };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function seedSource(dataDir: string): void {
  const memory = new MemoryStore({ dataDir });
  const chat = '201000000001@s.whatsapp.net';
  for (let index = 0; index < 3; index += 1) {
    memory.addMessage({ id: `pilot-${index}`, chatId: chat, sender: chat, text: `pilot ${index}`, timestamp: 1_700_000_000_000 + index, isFromMe: false, type: 'text' });
  }
  memory.close();
  const session = join(dataDir, DATA_DIRECTORIES.session.dir);
  mkdirSync(session, { recursive: true, mode: 0o700 });
  writeFileSync(join(session, 'creds.json'), JSON.stringify({ me: { id: '201000000002@s.whatsapp.net' } }));
}

function throwawayAccount(root: string): { registry: AccountRegistry; accountId: string; source: string } {
  const source = join(root, 'single');
  seedSource(source);
  const registry = new AccountRegistry(openDatabase(':memory:'));
  const created = registry.create({
    label: 'Pilot', transport: 'baileys', brandId: 'default', dataDir: join(root, 'account'), sessionDir: join(root, 'account', DATA_DIRECTORIES.session.dir),
  }, 'pilot-gate', 1_000);
  if (!created.ok) throw new Error(`could not register the throwaway account: ${created.refusal}`);
  return { registry, accountId: created.value.id, source };
}

/** Dry run writes nothing, an interrupted run resumes, the copy matches and the source stays as it was. */
export function migrationRehearsal(root: string, appVersion: string): PilotCheck {
  const steps: DrillStep[] = [];
  const { registry, accountId, source } = throwawayAccount(root);
  const before = combinedDigest(dataDirDigest(source));
  const supported = () => collectSchemaStatus(source).flatMap((status) => status.stores);
  let clock = 0;
  const base = { registry, accountId, sourceDataDir: source, workDir: join(root, 'work'), appVersion, supportedVersions: supported, now: () => (clock += 1) };

  steps.push(step('dry run reports no blockers and writes nothing', () => {
    const plan = planAccountMigration({ registry, accountId, sourceDataDir: source });
    if (plan.blockers.length > 0) throw new Error(`blocked: ${plan.blockers.join(', ')}`);
    if (existsSync(join(root, 'account'))) throw new Error('the dry run created the account folder');
    return `${plan.stores.length} stores planned`;
  }));
  steps.push(step('a run cut short during the copy stops there', () => {
    try {
      runAccountMigration({ ...base, beforePhase: (phase) => { if (phase === 'copy') throw new Error('simulated interruption'); } });
    } catch {
      return 'interrupted before the copy';
    }
    throw new Error('the interruption did not stop the run');
  }));
  steps.push(step('the rerun resumes at the copy and verifies the fingerprint', () => {
    const outcome = runAccountMigration(base);
    if (!outcome.ok) throw new Error(outcome.reason === 'blocked' ? outcome.blockers.join(', ') : outcome.detail);
    if (outcome.ranPhases[0] !== 'copy') throw new Error(`resumed at ${outcome.ranPhases[0] ?? 'nothing'}`);
    return outcome.ranPhases.join(', ');
  }));
  steps.push(step('the source is unchanged, so rollback is starting the old process', () => {
    if (combinedDigest(dataDirDigest(source)) !== before) throw new Error('the source changed');
    return 'source fingerprint unchanged';
  }));
  return { id: 'migration-rehearsal', title: 'An interrupted account migration recovers without touching the source', ok: steps.every((entry) => entry.ok), steps };
}

/** No live pairing without the owner's grant; one grant starts one pairing. */
export function pairingApprovalCheck(root: string): PilotCheck {
  const { registry, accountId } = throwawayAccount(root);
  const steps: DrillStep[] = [
    step('pairing without a grant is refused', () => {
      const result = registry.beginPairing(accountId, 'pilot-a', 10_000, 60_000);
      if (result.ok || result.refusal !== 'pairing_not_approved') throw new Error('pairing started without approval');
      return 'refused: pairing_not_approved';
    }),
    step('an approved pairing starts once', () => {
      registry.grantPairing(accountId, 'owner', 10_000, 60_000);
      if (!registry.beginPairing(accountId, 'pilot-a', 11_000, 60_000).ok) throw new Error('the approved pairing was refused');
      registry.endPairing(accountId, 'pilot-a');
      if (registry.beginPairing(accountId, 'pilot-a', 12_000, 60_000).ok) throw new Error('one grant started two pairings');
      return 'one grant, one pairing';
    }),
    step('an expired grant is refused and every approval is audited', () => {
      registry.grantPairing(accountId, 'owner', 20_000, 60_000);
      if (registry.beginPairing(accountId, 'pilot-a', 90_000, 60_000).ok) throw new Error('an expired grant started a pairing');
      const approvals = registry.auditTrail(accountId).filter((entry) => entry.action === 'pairing_approved').length;
      if (approvals !== 2) throw new Error(`${approvals} approvals audited, expected 2`);
      return '2 approvals audited';
    }),
  ];
  return { id: 'pairing-approval', title: 'No live pairing without the owner\'s expiring, audited approval', ok: steps.every((entry) => entry.ok), steps };
}

async function drillCheck(name: DrillName, runner: DrillRunner, appVersion: string): Promise<PilotCheck> {
  try {
    const report = await runner({ appVersion });
    return { id: `drill-${name}`, title: DRILL_TITLES[name], ok: report.ok && report.canaryHits.length === 0, steps: report.steps };
  } catch (error) {
    return { id: `drill-${name}`, title: DRILL_TITLES[name], ok: false, steps: [{ name: 'drill ran', ok: false, detail: error instanceof Error ? error.message : String(error) }] };
  }
}

export async function runPilotGate(options: {
  appVersion: string;
  now: () => number;
  drills: Record<DrillName, DrillRunner>;
  signoffBy?: string;
}): Promise<PilotEvidence> {
  const signer = options.signoffBy?.trim();
  if (signer !== undefined && !SIGNER.test(signer)) throw new Error('The sign-off name must be 2 to 80 letters, digits, spaces or . \' @ -');
  const checks: PilotCheck[] = [];
  for (const name of DRILL_ORDER) {
    checks.push(await drillCheck(name, options.drills[name], options.appVersion));
  }
  const root = mkdtempSync(join(tmpdir(), 'wa-pilot-gate-'));
  try {
    mkdirSync(join(root, 'migration'));
    mkdirSync(join(root, 'pairing'));
    checks.push(migrationRehearsal(join(root, 'migration'), options.appVersion));
    checks.push(pairingApprovalCheck(join(root, 'pairing')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const passed = checks.every((check) => check.ok);
  const signoff = passed && signer ? { by: signer, at: options.now() } : null;
  return {
    format: PILOT_EVIDENCE_FORMAT,
    formatVersion: PILOT_EVIDENCE_VERSION,
    appVersion: options.appVersion,
    createdAt: options.now(),
    checks,
    passed,
    signoff,
    authorized: signoff !== null,
  };
}

/** Writes the bundle into a new or empty folder, readable by this user only. */
export function writePilotEvidence(outDir: string, evidence: PilotEvidence): string {
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error(`The evidence folder ${outDir} is not empty`);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const path = join(outDir, 'pilot-evidence.json');
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  return path;
}

export function formatPilotEvidence(evidence: PilotEvidence): string {
  const lines = evidence.checks.map((check) => `${check.ok ? 'PASS' : 'FAIL'}  ${check.title}`);
  let verdict = 'Not authorized: at least one check failed.';
  if (evidence.authorized && evidence.signoff) verdict = `Pilot authorized by ${evidence.signoff.by}.`;
  else if (evidence.passed) verdict = 'All checks passed. Not authorized until someone signs off with --signoff "<name>".';
  return [...lines, verdict].join('\n');
}
