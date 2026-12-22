/**
 * #202 slice 3 (decision 4A): the runtime-mode rollback drill. A mode is a
 * flip of WA_RUNTIME_MODE and a restart, so rolling back is the same flip.
 * The drill proves that on a seeded data directory: it walks owner, legacy and
 * owner again, and at each stop checks that the mode resolves as named, the
 * standalone MCP runner gets the channel that mode allows, the doctor
 * preflight is green and names the mode, the store reopens, and the data is
 * byte-identical to where it started.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { resolveMcpChannel, resolveRuntimeMode, type RuntimeMode } from '../runtime-mode';
import { DATA_DIRECTORIES } from './sqlite/data-files';
import {
  cleanup, combinedDigest, dataDirDigest, defaultDoctorPreflight, DrillRun, plantCanaries, resolveOptions,
  type DrillOptions, type DrillReport,
} from './install-drills';

const EXPECTED_CHANNEL: Record<RuntimeMode, 'none' | 'managed'> = { owner: 'none', legacy: 'managed' };

function credentialsDigest(dataDir: string): string {
  const path = join(dataDir, DATA_DIRECTORIES.session.dir, 'creds.json');
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent';
}

export async function runModeRollbackDrill(options: DrillOptions = {}): Promise<DrillReport> {
  const resolved = resolveOptions(options);
  const run = new DrillRun('mode-rollback', resolved.workDir, resolved.canaries);
  const dir = join(resolved.workDir, 'data');
  try {
    mkdirSync(dir, { recursive: true });
    new MemoryStore({ dataDir: dir }).close();
    plantCanaries(dir, resolved.canaries);
    const startData = combinedDigest(dataDirDigest(dir));
    const startCreds = credentialsDigest(dir);
    run.digests.start = startData;

    for (const [index, mode] of (['owner', 'legacy', 'owner'] as const).entries()) {
      const env = { WA_RUNTIME_MODE: mode };
      const stop = `${index + 1}. ${mode}`;
      run.attempt(`${stop}: mode and MCP channel resolve`, () => {
        if (resolveRuntimeMode(env) !== mode) throw new Error(`WA_RUNTIME_MODE=${mode} did not resolve to ${mode}`);
        const { channel } = resolveMcpChannel(env);
        if (channel !== EXPECTED_CHANNEL[mode]) throw new Error(`standalone MCP channel is ${channel}, expected ${EXPECTED_CHANNEL[mode]}`);
        return `standalone MCP channel ${channel}`;
      });
      try {
        const doctor = await defaultDoctorPreflight(dir, env);
        run.surfaces[`doctor-${index}`] = doctor.text;
        const named = doctor.text.includes(`Runtime mode: ${mode}`);
        run.step(`${stop}: doctor preflight green and names the mode`, doctor.failures === 0 && named,
          `preflight failures ${doctor.failures}${named ? '' : ', mode not named'}`);
      } catch (error) {
        run.step(`${stop}: doctor preflight green and names the mode`, false, error instanceof Error ? error.message : String(error));
      }
      run.attempt(`${stop}: store reopens with the data unchanged`, () => {
        new MemoryStore({ dataDir: dir }).close();
        const now = combinedDigest(dataDirDigest(dir));
        if (now !== startData) throw new Error('schema or content digest changed across the mode flip');
        if (credentialsDigest(dir) !== startCreds) throw new Error('session credentials changed across the mode flip');
        return 'schema, content and session credentials match the starting digest';
      });
    }
    run.digests.end = combinedDigest(dataDirDigest(dir));
    return run.finish();
  } finally {
    cleanup(resolved);
  }
}
