import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCrashDrill } from '../src/persistence/crash-drill';
import { runModeRollbackDrill } from '../src/persistence/mode-drill';
import { formatDrillReport } from '../src/persistence/install-drills';
import { DATA_DIRECTORIES } from '../src/persistence/sqlite/data-files';
import { SessionOwnership } from '../src/transport/session-ownership';

// #202 slice 1: kill a real owner process mid-send and prove the restart story.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drill-crash-'));
  dirs.push(dir);
  return dir;
}

describe('crash drill (#202)', () => {
  test('a killed owner releases the session and its in-flight send is never resent', async () => {
    const report = await runCrashDrill({ workDir: scratch(), keep: true });
    expect(report.steps.filter((step) => !step.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.canaryHits).toEqual([]);
    expect(report.steps.map((step) => step.name)).toEqual([
      'owner process holds the session and starts a send',
      'a second owner is refused while the first runs',
      'owner killed mid-send with SIGKILL',
      'the kernel released the session lock',
      'restart marks the interrupted send uncertain',
      'nothing resends the uncertain send automatically',
      'databases pass the integrity check after the kill',
      'owner killed mid credential write with SIGKILL',
      'session credentials still load after the kill',
      'canary-secret absence in drill outputs',
    ]);
    expect(formatDrillReport(report)).toStartWith('Drill crash: PASS');
  });

  test('fails honestly when another runtime already owns the session', async () => {
    const workDir = scratch();
    const held = SessionOwnership.acquire(join(workDir, 'data', DATA_DIRECTORIES.session.dir));
    try {
      const report = await runCrashDrill({ workDir, keep: true });
      expect(report.ok).toBe(false);
      expect(report.steps[0]).toMatchObject({ name: 'owner process holds the session and starts a send', ok: false });
    } finally {
      held.release();
    }
  });
});

describe('mode rollback drill (#202)', () => {
  test('owner, legacy and owner again leave the data byte-identical', async () => {
    const report = await runModeRollbackDrill({ workDir: scratch(), keep: true });
    expect(report.steps.filter((step) => !step.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.canaryHits).toEqual([]);
    expect(report.digests.start).toBeTruthy();
    expect(report.digests.end === report.digests.start).toBe(true);
    expect(report.steps.filter((step) => step.name.endsWith('store reopens with the data unchanged'))).toHaveLength(3);
    expect(formatDrillReport(report)).toStartWith('Drill mode-rollback: PASS');
  });
});
