import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpClientManager } from '../src/mcp/client-manager';
import { isStringRecord } from '../src/mcp/records';
import { buildGcloudEnv, buildSpawnEnv, isSecretNamedEnvVar } from '../src/spawn-env';

// Dummy secret values are constructed dynamically (BK-AI-SEC-001 / FL-015).
const dummySecret = (...parts: string[]) => parts.join('-');
const SECRET_NAMES = ['GEMINI_API_KEY', 'META_CLOUD_ACCESS_TOKEN', 'META_CLOUD_APP_SECRET', 'AGENT_DASHBOARD_TOKEN', 'SUPABASE_SECRET_KEY', 'DATABASE_URL'];

describe('spawn env allowlist (#441)', () => {
  test('buildSpawnEnv passes only the safe baseline and drops secret-named vars', () => {
    const source: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/tester',
      LANG: 'en_US.UTF-8',
      NODE_ENV: 'production',
      TZ: 'Africa/Cairo',
      GEMINI_API_KEY: dummySecret('sk', 'live', '441'),
      META_CLOUD_ACCESS_TOKEN: dummySecret('meta', 'token', '441'),
      DATABASE_URL: dummySecret('postgres', 'db', '441'),
      SOME_RANDOM_SETTING: 'not-in-baseline',
      UNDEFINED_VAR: undefined,
      SHELL_FN: '() { echo pwned; }'
    };
    const env = buildSpawnEnv(source);
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.HOME).toBe('/home/tester');
    expect(env.LANG).toBe('en_US.UTF-8');
    expect(env.NODE_ENV).toBe('production');
    expect(env.TZ).toBe('Africa/Cairo');
    for (const name of SECRET_NAMES) expect(env[name]).toBeUndefined();
    expect(env.SOME_RANDOM_SETTING).toBeUndefined();
    expect(env.UNDEFINED_VAR).toBeUndefined();
    expect(env.SHELL_FN).toBeUndefined();
  });

  test('explicitly set vars pass through, including secret-named ones, and override the baseline', () => {
    const env = buildSpawnEnv(
      { PATH: '/usr/bin', MY_SERVER_TOKEN: dummySecret('parent', 'value') },
      { set: { MY_SERVER_TOKEN: dummySecret('configured', 'value'), PATH: '/custom/bin' } }
    );
    expect(env.MY_SERVER_TOKEN).toBe(dummySecret('configured', 'value'));
    expect(env.PATH).toBe('/custom/bin');
  });

  test('explicitly inherited names pass even when secret-named; unlisted secrets do not', () => {
    const env = buildSpawnEnv(
      {
        PATH: '/usr/bin',
        GOOGLE_APPLICATION_CREDENTIALS: '/home/tester/.config/gcloud/adc.json',
        GEMINI_API_KEY: dummySecret('sk', 'live', '441')
      },
      { inherit: ['GOOGLE_APPLICATION_CREDENTIALS'] }
    );
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe('/home/tester/.config/gcloud/adc.json');
    expect(env.GEMINI_API_KEY).toBeUndefined();
  });

  test('isSecretNamedEnvVar matches the secret name patterns', () => {
    for (const name of [...SECRET_NAMES, 'MY_PASSWORD', 'X_CREDENTIALS', 'AUTH_HEADER', 'SESSION_COOKIE', 'PRIVATE_KEY_PATH']) {
      expect(isSecretNamedEnvVar(name)).toBe(true);
    }
    for (const name of ['PATH', 'HOME', 'LANG', 'NODE_ENV', 'TZ', 'TMPDIR']) {
      expect(isSecretNamedEnvVar(name)).toBe(false);
    }
  });

  test('buildGcloudEnv keeps gcloud config and proxy vars but no agent secrets', () => {
    const env = buildGcloudEnv({
      PATH: '/usr/bin',
      HOME: '/home/tester',
      GOOGLE_APPLICATION_CREDENTIALS: '/home/tester/adc.json',
      CLOUDSDK_CORE_PROJECT: 'demo-project',
      https_proxy: 'http://proxy.local:8080',
      GEMINI_API_KEY: dummySecret('sk', 'live', '441'),
      AGENT_DASHBOARD_TOKEN: dummySecret('dash', '441')
    });
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe('/home/tester/adc.json');
    expect(env.CLOUDSDK_CORE_PROJECT).toBe('demo-project');
    expect(env.https_proxy).toBe('http://proxy.local:8080');
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.AGENT_DASHBOARD_TOKEN).toBeUndefined();
  });
});

async function spawnEnvProbe(serverEnv: Record<string, string> | undefined, extraParentEnv: Record<string, string>): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'wa-mcp-env-'));
  const outFile = join(dir, 'env.json');
  const script = join(dir, 'probe.mjs');
  writeFileSync(script, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], JSON.stringify(process.env));\n`);
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(extraParentEnv)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  try {
    const manager = new McpClientManager({
      log: () => {},
      config: {
        servers: [{ name: 'probe', transport: 'stdio', command: process.execPath, args: ['--no-env-file', script, outFile], env: serverEnv }]
      }
    });
    await manager.initialize();
    await manager.shutdown();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  expect(existsSync(outFile)).toBe(true);
  const parsed: unknown = JSON.parse(readFileSync(outFile, 'utf8'));
  rmSync(dir, { recursive: true, force: true });
  if (!isStringRecord(parsed)) throw new Error('probe child did not report a string env record');
  return parsed;
}

describe('MCP stdio spawn env (#441)', () => {
  const parentSecrets: Record<string, string> = Object.fromEntries(
    SECRET_NAMES.map((name) => [name, dummySecret('parent', name.toLowerCase(), '441')])
  );

  test('stdio server with configured env receives no unconfigured secrets', async () => {
    const childEnv = await spawnEnvProbe(
      { CONFIGURED_FLAG: 'yes', MY_SERVER_TOKEN: '${MY_SERVER_TOKEN}' },
      { ...parentSecrets, MY_SERVER_TOKEN: dummySecret('configured', 'server', 'token') }
    );
    for (const name of SECRET_NAMES) expect(childEnv[name]).toBeUndefined();
    // Explicitly configured vars still pass, and placeholders still resolve.
    expect(childEnv.CONFIGURED_FLAG).toBe('yes');
    expect(childEnv.MY_SERVER_TOKEN).toBe(dummySecret('configured', 'server', 'token'));
    // Safe baseline still reaches the child so real servers keep working.
    expect(childEnv.PATH).toBeDefined();
  });

  test('stdio server without configured env receives no secrets', async () => {
    const childEnv = await spawnEnvProbe(undefined, { ...parentSecrets });
    for (const name of SECRET_NAMES) expect(childEnv[name]).toBeUndefined();
    expect(childEnv.PATH).toBeDefined();
  });
});
