import { describe, expect, test } from 'bun:test';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager, type McpClientLike } from '../src/mcp/client-manager';

const fakeTransport = (): Transport => ({ async start() {}, async send() {}, async close() {} });

describe('a disconnect during an in-flight connect wins', () => {
  test('the late connect does not republish tools or mark the server connected', async () => {
    const { promise: connectGate, resolve: releaseConnect } = Promise.withResolvers<void>();
    let closes = 0;
    const clientFactory = (): McpClientLike => ({
      async connect() { await connectGate; },
      async listTools() { return { tools: [{ name: 'search_docs', annotations: { readOnlyHint: true } }] }; },
      async callTool() { return { content: [] }; },
      async close() { closes += 1; },
    });
    const manager = new McpClientManager({
      config: { servers: [{ name: 'docs', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' }] },
      clientFactory,
      transportFactory: fakeTransport,
      keepAliveIntervalMs: 0,
    });
    const init = manager.initialize();
    await Bun.sleep(5);
    expect(await manager.disconnectServer('docs')).toBe(true);
    releaseConnect();
    await init;
    expect(manager.listAvailableTools()).toEqual([]);
    expect(manager.getHealthReport().find((h) => h.name === 'docs')?.status).toBe('disconnected');
    expect(closes).toBeGreaterThan(0);
    await manager.shutdown();
  });
});
