import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dataDirDigest,
  formatDrillReport,
  makeDrillCanaries,
  runCleanInstallDrill,
  runRollbackDrill,
  runUpgradeDrill,
  scanForCanaries,
} from '../src/persistence/install-drills';
import { MemoryStore } from '../src/domain/memory-store';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('install drills (#226 decision-free slice)', () => {
  test('clean-install drill boots a fresh directory to a green preflight and reboots idempotently', async () => {
    const workDir = scratch('drill-clean-');
    const report = await runCleanInstallDrill({ workDir, keep: true });
    expect(report.steps.filter((step) => !step.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.canaryHits).toEqual([]);
    expect(report.steps.map((step) => step.name)).toContain('full runtime boot probe');
    expect(existsSync(join(workDir, 'data', 'fable_whatsapp.db'))).toBe(true);
  });

  test('clean-install drill refuses a directory that already holds data', async () => {
    const workDir = scratch('drill-occupied-');
    mkdirSync(join(workDir, 'data'), { recursive: true });
    writeFileSync(join(workDir, 'data', 'leftover.txt'), 'not a fresh install');
    const report = await runCleanInstallDrill({ workDir, keep: true });
    expect(report.ok).toBe(false);
    expect(report.steps[0]?.ok).toBe(false);
    expect(report.steps[0]?.detail).toMatch(/not empty|refus/i);
  });

  test('upgrade drill migrates the previous schema with rows and checksums intact', async () => {
    const workDir = scratch('drill-upgrade-');
    const report = await runUpgradeDrill({ workDir, keep: true });
    expect(report.steps.filter((step) => !step.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.canaryHits).toEqual([]);
    expect(report.digests?.afterUpgrade).toBeTruthy();
  });

  test('rollback drill survives a forced migration failure and restores byte-identically', async () => {
    const workDir = scratch('drill-rollback-');
    const report = await runRollbackDrill({ workDir, keep: true });
    expect(report.steps.filter((step) => !step.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.canaryHits).toEqual([]);
    expect(report.digests.restored).toBeTruthy();
    expect(report.digests.restored ?? '').toBe(report.digests.preUpgrade ?? '');
  });

  test('canary scan names the surface and index, never the secret value', () => {
    const canaries = makeDrillCanaries();
    expect(canaries.length).toBeGreaterThan(0);
    const hits = scanForCanaries({ clean: 'nothing to see', leaky: `oops ${canaries[0]}` }, canaries);
    expect(hits).toEqual([{ surface: 'leaky', canaryIndex: 0 }]);
    expect(JSON.stringify(hits)).not.toContain(canaries[0] ?? '');
    expect(scanForCanaries({ clean: 'nothing to see' }, canaries)).toEqual([]);
  });

  test('drill reports never carry a planted canary', async () => {
    const canaries = makeDrillCanaries();
    // Fast seams: this test proves output hygiene, not boot; the boot proofs above run the
    // real runtime probe. The doctor text still comes from the real doctor over the real store.
    const report = await runCleanInstallDrill({
      workDir: scratch('drill-canary-'),
      keep: true,
      canaries,
      runtimeBoot: () => {},
    });
    const text = formatDrillReport(report);
    for (const canary of canaries) expect(text).not.toContain(canary);
    expect(report.canaryHits).toEqual([]);
  });

  test('a canary that leaks through a failing step is detected and redacted from the report', async () => {
    const canaries = makeDrillCanaries();
    const leaked = canaries[0] ?? '';
    const report = await runCleanInstallDrill({
      workDir: scratch('drill-canary-leak-'),
      keep: true,
      canaries,
      runtimeBoot: () => {},
      doctorPreflight: async () => { throw new Error(`doctor exploded with ${leaked}`); },
    });
    expect(report.ok).toBe(false);
    expect(report.canaryHits.length).toBeGreaterThan(0);
    const text = formatDrillReport(report);
    expect(text).not.toContain(leaked);
    expect(text).toContain('[canary#0 redacted]');
  });

  test('a relative work directory boots the directory under test, not a nested copy', async () => {
    const parent = scratch('drill-relative-');
    const previous = process.cwd();
    process.chdir(parent);
    try {
      const report = await runCleanInstallDrill({ workDir: 'scratch', keep: true });
      expect(report.steps.filter((step) => !step.ok)).toEqual([]);
      expect(existsSync(join(parent, 'scratch', 'data', 'scratch'))).toBe(false);
    } finally {
      process.chdir(previous);
    }
  });

  test('data directory digest is deterministic and changes with the data', () => {
    const dataDir = scratch('drill-digest-');
    const store = new MemoryStore({ dataDir });
    store.addMessage({
      id: 'm1', chatId: '201000000001@s.whatsapp.net', sender: '201000000001@s.whatsapp.net',
      text: 'first', timestamp: 1_700_000_000_000, isFromMe: false, type: 'text',
    });
    store.close();
    const first = dataDirDigest(dataDir);
    expect(dataDirDigest(dataDir)).toEqual(first);
    const again = new MemoryStore({ dataDir });
    again.addMessage({
      id: 'm2', chatId: '201000000001@s.whatsapp.net', sender: '201000000001@s.whatsapp.net',
      text: 'second', timestamp: 1_700_000_000_001, isFromMe: false, type: 'text',
    });
    again.close();
    const changed = dataDirDigest(dataDir);
    expect(changed.schema).toBe(first.schema);
    expect(changed.content).not.toBe(first.content);
  });
});
