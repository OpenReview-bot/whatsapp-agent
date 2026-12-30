import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * #1054 Part 1: pure safety guards for demo mode. Demo is loopback-only,
 * credential-free, and physically unable to touch the production data dir.
 * Refusals name the offending variable, never its value.
 */

export class DemoRefusalError extends Error {
  readonly variable: string;
  constructor(variable: string, reason: string) {
    super(`Demo mode refused: ${variable} ${reason}. Unset it and retry; demo never uses real credentials or transports.`);
    this.name = 'DemoRefusalError';
    this.variable = variable;
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Env vars whose mere presence means a real deployment is configured. */
export const DEMO_FORBIDDEN_VARS = [
  'AGENT_DASHBOARD_TOKEN',
  'WHATSAPP_TRANSPORT',
  'GEMINI_API_KEY',
  'DATABASE_URL',
  'REDIS_URL',
] as const;

const CREDENTIAL_NAME = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PRIVATE_KEY)$/;

export type DemoEnv = Readonly<Record<string, string | undefined>>;

function present(env: DemoEnv, name: string): boolean {
  const value = env[name];
  return value !== undefined && value.trim() !== '';
}

/**
 * Fail closed: non-loopback HOST, any named real-deployment variable, or any
 * credential-shaped variable name refuses startup. Clean or loopback-only
 * environments pass. Values are never read into messages or logs.
 */
export function assertDemoEnvironment(env: DemoEnv): void {
  if (present(env, 'HOST') && !isLoopbackHost(env.HOST ?? '')) {
    throw new DemoRefusalError('HOST', 'is set to a non-loopback address; demo binds 127.0.0.1 only');
  }
  for (const name of DEMO_FORBIDDEN_VARS) {
    if (present(env, name)) {
      throw new DemoRefusalError(name, 'is set; demo runs with a simulator transport and stub provider only');
    }
  }
  for (const name of Object.keys(env).toSorted()) {
    if (CREDENTIAL_NAME.test(name) && present(env, name)) {
      throw new DemoRefusalError(name, 'looks like a real credential; demo must start credential-free');
    }
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export interface DemoDataDirOptions {
  env: DemoEnv;
  pid: number;
  /** Injectable for tests; defaults to the OS temp dir. */
  tmpRoot?: string;
  /** Injectable for tests; defaults to process.cwd(). */
  cwd?: string;
}

/**
 * Fresh per-process demo data dir under the temp root. Refuses if the result
 * would equal or sit inside the production DATA_DIR or ./data, so a demo run
 * can never read or write real sessions. `--keep` (Part 3) only skips
 * deletion; it never changes this location.
 */
export function resolveDemoDataDir(options: DemoDataDirOptions): string {
  const tmpRoot = resolve(options.tmpRoot ?? tmpdir());
  const cwd = resolve(options.cwd ?? process.cwd());
  const dir = join(tmpRoot, `whatsapp-agent-demo-${options.pid}`);
  const productionDirs = [join(cwd, 'data')];
  if (present(options.env, 'DATA_DIR')) {
    const configured = options.env.DATA_DIR ?? '';
    productionDirs.push(isAbsolute(configured) ? resolve(configured) : resolve(cwd, configured));
  }
  for (const production of productionDirs) {
    if (isInside(dir, production) || isInside(production, dir)) {
      throw new DemoRefusalError('DATA_DIR', 'overlaps the demo data directory; refusing to risk real sessions');
    }
  }
  return dir;
}
