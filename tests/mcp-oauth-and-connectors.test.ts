import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { probeExternalMcp } from '../src/cli-doctor-command';
import { runDoctor } from '../src/doctor';
import { MemoryStore } from '../src/domain/memory-store';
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
    for (const required of ['zapier', 'n8n', 'make', 'notion', 'salla', 'salla-partners', 'zid', 'shopify', 'woocommerce', 'amazon', 'composio', 'linear', 'github', 'custom-http', 'custom-stdio']) {
      expect(ids.has(required)).toBe(true);
    }
    const zapier = findConnectorPreset('zapier');
    expect(zapier?.defaultUrl).toBe('https://mcp.zapier.com/api/v1/connect');
    expect(zapier?.defaultAuthMode).toBe('oauth2');
    expect(zapier?.supportsOAuth).toBe(true);
  });

  test('salla-partners preset uses Streamable HTTP, OAuth 2.1 PKCE, and strict excluded policies without altering built-in salla', () => {
    const partners = findConnectorPreset('salla-partners');
    expect(partners).toBeDefined();
    expect(partners?.defaultTransport).toBe('streamable-http');
    expect(partners?.supportedTransports).toContain('streamable-http');
    expect(partners?.defaultAuthMode).toBe('oauth2');
    expect(partners?.supportedAuthModes).toEqual(['oauth2']);
    expect(partners?.supportsOAuth).toBe(true);
    expect(partners?.defaultUrl).toBe('https://partners.mcp.salla.dev');
    expect(partners?.docsUrl).toBe('https://docs.salla.dev/ai-agent-kit/mcp');

    const policies = partners?.defaultToolPolicies ?? {};
    expect(Object.keys(policies).length).toBeGreaterThanOrEqual(10);
    for (const policy of Object.values(policies)) {
      expect(policy.customerLaneScope).toBe('excluded');
    }

    expect(policies.salla_reference).toEqual({
      risk: 'readOnly',
      requiresHumanApproval: false,
      customerLaneScope: 'excluded',
    });

    for (const mutatingTool of [
      'salla_apps',
      'salla_events',
      'salla_snippets',
      'salla_settings',
      'salla_shipping',
      'salla_scopes',
      'salla_onboarding_steps',
      'salla_embedded_pages',
      'salla_upload',
    ]) {
      expect(policies[mutatingTool]).toEqual({
        risk: 'mutating',
        requiresHumanApproval: true,
        customerLaneScope: 'excluded',
      });
    }

    // Built-in Salla Merchant store connector stays intact.
    const store = findConnectorPreset('salla');
    expect(store?.defaultTransport).toBe('builtin');
    expect(store?.defaultAuthMode).toBe('bearer');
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

  test('composio preset defines defaultToolPolicies with approval on writes and customerLaneScope excluded', () => {
    const composio = findConnectorPreset('composio');
    expect(composio).toBeDefined();
    const policies = composio?.defaultToolPolicies ?? {};
    const writeTools = [
      'GMAIL_SEND_EMAIL',
      'SLACK_SEND_MESSAGE',
      'GOOGLECALENDAR_CREATE_EVENT',
      'NOTION_CREATE_PAGE',
      'LINEAR_CREATE_ISSUE',
    ];
    const readTools = [
      'GOOGLECALENDAR_FIND_EVENT',
      'GMAIL_FETCH_EMAILS',
      'SLACK_LIST_CHANNELS',
      'NOTION_SEARCH_NOTION_PAGE',
      'LINEAR_LIST_ISSUES',
    ];
    for (const tool of writeTools) {
      expect(policies[tool]).toEqual({ risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' });
    }
    for (const tool of readTools) {
      expect(policies[tool]).toEqual({ risk: 'readOnly', customerLaneScope: 'excluded' });
    }
  });

  test('probeExternalMcp discovers SQLite-stored connections and doctor warns on OAuth without PUBLIC_BASE_URL', async () => {
    const dir = join(tmpdir(), `wa-doctor-mcp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const store = new MemoryStore({ dataDir: dir });
    try {
      store.getMcpConnectionStore().upsertConnection({
        name: 'composio-sqlite',
        presetId: 'composio',
        transport: 'streamable-http',
        authMode: 'oauth2',
        enabled: true,
        url: 'https://mcp.composio.dev/example',
      });
    } finally {
      store.close();
    }
    try {
      const report = await probeExternalMcp({ dataDir: dir, env: {}, configPath: '' });
      const entry = report.find((s) => s.name === 'composio-sqlite');
      expect(entry).toBeDefined();
      expect(entry?.authMode).toBe('oauth2');
      expect(entry?.source).toBe('owner');

      const doctorBase = {
        bunVersion: '1.4.4',
        openStorage: () => 0,
        uiBuilt: () => true,
        gcloudAuthenticated: async () => true,
        sessionPaired: () => true,
        checkExternalMcp: async () => [{ name: 'composio-sqlite', status: 'needs_oauth', toolCount: 0, authMode: 'oauth2' }],
      };
      const warnReport = await runDoctor({ ...doctorBase, env: { WHATSAPP_TRANSPORT: 'baileys', GEMINI_PROVIDER: 'vertex' } });
      expect(warnReport.checks.some((c) => c.id === 'mcp-oauth-public-base-url' && c.level === 'warn')).toBe(true);

      const okReport = await runDoctor({ ...doctorBase, env: { WHATSAPP_TRANSPORT: 'baileys', GEMINI_PROVIDER: 'vertex', PUBLIC_BASE_URL: 'https://agent.example.com' } });
      expect(okReport.checks.some((c) => c.id === 'mcp-oauth-public-base-url')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
