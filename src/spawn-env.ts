/**
 * Environment allowlist for child processes (#441).
 *
 * A spawned child — above all a config-driven MCP stdio server, which is
 * third-party code the operator merely pointed at — must never inherit the
 * agent's full process environment: it holds every API key and token the
 * agent runs with. Children get a minimal safe baseline (enough for a
 * process to start and find its tools), plus only what the caller
 * explicitly passes for that child. Secret-named variables never ride the
 * baseline; they pass only when explicitly inherited or set by name.
 */

/** Variables a child may inherit without naming them: process basics, no secrets, no code-loading hooks (NODE_OPTIONS/NODE_PATH stay out). */
export const SPAWN_ENV_BASELINE = [
  'PATH',
  'HOME',
  'LOGNAME',
  'USER',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'NODE_ENV',
  // Windows process basics, mirroring the MCP SDK's inherited set.
  'APPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'PROCESSOR_ARCHITECTURE',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'USERNAME',
  'USERPROFILE',
  'PROGRAMFILES',
  'PATHEXT',
  'ComSpec'
] as const;

/** Names that mark a variable as secret-bearing; such vars never pass on the baseline. */
const SECRET_NAME_RE = /(token|secret|key|auth|password|passwd|bearer|cookie|credential|private|session|dsn|url)/i;

export function isSecretNamedEnvVar(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

export interface SpawnEnvOptions {
  /** Extra names to copy from the source env. Explicitly named, so secret-named vars named here pass (e.g. GOOGLE_APPLICATION_CREDENTIALS for gcloud). */
  inherit?: readonly string[];
  /** Explicit values for this child (e.g. an MCP server's configured env). Overrides inherited values. */
  set?: Readonly<Record<string, string>>;
}

/**
 * Builds a child-process environment from an allowlist: safe baseline from
 * `source`, plus the caller's explicit `inherit` names and `set` values.
 * Undefined values and exported shell functions (`() { ... }`, a known
 * injection vector) never pass.
 */
export function buildSpawnEnv(
  source: Readonly<Record<string, string | undefined>>,
  options: SpawnEnvOptions = {}
): Record<string, string> {
  const env: Record<string, string> = {};
  const copy = (name: string, allowSecretNamed: boolean) => {
    const value = source[name];
    if (value === undefined || value.startsWith('()')) return;
    if (!allowSecretNamed && isSecretNamedEnvVar(name)) return;
    env[name] = value;
  };
  for (const name of SPAWN_ENV_BASELINE) copy(name, false);
  for (const name of options.inherit ?? []) copy(name, true);
  for (const [name, value] of Object.entries(options.set ?? {})) env[name] = value;
  return env;
}

/** Extra names the gcloud CLI legitimately reads: its config pointers, credential file path, and proxy/CA settings. */
const GCLOUD_ENV_NAMES = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_CONFIG',
  'CLOUDSDK_CORE_PROJECT',
  'CLOUDSDK_CORE_ACCOUNT',
  'CLOUDSDK_CORE_DISABLE_PROMPTS',
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'no_proxy',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR'
] as const;

/** Environment for `gcloud` invocations: baseline plus gcloud's own config surface, never the agent's secrets. */
export function buildGcloudEnv(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  return buildSpawnEnv(source, { inherit: GCLOUD_ENV_NAMES });
}
