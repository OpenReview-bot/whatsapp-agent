import { beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  createBuiltinConnectorClient, rotatedCredentialsSaver, type RotatedCredentialsSaver,
} from '../src/mcp/builtin-commerce-connectors';
import { createSallaTokenSource, resetSallaLineagesForTests, SALLA_TOKEN_URL } from '../src/mcp/commerce/salla-oauth';
import type { McpServerConfig } from '../src/mcp/mcp-client-types';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';

// #1047: Salla refresh-token rotation over a stubbed, single-use token endpoint. No Salla host is called.
const R0 = ['ory', 'rt', 'first'].join('_');
const CREDS = { refreshToken: R0, clientId: 'salla-client-test', clientSecret: ['salla', 'secret', 'test'].join('-') };

function stub(apiStatuses: number[] = [], mintStatus = 200) {
  const spent = new Set<string>();
  const mints: string[] = [];
  const bearers: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url === SALLA_TOKEN_URL) {
      const rt = new URLSearchParams(typeof init?.body === 'string' ? init.body : '').get('refresh_token') ?? '';
      mints.push(rt);
      if (mintStatus !== 200 || spent.has(rt)) {
        return new Response(JSON.stringify({ error: 'invalid_grant', hint: 'echo-me-not' }), { status: mintStatus === 200 ? 400 : mintStatus });
      }
      spent.add(rt);
      const n = mints.length;
      return new Response(JSON.stringify({ access_token: `ory_at_minted-${n}`, refresh_token: `ory_rt_rotated-${n}`, expires_in: 1_209_600 }), { status: 200 });
    }
    bearers.push(new Headers(init?.headers).get('authorization') ?? '');
    const status = apiStatuses.shift() ?? 200;
    return new Response(JSON.stringify(status === 200 ? { data: [] } : { error: {} }), { status });
  }) as typeof fetch;
  return { fetcher, mints, bearers };
}

const salla = (fetcher: typeof fetch, cfg: Record<string, string>, rotatedCredentials?: RotatedCredentialsSaver) =>
  createBuiltinConnectorClient({ name: 'salla', presetId: 'salla', transport: 'builtin', connectorConfig: cfg }, fetcher, undefined, { rotatedCredentials });
const listOrders = (client: ReturnType<typeof salla>) => client.callTool({ name: 'list_orders', arguments: {} });
const box = () => resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'c'.repeat(64) } });

beforeEach(() => resetSallaLineagesForTests());

describe('Salla token refresh with rotation (#1047)', () => {
  test('a call mints a token, sends it, and saves the rotated pair over the spent token', async () => {
    const s = stub();
    const saved: Array<[Record<string, string>, string]> = [];
    expect((await listOrders(salla(s.fetcher, CREDS, { key: 'c1', save: (p, r) => saved.push([p, r]) }))).isError).toBe(false);
    expect(s.mints).toEqual([R0]);
    expect(s.bearers[0]).toBe('Bearer ory_at_minted-1');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.[0].refreshToken).toBe('ory_rt_rotated-1');
    expect(saved[0]?.[1]).toBe(R0);
    expect(Number(saved[0]?.[0].accessTokenExpiresAt)).toBeGreaterThan(Date.now());
  });

  test('after Salla refuses a token, the next refresh spends the rotated refresh token', async () => {
    const s = stub([401]);
    const client = salla(s.fetcher, CREDS);
    expect((await listOrders(client)).isError).toBe(true);
    expect((await listOrders(client)).isError).toBe(false);
    expect(s.mints).toEqual([R0, 'ory_rt_rotated-1']);
    expect(s.bearers[1]).toBe('Bearer ory_at_minted-2');
  });

  test('a saved token still valid is used without a refresh; one about to expire is refreshed', async () => {
    const valid = stub();
    await listOrders(salla(valid.fetcher, { ...CREDS, accessToken: 'ory_at_saved', accessTokenExpiresAt: String(Date.now() + 86_400_000) }));
    expect(valid.mints).toEqual([]);
    expect(valid.bearers[0]).toBe('Bearer ory_at_saved');
    resetSallaLineagesForTests();
    const expiring = stub();
    await listOrders(salla(expiring.fetcher, { ...CREDS, accessToken: 'ory_at_saved', accessTokenExpiresAt: String(Date.now() + 60_000) }));
    expect(expiring.mints).toEqual([R0]);
  });

  test('parallel calls share one refresh', async () => {
    const s = stub();
    const source = createSallaTokenSource(CREDS, { fetch: s.fetcher });
    const tokens = await Promise.all([source.token(), source.token(), source.token()]);
    expect(new Set(tokens).size).toBe(1);
    expect(s.mints).toHaveLength(1);
  });

  test('a refused refresh says to reconnect and does not echo Salla', async () => {
    const result = await listOrders(salla(stub([], 400).fetcher, CREDS));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Reconnect Salla');
    expect(JSON.stringify(result.content)).not.toContain('echo-me-not');
  });

  test('a pasted token alone still works and never refreshes', async () => {
    const s = stub();
    await listOrders(salla(s.fetcher, { accessToken: 'ory_at_pasted' }));
    expect(s.mints).toEqual([]);
    expect(s.bearers[0]).toBe('Bearer ory_at_pasted');
  });
});

