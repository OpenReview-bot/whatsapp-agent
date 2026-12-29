import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager, type McpClientLike } from '../src/mcp/client-manager';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';
import type { McpServerConfig } from '../src/mcp/mcp-client-types';

const fakeTransport = (): Transport => ({ async start() {}, async send() {}, async close() {} });

describe('an expired persisted HTTP session', () => {
  test('is forgotten and the connection initializes fresh', async () => {
    const store = new McpConnectionStore(new Database(':memory:'), resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'c'.repeat(64) } }));
    const saved = store.upsertConnection({ name: 'docs', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' });
    store.updateSessionResume(saved.id, 'expired-session');
    const sessionsSeen: (string | undefined)[] = [];
    const clientFactory = (server: McpServerConfig): McpClientLike => ({
      async connect() {
        sessionsSeen.push(server.sessionId);
        if (server.sessionId) throw new StreamableHTTPError(404, 'Session not found');
      },
      async listTools() { return { tools: [{ name: 'search_docs', annotations: { readOnlyHint: true } }] }; },
      async callTool() { return { content: [] }; },
      async close() {},
    });
    const manager = new McpClientManager({ store, config: { servers: [] }, clientFactory, transportFactory: fakeTransport, keepAliveIntervalMs: 0 });
    await manager.initialize();
    expect(sessionsSeen).toEqual(['expired-session', undefined]);
    expect(manager.getHealthReport().find((h) => h.name === 'docs')?.status).toBe('connected');
    expect(store.getConnection(saved.id)?.sessionId).toBeUndefined();
    await manager.shutdown();
  });
});
