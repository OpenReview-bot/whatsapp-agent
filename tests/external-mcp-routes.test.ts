import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager, type McpClientLike } from '../src/mcp/client-manager';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';
import { isRecord } from '../src/mcp/records';
import { registerExternalMcpRoutes } from '../src/server/external-mcp-routes';
import { SSEBroadcaster } from '../src/server/sse';

function makeFakeMcpClient(): McpClientLike {
  return {
    async connect() {},
    async listTools() {
      return {
        tools: [{ name: 'search_products', description: 'Search catalog', annotations: { readOnlyHint: true } }],
      };
    },
    async callTool(params) {
      return { content: [{ type: 'text', text: `result:${params.name}` }] };
    },
    async close() {},
  };
}

function makeTestApp(isOwner: boolean) {
  const db = new Database(':memory:');
  const box = resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'd'.repeat(64) } });
  const store = new McpConnectionStore(db, box);
  const manager = new McpClientManager({
    store,
    config: { servers: [] },
    clientFactory: makeFakeMcpClient,
    transportFactory: (): Transport => ({ async start() {}, async send() {}, async close() {} }),
  });
  const app = new Hono();
  const sse = new SSEBroadcaster();
  registerExternalMcpRoutes(
    app,
    { mcpClientManager: manager, sse },
    { isVerifiedDashboardOwner: () => isOwner },
  );
  return { app, manager, db };
}

function oauthHealth(status: 'connected' | 'error') {
  return {
    name: 'docs', transport: 'streamable-http' as const, authMode: 'oauth2' as const, approvalPolicy: 'write_only' as const,
    authStatus: 'ready' as const, status, toolCount: 0, resourceCount: 0, circuitState: 'CLOSED' as const, reconnectAttempts: 0,
  };
}

describe('External MCP REST routes', () => {
  test('denies unauthenticated mutations and preset reads with 401 OWNER_AUTH_REQUIRED', async () => {
    const { app, manager, db } = makeTestApp(false);
    await manager.initialize();
    const res = await app.request('/api/mcp/external/presets');
    expect(res.status).toBe(401);
    const createRes = await app.request('/api/mcp/external/servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 's1', transport: 'streamable-http', url: 'https://example.com/mcp' }),
    });
    expect(createRes.status).toBe(401);
    await manager.shutdown();
    db.close();
  });

  test('supports full owner CRUD with secret redaction, per-chat forced tools, and manual run', async () => {
    const { app, manager, db } = makeTestApp(true);
    await manager.initialize();

    const secretToken = ['tok', 'super', 'secret'].join('-');
    const created = await app.request('/api/mcp/external/servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'salla-ksa',
        presetId: 'salla',
        transport: 'streamable-http',
        authMode: 'bearer',
        url: 'https://mcp.example.com/salla',
        secrets: { bearerToken: secretToken },
      }),
    });
    expect(created.status).toBe(201);
    const createdJson: unknown = await created.json();
    if (!isRecord(createdJson) || !isRecord(createdJson.summary) || !isRecord(createdJson.health)) {
      throw new Error('Expected summary and health objects');
    }
    const serverId = typeof createdJson.summary.id === 'string' ? createdJson.summary.id : '';
    expect(createdJson.health.status).toBe('connected');
    expect(JSON.stringify(createdJson)).not.toContain(secretToken);

    const setRes = await app.request('/api/chats/966500000001%40s.whatsapp.net/mcp-tools', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        forcedTools: [{ namespacedName: 'salla-ksa__search_products', mode: 'once', note: 'Find price' }],
      }),
    });
    expect(setRes.status).toBe(200);
    const setJson: unknown = await setRes.json();
    expect(isRecord(setJson) && Array.isArray(setJson.overrides) ? setJson.overrides : []).toHaveLength(1);

    const runRes = await app.request('/api/chats/966500000001%40s.whatsapp.net/mcp-tools/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespacedName: 'salla-ksa__search_products', args: { query: 'قهوة' } }),
    });
    expect(runRes.status).toBe(200);
    const runJson: unknown = await runRes.json();
    expect(isRecord(runJson) && runJson.ok).toBe(true);

    // OAuth callback rejects invalid state without echoing user input.
    const cbRes = await app.request('/api/mcp/external/oauth/callback?state=<script>alert(1)</script>&code=abc');
    expect(cbRes.status).toBe(400);
    const cbHtml = await cbRes.text();
    expect(cbHtml).not.toContain('<script>');

    const delRes = await app.request(`/api/mcp/external/servers/${encodeURIComponent(serverId)}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    // /api/mcp-servers hub CRUD + Claude Desktop JSON import + PATCH + test.
    const hubSecret = ['zp', 'secret', '999'].join('_');
    const importRes = await app.request('/api/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        approvalPolicy: 'write_only',
        mcpServersJson: JSON.stringify({
          mcpServers: {
            zapier_hub: { url: 'https://mcp.zapier.com/api/v1/connect', headers: { Authorization: `Bearer ${hubSecret}` } },
          },
        }),
      }),
    });
    expect(importRes.status).toBe(201);
    const listRes = await app.request('/api/mcp-servers');
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(hubSecret);
    expect(listText).toContain('••••••••');
    const listJson: unknown = JSON.parse(listText);
    const zapRow = isRecord(listJson) && Array.isArray(listJson.servers) ? listJson.servers.find((s) => isRecord(s) && s.name === 'zapier_hub') : undefined;
    const zapId = isRecord(zapRow) && typeof zapRow.id === 'string' ? zapRow.id : '';
    expect(zapId).toBeTruthy();

    const testRes = await app.request(`/api/mcp-servers/${encodeURIComponent(zapId)}/test`, { method: 'POST' });
    expect(testRes.status).toBe(200);
    const testJson: unknown = await testRes.json();
    expect(isRecord(testJson) && Array.isArray(testJson.toolNames) ? testJson.toolNames : []).toContain('search_products');

    const patchRes = await app.request(`/api/mcp-servers/${encodeURIComponent(zapId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false, approvalPolicy: 'always_ask' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson: unknown = await patchRes.json();
    expect(isRecord(patchJson) && isRecord(patchJson.summary) ? patchJson.summary.approvalPolicy : '').toBe('always_ask');

    const hubDel = await app.request(`/api/mcp-servers/${encodeURIComponent(zapId)}`, { method: 'DELETE' });
    expect(hubDel.status).toBe(200);
    await manager.shutdown();
    db.close();
  });

  test('the OAuth callback page says when the connection is not up yet', async () => {
    const { app, manager, db } = makeTestApp(true);
    await manager.initialize();
    let next: 'connected' | 'error' = 'error';
    manager.completeOAuthCallback = async () => ({ serverId: 'mcp_1', serverName: 'docs', health: oauthHealth(next) });
    const pending = await (await app.request('/api/mcp/external/oauth/callback?state=s&code=c')).text();
    expect(pending).toContain('not up yet');
    next = 'connected';
    const active = await (await app.request('/api/mcp/external/oauth/callback?state=s&code=c')).text();
    expect(active).toContain('now active');
    await manager.shutdown();
    db.close();
  });
});