describe('clients of one connection share its credentials', () => {
  test('a connection test and the live client never spend the same refresh token twice', async () => {
    const s = stub([200, 401, 200]);
    const live = salla(s.fetcher, CREDS);
    await listOrders(salla(s.fetcher, CREDS)); // the "Test" button's own client refreshes R0
    await listOrders(live); // the live client reuses that token
    expect(s.mints).toEqual([R0]);
    await listOrders(live); // Salla refuses it
    expect((await listOrders(live)).isError).toBe(false);
    expect(s.mints).toEqual([R0, 'ory_rt_rotated-1']);
  });

  test('a reconnect after a refused saved token refreshes instead of reusing it', async () => {
    const s = stub([401]);
    const cfg = { ...CREDS, accessToken: 'ory_at_dead' }; // no expiry saved
    const first = salla(s.fetcher, cfg);
    const refused = await Promise.resolve(first.ping?.()).then(() => false, () => true);
    expect(refused).toBe(true);
    expect((await listOrders(salla(s.fetcher, cfg))).isError).toBe(false);
    expect(s.mints).toEqual([R0]);
  });

  test('a client built from a config behind a rotation uses the live refresh token', async () => {
    const s = stub([401]);
    const first = salla(s.fetcher, CREDS);
    await listOrders(first);
    await listOrders(first); // refused, cache dropped
    expect((await listOrders(salla(s.fetcher, CREDS))).isError).toBe(false);
    expect(s.mints).toEqual([R0, 'ory_rt_rotated-1']);
  });

  test('a save that fails is retried on the next call with the same spent token, without a new refresh', async () => {
    const s = stub();
    const attempts: string[] = [];
    let failOnce = true;
    const client = salla(s.fetcher, CREDS, {
      key: 'c1',
      save: (p, replaced) => {
        attempts.push(`${p.refreshToken}<-${replaced}`);
        if (failOnce) { failOnce = false; throw new Error('disk busy'); }
      },
    });
    await listOrders(client);
    await listOrders(client);
    await listOrders(client);
    expect(attempts).toEqual([`ory_rt_rotated-1<-${R0}`, `ory_rt_rotated-1<-${R0}`]);
    expect(s.mints).toHaveLength(1);
  });
});

const saveConnection = (db: Database, cfg: Record<string, string>) =>
  new McpConnectionStore(db, box()).upsertConnection({
    name: 'salla-main', presetId: 'salla', transport: 'builtin', authMode: 'none',
    secrets: { connectorConfig: cfg, headers: { 'x-keep': 'yes' } },
  });
const liveClient = (store: McpConnectionStore, server: McpServerConfig, fetcher: typeof fetch) =>
  createBuiltinConnectorClient(server, fetcher, undefined, { rotatedCredentials: rotatedCredentialsSaver(server, store) });

describe('saving rotated Salla credentials in the store', () => {
  test('the rotated pair survives a restart and other secrets are kept', async () => {
    const db = new Database(':memory:');
    const store = new McpConnectionStore(db, box());
    const server = store.toServerConfig(saveConnection(db, CREDS));
    await listOrders(liveClient(store, server, stub().fetcher));
    const reopened = new McpConnectionStore(db, box()).getConnection('salla-main');
    expect(reopened?.secrets.connectorConfig?.refreshToken).toBe('ory_rt_rotated-1');
    expect(reopened?.secrets.connectorConfig?.accessToken).toBe('ory_at_minted-1');
    expect(reopened?.secrets.connectorConfig?.clientSecret).toBe(CREDS.clientSecret);
    expect(reopened?.secrets.headers?.['x-keep']).toBe('yes');
  });

  test('a draft tested before Save hands its rotated pair to the saved connection', async () => {
    const s = stub();
    await listOrders(salla(s.fetcher, CREDS)); // Test on an unsaved draft spends R0
    const db = new Database(':memory:');
    const store = new McpConnectionStore(db, box());
    const server = store.toServerConfig(saveConnection(db, CREDS)); // Save sends R0 again
    liveClient(store, server, s.fetcher);
    expect(store.getConnection('salla-main')?.secrets.connectorConfig?.refreshToken).toBe('ory_rt_rotated-1');
    expect(s.mints).toEqual([R0]);
  });

  test('a refresh from replaced credentials does not overwrite what the owner saved', () => {
    const db = new Database(':memory:');
    const store = new McpConnectionStore(db, box());
    const saved = saveConnection(db, { ...CREDS, refreshToken: 'ory_rt_owner_new' });
    expect(store.mergeConnectorConfig(saved.id, { refreshToken: 'ory_rt_stale' }, { refreshToken: R0 })).toBe(false);
    expect(store.getConnection(saved.id)?.secrets.connectorConfig?.refreshToken).toBe('ory_rt_owner_new');
  });

  test('a connection whose secrets cannot be read is left alone', () => {
    const db = new Database(':memory:');
    const created = saveConnection(db, CREDS);
    const wrong = new McpConnectionStore(db, resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'd'.repeat(64) } }));
    expect(wrong.mergeConnectorConfig(created.id, { refreshToken: 'ory_rt_new' })).toBe(false);
    expect(new McpConnectionStore(db, box()).getConnection(created.id)?.secrets.connectorConfig?.refreshToken).toBe(R0);
  });
});
