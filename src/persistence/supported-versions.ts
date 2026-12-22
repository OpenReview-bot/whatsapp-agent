import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectSchemaStatus } from './sqlite/db-status';
import type { SchemaVersion } from './sqlite/migrations';

/** The only settings the probe runtime sees: enough to run Bun, nothing that reaches a database, an MCP server or WhatsApp. */
const PROBE_SETTINGS = ['PATH', 'HOME', 'TMPDIR'] as const;

/** A fresh runtime starts and stops in well under a second; past this the probe is stuck. */
const PROBE_TIMEOUT_MS = 60_000;

/** #249: the environment for the schema probe, built from an allowlist so live settings never reach it. */
export function probeEnvironment(dataDir: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const probe: Record<string, string> = {};
  for (const name of PROBE_SETTINGS) {
    const value = env[name];
    if (value !== undefined) probe[name] = value;
  }
  probe.DATA_DIR = dataDir;
  return probe;
}

/** Runs in the child process: starts a runtime with no WhatsApp connection, then stops it. */
async function startAndStopRuntime(dataDir: string): Promise<void> {
  const { createFableWhatsAppAgent } = await import('../index');
  const agent = await createFableWhatsAppAgent({ dataDir, autoConnect: false });
  try {
    agent.burstAccumulator.destroy();
    await agent.shutdown();
  } finally {
    agent.unregisterLifecycle();
  }
}

/**
 * #249: the schema version of every store this build writes, read from a fresh runtime started in
 * a throwaway data directory. The runtime runs in a child process with a stripped environment, so
 * the operator's database, MCP servers and transport settings are never started. A store opened
 * only on first use is not listed; its own migrations still refuse newer data when it opens.
 */
/**
 * #226: boots a fresh runtime on `dataDir` in a child process with a stripped environment, then
 * stops it. Throws with the child's stderr when the runtime cannot start on that directory, so a
 * drill can prove a directory is servable, not only openable store by store.
 */
export function bootRuntimeProbe(dataDir: string): void {
  // Resolve once: the child changes into this directory, so a relative DATA_DIR would otherwise
  // be re-resolved from inside it and boot a nested directory instead of the one under test.
  const absoluteDataDir = resolve(dataDir);
  const probe = Bun.spawnSync([process.execPath, import.meta.path], {
    env: probeEnvironment(absoluteDataDir),
    // Away from the operator's checkout, so Bun loads no .env and the MCP manager finds no config.
    cwd: absoluteDataDir,
    timeout: PROBE_TIMEOUT_MS,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if (probe.exitCode === null) {
    throw new Error(
      `The probe runtime was stopped (${String(probe.signalCode)}), usually after ${PROBE_TIMEOUT_MS / 1000}s`
    );
  }
  if (probe.exitCode !== 0) {
    throw new Error(`The probe runtime could not start: ${probe.stderr.toString().trim()}`);
  }
}

export function supportedSchemaVersions(): SchemaVersion[] {
  const dataDir = mkdtempSync(join(tmpdir(), 'wa-schema-'));
  try {
    try {
      bootRuntimeProbe(dataDir);
    } catch (error) {
      throw new Error(
        `Could not read the schema versions this app supports: ${error instanceof Error ? error.message.replace(/^The probe runtime could not start: /, '') : String(error)}`,
        { cause: error },
      );
    }
    const versions = collectSchemaStatus(dataDir).flatMap((status) => status.stores);
    if (versions.length === 0) {
      throw new Error('Could not read the schema versions this app supports: the probe wrote no stores');
    }
    return versions;
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const dataDir = process.env.DATA_DIR;
  if (!dataDir) throw new Error('DATA_DIR is required');
  await startAndStopRuntime(dataDir);
  // The stores are closed; leftover timers from optional services must not keep the probe alive.
  process.exit(0);
}
