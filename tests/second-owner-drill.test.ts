import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSecondOwnerDrill } from '../src/persistence/second-owner-drill';
import { DATA_DIRECTORIES } from '../src/persistence/sqlite/data-files';
import { SessionOwnership } from '../src/transport/session-ownership';

// #226 (AC-31): a running install refuses a second owner and any restore under it.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drill-second-owner-'));
  dirs.push(dir);
  return dir;
}

describe('second-owner drill (#226)', () => {
  test('no second runtime owns the session, no restore runs under a live one, and one runtime takes over after a stop', async () => {
    const workDir = scratch();
    const report = await runSecondOwnerDrill({ workDir, keep: true });
    expect(report.steps.filter((step) => !step.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.canaryHits).toEqual([]);
    expect(report.steps.map((step) => step.name)).toEqual([
      'the first runtime owns the session and shares the data directory',
      'a second runtime on the same session is refused',
      'a second runtime reaching the session through a symlink is refused',
      'a second install folder whose session points at the owned one is refused',
      'a restore or erasure is refused while the runtime runs',
      'the first runtime stops cleanly on SIGTERM',
      'after the stop exactly one new runtime takes the session',
      'maintenance runs once no runtime shares the data directory',
      'canary-secret absence in drill outputs',
    ]);
    // Nothing is left holding the session once the drill ends.
    SessionOwnership.acquire(join(workDir, 'data', DATA_DIRECTORIES.session.dir)).release();
  }, 60_000);
});
