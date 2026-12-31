import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { McpSecretBox } from '../src/mcp/mcp-secret-box';
import { registerMetaEmbeddedSignupRoutes } from '../src/server/meta-embedded-signup-routes';
import { openMetaCloudConnection, readMetaCloudConnection } from '../src/transport/meta-cloud-connection-store';

// #901 part 2: placeholder Meta values only. No real Meta app exists for this project yet, and
// every Graph answer comes from the fake fetch; CI never calls graph.facebook.com.
const WABA_ID = '300000000000003';
const PHONE_ID = '400000000000004';
const TOKEN = ['placeholder', 'business', 'token', 'value'].join('-');
const ENV = {
  META_EMBEDDED_SIGNUP_ENABLED: '1',
  META_APP_ID: '100000000000001',
  META_EMBEDDED_SIGNUP_CONFIG_ID: '200000000000002',
  META_CLOUD_APP_SECRET: ['placeholder', 'app', 'secret', 'value'].join('-'),
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function graphFake(options: { coexistence?: boolean; failRegister?: boolean } = {}) {
  const paths: string[] = [];
  const fetcher = async (input: string, init: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname;
    paths.push(`${init.method ?? 'GET'} ${path}`);
    if (path.endsWith('/oauth/access_token')) return Response.json({ access_token: TOKEN, token_type: 'bearer' });
    if (path.endsWith('/subscribed_apps')) return Response.json({ success: true });
    if (path.endsWith('/register')) {
      return options.failRegister
        ? Response.json({ error: { message: 'denied', code: 190, fbtrace_id: 'trace' } }, { status: 400 })
        : Response.json({ success: true });
    }
    return Response.json({ is_on_biz_app: options.coexistence === true, display_phone_number: '+20 100 000 0000', id: PHONE_ID });
  };
  return { paths, fetch: fetcher };
}

function setup(options: { env?: Record<string, string>; owner?: boolean; graph?: ReturnType<typeof graphFake> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'embedded-signup-'));
  dirs.push(dataDir);
  const box: McpSecretBox = { key: randomBytes(32), keySource: 'ephemeral' };
  const graph = options.graph ?? graphFake();
  const app = new Hono();
  registerMetaEmbeddedSignupRoutes(app, {
    dataDir, env: options.env ?? ENV, secretBox: () => box, fetch: graph.fetch, now: () => 1_000,
  }, { isVerifiedDashboardOwner: () => options.owner !== false });
  const post = (path: string, body: unknown) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { app, dataDir, box, graph, post };
}

describe('Embedded Signup routes (#901)', () => {
  test('with the flag off, the status says off and the flow refuses to run', async () => {
    const { app, post } = setup({ env: {} });
    expect(await (await app.request('/api/meta/embedded-signup')).json()).toEqual({ state: 'off', connection: null });
    const refused = await post('/api/meta/embedded-signup', { code: 'placeholder-code-123', wabaId: WABA_ID, phoneNumberId: PHONE_ID });
    expect(refused.status).toBe(409);
  });

  test('only the owner may read the status or run the flow', async () => {
    const { app, post } = setup({ owner: false });
    expect((await app.request('/api/meta/embedded-signup')).status).toBe(401);
    expect((await post('/api/meta/embedded-signup', {})).status).toBe(401);
  });

  test('a finished signup saves the number with a sealed token and never returns the token', async () => {
    const { post, dataDir, box } = setup();
    const response = await post('/api/meta/embedded-signup', {
      code: 'placeholder-code-123', wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '123456',
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(TOKEN);
    expect(JSON.parse(text)).toEqual({ connection: {
      wabaId: WABA_ID, phoneNumberId: PHONE_ID, displayPhoneNumber: '+20 100 000 0000',
      coexistence: false, registration: 'registered', connectedAt: 1_000,
    } });
    const file = join(dataDir, 'meta-cloud-connection.json');
    expect(readFileSync(file, 'utf8')).not.toContain(TOKEN);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(openMetaCloudConnection(dataDir, box)?.accessToken).toBe(TOKEN);
    expect(() => openMetaCloudConnection(dataDir, { key: randomBytes(32), keySource: 'ephemeral' })).toThrow();
  });

  test('without a PIN the number is saved as needing one, and the PIN route finishes it', async () => {
    const { post, dataDir, graph } = setup();
    await post('/api/meta/embedded-signup', { code: 'placeholder-code-123', wabaId: WABA_ID, phoneNumberId: PHONE_ID });
    expect(readMetaCloudConnection(dataDir)?.registration).toBe('needs_pin');
    expect((await post('/api/meta/embedded-signup/register', { pin: '12' })).status).toBe(400);
    const done = await post('/api/meta/embedded-signup/register', { pin: '654321' });
    expect(done.status).toBe(200);
    expect(readMetaCloudConnection(dataDir)?.registration).toBe('registered');
    expect(graph.paths.filter((path) => path.endsWith('/register'))).toHaveLength(1);
  });

  test('a Meta failure names the step and keeps no partial connection', async () => {
    const { post, dataDir } = setup({ graph: graphFake({ failRegister: true }) });
    const failed = await post('/api/meta/embedded-signup', {
      code: 'placeholder-code-123', wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '123456',
    });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ step: 'register', code: 'meta_failed' });
    expect(readMetaCloudConnection(dataDir)).toBeUndefined();
  });

  test('bad input is refused before Meta is called', async () => {
    const { post, graph } = setup();
    expect((await post('/api/meta/embedded-signup', { code: 'x', wabaId: 'abc', phoneNumberId: PHONE_ID })).status).toBe(400);
    expect(graph.paths).toEqual([]);
  });
});
