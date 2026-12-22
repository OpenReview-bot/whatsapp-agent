/**
 * #226 (AC-31): the install-level second-owner drill. A stand-in runtime process takes the session
 * lock and shares the data directory the way a real runtime does. While it runs, the drill proves
 * that no second runtime can own the same session (directly, through a symlink, or from another
 * install folder whose session points at it) and that maintenance which rewrites the stores (a
 * restore, an erasure) is refused. After a clean stop, exactly one new runtime takes over.
 * Synthetic only: no socket, no provider traffic.
 */
import type { Subprocess } from 'bun';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { SessionOwnership } from '../transport/session-ownership';
import { readFirstLine } from './crash-drill';
import { DataDirectoryUse } from './data-directory-use';
import { cleanup, DrillRun, plantCanaries, resolveOptions, type DrillOptions, type DrillReport } from './install-drills';
import { DATA_DIRECTORIES } from './sqlite/data-files';

const CHILD_READY_TIMEOUT_MS = 30_000;
const CHILD_PATH = new URL('./crash-drill-child.ts', import.meta.url).pathname;

function refusedAsOwned(sessionDir: string): string {
  try {
    SessionOwnership.acquire(sessionDir).release();
  } catch (error) {
    if (error instanceof Error && error.message.includes('already owned')) return 'refused: the session is already owned';
    throw error;
  }
  throw new Error('a second runtime took the session while the first ran');
}

export async function runSecondOwnerDrill(options: DrillOptions = {}): Promise<DrillReport> {
  const resolved = resolveOptions(options);
  const run = new DrillRun('second-owner', resolved.workDir, resolved.canaries);
  const dir = join(resolved.workDir, 'data');
  const sessionDir = join(dir, DATA_DIRECTORIES.session.dir);
  let owner: Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    new MemoryStore({ dataDir: dir }).close();
    plantCanaries(dir, resolved.canaries);

    const child = Bun.spawn([process.execPath, CHILD_PATH, dir, 'hold'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    owner = child;
    try {
      await readFirstLine(child.stdout, CHILD_READY_TIMEOUT_MS);
      run.step('the first runtime owns the session and shares the data directory', true, 'session lock taken, data directory shared');
    } catch (error) {
      run.step('the first runtime owns the session and shares the data directory', false, error instanceof Error ? error.message : String(error));
      return run.finish();
    }

    run.attempt('a second runtime on the same session is refused', () => refusedAsOwned(sessionDir));
    run.attempt('a second runtime reaching the session through a symlink is refused', () => {
      const link = join(resolved.workDir, 'session-link');
      symlinkSync(sessionDir, link);
      return refusedAsOwned(link);
    });
    run.attempt('a second install folder whose session points at the owned one is refused', () => {
      const otherInstall = join(resolved.workDir, 'other-install');
      mkdirSync(otherInstall, { recursive: true });
      symlinkSync(sessionDir, join(otherInstall, DATA_DIRECTORIES.session.dir));
      return refusedAsOwned(join(otherInstall, DATA_DIRECTORIES.session.dir));
    });
    run.attempt('a restore or erasure is refused while the runtime runs', () => {
      try {
        DataDirectoryUse.takeOver(dir).release();
      } catch (error) {
        if (error instanceof Error && error.message.includes('in use by a running agent')) return 'refused: the data directory is in use';
        throw error;
      }
      throw new Error('maintenance took over a data directory a runtime was using');
    });

    child.kill('SIGTERM');
    await child.exited;
    run.step('the first runtime stops cleanly on SIGTERM', child.exitCode === 0, `exit ${child.exitCode ?? 'none'}, signal ${child.signalCode ?? 'none'}`);
    run.surfaces.ownerStderr = await new Response(child.stderr).text();

    run.attempt('after the stop exactly one new runtime takes the session', () => {
      const next = SessionOwnership.acquire(sessionDir);
      try {
        refusedAsOwned(sessionDir);
        return 'the new runtime owns the session and a third is refused';
      } finally {
        next.release();
      }
    });
    run.attempt('maintenance runs once no runtime shares the data directory', () => {
      DataDirectoryUse.takeOver(dir).release();
      return 'the data directory is free for a restore';
    });
    return run.finish();
  } finally {
    if (owner && owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    cleanup(resolved);
  }
}
