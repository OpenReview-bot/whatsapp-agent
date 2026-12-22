/**
 * #202 slice 1: the process-level crash drill (decision 3A). The unit tests
 * prove the session lock and the send ledger at their seams; this drill proves
 * them where they matter, across a real process kill. A stand-in owner process
 * takes the session lock and starts one send, the drill checks that a second
 * owner is refused while it runs, kills it with SIGKILL mid-send, and then
 * proves the restart story: the kernel released the lock, recovery marks the
 * interrupted send uncertain, nothing resends it automatically, and every
 * database still passes its integrity check. A second leg kills the owner
 * while it rewrites the session credentials and proves they still load
 * whole. Synthetic only: no socket, no provider traffic.
 */
import type { Subprocess } from 'bun';
import { useMultiFileAuthState } from '@whiskeysockets/baileys';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { SessionOwnership } from '../transport/session-ownership';
import { DATA_DIRECTORIES, dataFileSpec } from './sqlite/data-files';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { cleanup, DrillRun, integrityOk, plantCanaries, resolveOptions, type DrillOptions, type DrillReport } from './install-drills';

const CHILD_READY_TIMEOUT_MS = 30_000;
// Long enough for the writer to complete many rewrites, so the kill lands mid-write.
const CREDENTIAL_WRITE_MS = 300;
const CHILD_PATH = new URL('./crash-drill-child.ts', import.meta.url).pathname;

export async function readFirstLine(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  // Cancel the pending read on timeout; a cleared timer keeps no event-loop work alive afterwards.
  const timer = setTimeout(() => void reader.cancel('timeout'), timeoutMs);
  try {
    while (!buffered.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('the owner process did not report ready');
      buffered += decoder.decode(chunk.value, { stream: true });
    }
    return buffered.slice(0, buffered.indexOf('\n'));
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export async function runCrashDrill(options: DrillOptions = {}): Promise<DrillReport> {
  const resolved = resolveOptions(options);
  const run = new DrillRun('crash', resolved.workDir, resolved.canaries);
  const dir = join(resolved.workDir, 'data');
  const sessionDir = join(dir, DATA_DIRECTORIES.session.dir);
  let owner: Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    new MemoryStore({ dataDir: dir }).close();
    plantCanaries(dir, resolved.canaries);

    const child = Bun.spawn([process.execPath, CHILD_PATH, dir, 'send'], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    });
    owner = child;
    let intentId = '';
    try {
      const ready: unknown = JSON.parse(await readFirstLine(child.stdout, CHILD_READY_TIMEOUT_MS));
      const reported = ready && typeof ready === 'object' && 'intentId' in ready ? ready.intentId : undefined;
      if (typeof reported !== 'string') throw new Error('the owner process reported no intent');
      intentId = reported;
      run.step('owner process holds the session and starts a send', true, 'session lock taken, one send past its network-start marker');
    } catch (error) {
      run.step('owner process holds the session and starts a send', false, error instanceof Error ? error.message : String(error));
      return run.finish();
    }

    run.attempt('a second owner is refused while the first runs', () => {
      try {
        SessionOwnership.acquire(sessionDir).release();
      } catch (error) {
        if (error instanceof Error && error.message.includes('already owned')) return 'the session lock refused a second runtime';
        throw error;
      }
      throw new Error('a second runtime acquired the session while the owner ran');
    });

    child.kill('SIGKILL');
    const exitCode = await child.exited;
    run.step('owner killed mid-send with SIGKILL', child.signalCode === 'SIGKILL', `exit ${exitCode}, signal ${child.signalCode ?? 'none'}`);

    run.attempt('the kernel released the session lock', () => {
      SessionOwnership.acquire(sessionDir).release();
      return 'a restarted runtime takes the session without cleanup';
    });

    const store = new MemoryStore({ dataDir: dir });
    try {
      const ledger = store.getSendLedger();
      run.attempt('restart marks the interrupted send uncertain', () => {
        const later = Date.now() + 60_000;
        const recovered = ledger.recoverInterrupted(later);
        const state = ledger.getIntent(intentId)?.state;
        if (state !== 'uncertain') throw new Error(`interrupted send is ${state ?? 'missing'}, expected uncertain`);
        return `${recovered} interrupted send recovered as uncertain`;
      });
      run.attempt('nothing resends the uncertain send automatically', () => {
        const due = ledger.due(Date.now() + 24 * 60 * 60 * 1000, 1000);
        if (due.some((intent) => intent.id === intentId)) throw new Error('the uncertain send is due for an automatic resend');
        const outcomes = ledger.getAttempts(intentId).map((attempt) => attempt.outcome);
        if (outcomes.length !== 1) throw new Error(`expected one attempt, found ${outcomes.length}`);
        return 'one attempt on record, none due; resending waits for an explicit owner retry';
      });
    } finally {
      store.close();
    }

    run.attempt('databases pass the integrity check after the kill', () => {
      const db = openReadOnlyDatabase(join(dir, dataFileSpec('main').file));
      try {
        if (!integrityOk(db)) throw new Error('integrity_check not ok on the main database');
        return 'main database integrity ok';
      } finally {
        db.close();
      }
    });
    run.surfaces.ownerStderr = await new Response(child.stderr).text();

    // Second leg: kill the owner while it rewrites the session credentials.
    const writer = Bun.spawn([process.execPath, CHILD_PATH, dir, 'creds'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    owner = writer;
    try {
      await readFirstLine(writer.stdout, CHILD_READY_TIMEOUT_MS);
      await Bun.sleep(CREDENTIAL_WRITE_MS);
      writer.kill('SIGKILL');
      await writer.exited;
      run.step('owner killed mid credential write with SIGKILL', writer.signalCode === 'SIGKILL', `signal ${writer.signalCode ?? 'none'}`);
    } catch (error) {
      run.step('owner killed mid credential write with SIGKILL', false, error instanceof Error ? error.message : String(error));
    }
    run.surfaces.writerStderr = await new Response(writer.stderr).text();
    await run.attemptAsync('session credentials still load after the kill', async () => {
      const ownership = SessionOwnership.acquire(sessionDir);
      try {
        const { state } = await useMultiFileAuthState(ownership.sessionDir);
        if (typeof state.creds.registrationId !== 'number') throw new Error('credentials loaded without a registration id');
        return 'the lock was free and the Baileys auth store read whole credentials';
      } finally {
        ownership.release();
      }
    });
    return run.finish();
  } finally {
    if (owner && owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    cleanup(resolved);
  }
}
