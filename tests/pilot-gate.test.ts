import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatPilotEvidence, runPilotGate, writePilotEvidence, type DrillRunner } from '../src/accounts/pilot-gate';
import type { DrillName } from '../src/persistence/install-drills';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'wa-pilot-test-'));
  roots.push(root);
  return root;
}

function fakeDrill(drill: DrillName, ok = true): DrillRunner {
  return async () => ({ drill, ok, steps: [{ name: `${drill} step`, ok }], digests: {}, canaryHits: [], workDir: '' });
}

function drills(failing?: DrillName): Record<DrillName, DrillRunner> {
  return {
    'clean-install': fakeDrill('clean-install', failing !== 'clean-install'),
    upgrade: fakeDrill('upgrade', failing !== 'upgrade'),
    rollback: fakeDrill('rollback', failing !== 'rollback'),
    crash: fakeDrill('crash', failing !== 'crash'),
    'mode-rollback': fakeDrill('mode-rollback', failing !== 'mode-rollback'),
    'second-owner': fakeDrill('second-owner', failing !== 'second-owner'),
  };
}

describe('pilot checklist gate (#220 AC-25)', () => {
  it('runs every drill, the migration rehearsal and the pairing check, and records a sign-off on all green', async () => {
    const evidence = await runPilotGate({ appVersion: 'test', now: () => 42, drills: drills(), signoffBy: 'Mamdouh' });
    expect(evidence.checks.map((check) => check.id)).toEqual([
      'drill-clean-install', 'drill-upgrade', 'drill-rollback', 'drill-crash', 'drill-mode-rollback', 'drill-second-owner', 'migration-rehearsal', 'pairing-approval',
    ]);
    const rehearsal = evidence.checks.find((check) => check.id === 'migration-rehearsal');
    expect(rehearsal?.steps.every((entry) => entry.ok)).toBe(true);
    expect(evidence.checks.find((check) => check.id === 'pairing-approval')?.ok).toBe(true);
    expect(evidence).toMatchObject({ passed: true, authorized: true, signoff: { by: 'Mamdouh', at: 42 } });
    expect(formatPilotEvidence(evidence)).toContain('Pilot authorized by Mamdouh.');
  });

  it('records no sign-off when a check fails, even when one is given', async () => {
    const evidence = await runPilotGate({ appVersion: 'test', now: () => 1, drills: drills('crash'), signoffBy: 'Mamdouh' });
    expect(evidence).toMatchObject({ passed: false, authorized: false, signoff: null });
    expect(formatPilotEvidence(evidence)).toContain('FAIL  A killed process recovers');
  });

  it('is not authorized without a named sign-off, and a drill that throws fails its check', async () => {
    const throwing = { ...drills(), upgrade: async () => { throw new Error('disk full'); } };
    const unsigned = await runPilotGate({ appVersion: 'test', now: () => 1, drills: drills() });
    expect(unsigned).toMatchObject({ passed: true, authorized: false, signoff: null });
    const failed = await runPilotGate({ appVersion: 'test', now: () => 1, drills: throwing });
    expect(failed.checks.find((check) => check.id === 'drill-upgrade')).toMatchObject({ ok: false, steps: [{ ok: false, detail: 'disk full' }] });
    let refused = '';
    try {
      await runPilotGate({ appVersion: 'test', now: () => 1, drills: drills(), signoffBy: '<script>' });
    } catch (error) {
      refused = error instanceof Error ? error.message : String(error);
    }
    expect(refused).toContain('sign-off name');
  });

  it('writes the bundle owner-only into a new folder and refuses a folder that is not empty', async () => {
    const evidence = await runPilotGate({ appVersion: 'test', now: () => 7, drills: drills() });
    const out = join(scratch(), 'evidence');
    const path = writePilotEvidence(out, evidence);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ format: 'fable-whatsapp-pilot-evidence', formatVersion: 1, createdAt: 7 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const busy = scratch();
    writeFileSync(join(busy, 'other.txt'), 'x');
    expect(() => writePilotEvidence(busy, evidence)).toThrow('not empty');
  });
});
