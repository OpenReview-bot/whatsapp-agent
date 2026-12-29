import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createBuiltinConnectorClient } from '../src/mcp/builtin-commerce-connectors';
import { parseClaudeDesktopMcpJson } from '../src/mcp/claude-desktop-import';
import { findConnectorPreset, MCP_CONNECTOR_PRESETS } from '../src/mcp/connector-catalog';
import { createMcpGuardedFetch } from '../src/mcp/mcp-guarded-fetch';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { McpOAuthRedirectRequiredError, McpStoreOAuthProvider, timingSafeStateMatch } from '../src/mcp/mcp-oauth-provider';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';
import type { GuardedSender } from '../src/security/ssrf-guard';

const fakeDns = async () => ['93.184.216.34'];

function makeJsonSender(capture: Array<{ url: string; headers: Record<string, string> }>, body: unknown): GuardedSender {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return async (req) => {
    capture.push({ url: req.url, headers: req.headers });
    return {
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      headerEntries: [['content-type', 'application/json']],
      body: (async function* () {
        yield bytes;
      })(),
    };
  };
}

describe('OAuth 2.1 provider & built-in commerce connectors', () => {
  test('catalog includes zapier, n8n, make, notion, salla, zid, shopify, woocommerce, and amazon', () => {
    const ids = new Set(MCP_CONNECTOR_PRESETS.map((p) => p.id));
    for (const required of ['zapier', 'n8n', 'make', 'notion', 'salla', 'zid', 'shopify', 'woocommerce', 'amazon', 'composio', 'linear', 'github', 'custom-http', 'custom-stdio']) {
      expect(ids.has(required)).toBe(true);
    }
    const zapier = findConnectorPreset('zapier');
    expect(zapier?.defaultUrl).toBe('https://mcp.zapier.com/api/v1/connect');
    expect(zapier?.defaultAuthMode).toBe('oauth2');
    expect(zapier?.supportsOAuth).toBe(true);
  });

  test('parses Claude Desktop mcpServers JSON for HTTP and stdio servers and rejects invalid JSON', () => {
    const parsed = parseClaudeDesktopMcpJson(JSON.stringify({
      mcpServers: {
        zapier: { url: 'https://mcp.zapier.com/api/v1/connect', headers: { Authorization: 'Bearer tok' } },
        shopify_local: { command: 'npx', args: ['-y', '@shopify/mcp'], env: { SHOP_URL: 'demo.myshopify.com' } },
      },
    }), 'always_ask');
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ name: 'zapier', transport: 'streamable-http', authMode: 'headers', approvalPolicy: 'always_ask' });
    expect(parsed[1]).toMatchObject({ name: 'shopify_local', transport: 'stdio', command: 'npx', approvalPolicy: 'always_ask' });
    expect(() => parseClaudeDesktopMcpJson('not-json')).toThrow();
    expect(() => parseClaudeDesktopMcpJson('{}')).toThrow();
  });

  test('OAuth provider preserves issuer verbatim, validates state timing-safely, and seals tokens', () => {
    const db = new Database(':memory:');
    const box = resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'c'.repeat(64) } });
    const store = new McpConnectionStore(db, box);
    const conn = store.upsertConnection({
      name: 'notion-oauth',
      presetId: 'notion',
      transport: 'streamable-http',
      authMode: 'oauth2',
      url: 'https://mcp.notion.com/mcp',
    });

    const provider = new McpStoreOAuthProvider({
      serverId: conn.id,
      serverName: conn.name,
      redirectUrl: 'https://agent.example.com/api/mcp/external/oauth/callback',
      store,
    });

    const state = provider.state();
    expect(timingSafeStateMatch(state, state)).toBe(true);
    expect(timingSafeStateMatch(`${state}-tampered`, state)).toBe(false);

    const clientInfo = { client_id: 'cid_123', issuer: 'https://auth.notion.com' };
    provider.saveClientInformation(clientInfo);
    expect(provider.clientInformation()).toMatchObject(clientInfo);

    const fakeAccess = ['at', 'oauth', 'val'].join('_');
    provider.saveTokens({ access_token: fakeAccess, token_type: 'Bearer', issuer: 'https://auth.notion.com' });
    expect(provider.tokens()?.access_token).toBe(fakeAccess);
    const savedTokens = provider.tokens();
    expect(savedTokens && 'issuer' in savedTokens ? savedTokens.issuer : undefined).toBe('https://auth.notion.com');
    expect(store.toSafeSummary(conn).hasOAuthTokens).toBe(true);

    expect(() => provider.redirectToAuthorization(new URL('https://auth.notion.com/authorize?x=1'))).toThrow(McpOAuthRedirectRequiredError);
    db.close();
  });

  test('built-in Salla, Zid, Shopify, WooCommerce, and Amazon connectors route through guarded fetch', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: fakeDns,
      senderImpl: makeJsonSender(requests, { ok: true, items: [] }),
    });

    const cases: Array<{ presetId: string; tool: string; args: Record<string, unknown>; cfg: Record<string, string>; host: string }> = [
      { presetId: 'salla', tool: 'search_products', args: { query: 'قهوة' }, cfg: { accessToken: ['salla', 'tok'].join('_') }, host: 'api.salla.dev' },
      { presetId: 'zid', tool: 'list_orders', args: { limit: 5 }, cfg: { authorization: ['zid', 'auth'].join('_'), managerToken: ['zid', 'mgr'].join('_') }, host: 'api.zid.sa' },
      { presetId: 'shopify', tool: 'search_products', args: { query: 'hoodie' }, cfg: { storeDomain: 'demo.myshopify.com', accessToken: ['shp', 'tok'].join('_') }, host: 'demo.myshopify.com' },
      { presetId: 'woocommerce', tool: 'get_order', args: { orderId: '42' }, cfg: { storeUrl: 'https://shop.example.com', consumerKey: ['ck', '1'].join('_'), consumerSecret: ['cs', '2'].join('_') }, host: 'shop.example.com' },
      { presetId: 'amazon', tool: 'search_catalog_items', args: { keywords: 'airpods' }, cfg: { region: 'eu', marketplaceId: 'A17E79C6D8DWNP', accessToken: ['amz', 'tok'].join('_') }, host: 'sellingpartnerapi-eu.amazon.com' },
    ];

    for (const c of cases) {
      const client = createBuiltinConnectorClient(
        { name: c.presetId, presetId: c.presetId, transport: 'builtin', connectorConfig: c.cfg },
        guardedFetch,
        fakeDns,
      );
      const result = await client.callTool({ name: c.tool, arguments: c.args });
      expect(result.isError).toBe(false);
      expect(requests.at(-1)?.url).toContain(c.host);
    }
  });
});
