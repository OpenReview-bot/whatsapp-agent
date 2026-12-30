import { describe, expect, test } from 'bun:test';
import { createBuiltinConnectorClient } from '../src/mcp/builtin-commerce-connectors';
import { createLwaTokenSource, LWA_TOKEN_URL } from '../src/mcp/commerce/amazon-lwa';

// #1046: Login with Amazon refresh over a stubbed token endpoint and SP-API. No Amazon host is called.
const CREDS = {
  refreshToken: ['Atzr', 'test', 'refresh'].join('|'),
  clientId: 'amzn1.application-oa2-client.test',
  clientSecret: ['amzn1', 'oa2-cs', 'v1', 'test'].join('.'),
};

function stub(spApiStatuses: number[] = []) {
  let minted = 0;
  const seen: Array<{ url: string; token?: string; body?: string }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url === LWA_TOKEN_URL) {
      minted += 1;
      seen.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
      return new Response(JSON.stringify({ access_token: `Atza|minted-${minted}`, expires_in: 3600, token_type: 'bearer' }), { status: 200 });
    }
    const headers = new Headers(init?.headers);
    seen.push({ url, token: headers.get('x-amz-access-token') ?? undefined });
    const status = spApiStatuses.shift() ?? 200;
    return new Response(JSON.stringify(status === 200 ? { payload: { Orders: [] } } : { errors: [] }), { status });
  }) as typeof fetch;
  return { fetcher, seen, minted: () => minted };
}

const amazon = (fetcher: typeof fetch, cfg: Record<string, string> = CREDS) =>
  createBuiltinConnectorClient({ name: 'amz', presetId: 'amazon', transport: 'builtin', connectorConfig: { region: 'eu', ...cfg } }, fetcher);

describe('Amazon Login with Amazon refresh (#1046)', () => {
  test('a call mints an access token from the refresh token and sends it to SP-API', async () => {
    const s = stub();
    const result = await amazon(s.fetcher).callTool({ name: 'list_orders', arguments: {} });
    expect(result.isError).toBe(false);
    const mint = s.seen.find((entry) => entry.url === LWA_TOKEN_URL);
    expect(mint?.body).toContain('grant_type=refresh_token');
    expect(s.seen.find((entry) => entry.url !== LWA_TOKEN_URL)?.token).toBe('Atza|minted-1');
  });

  test('the minted token is reused until a minute before it expires, then renewed', async () => {
    const s = stub();
    let clock = 1_000_000;
    const source = createLwaTokenSource(CREDS, { fetch: s.fetcher, now: () => clock });
    expect(await source.token()).toBe('Atza|minted-1');
    clock += 30 * 60_000;
    expect(await source.token()).toBe('Atza|minted-1');
    clock += 29 * 60_000 + 1;
    expect(await source.token()).toBe('Atza|minted-2');
  });

  test('parallel calls share one mint', async () => {
    const s = stub();
    const source = createLwaTokenSource(CREDS, { fetch: s.fetcher });
    await Promise.all([source.token(), source.token(), source.token()]);
    expect(s.minted()).toBe(1);
  });

  test('a 403 from SP-API drops the token so the next call mints a new one', async () => {
    const s = stub([403]);
    const client = amazon(s.fetcher);
    expect((await client.callTool({ name: 'list_orders', arguments: {} })).isError).toBe(true);
    expect((await client.callTool({ name: 'list_orders', arguments: {} })).isError).toBe(false);
    expect(s.minted()).toBe(2);
  });

  test('a refused refresh token says to reconnect and never echoes the secrets', async () => {
    const fetcher = (async (_input: string | URL | Request) => new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch;
    const result = await amazon(fetcher).callTool({ name: 'list_orders', arguments: {} });
    const text = JSON.stringify(result.content);
    expect(result.isError).toBe(true);
    expect(text).toContain('Reconnect Amazon');
    expect(text).not.toContain(CREDS.clientSecret);
    expect(text).not.toContain('Atzr');
  });

  test('a pasted access token still works for a quick test, and no credentials at all is refused', async () => {
    const s = stub();
    await amazon(s.fetcher, { accessToken: 'Atza|pasted' }).callTool({ name: 'list_orders', arguments: {} });
    expect(s.seen[0]?.token).toBe('Atza|pasted');
    expect(s.minted()).toBe(0);
    expect(() => amazon(s.fetcher, {})).toThrow('refreshToken, clientId and clientSecret');
  });
});
