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

const managerWith = (factory: () => McpClientLike) =>
  new McpClientManager({ config: { servers: [{ name: 'docs', transport: 'streamable-http' as const, url: 'https://mcp.example.com/mcp' }] }, clientFactory: factory, transportFactory: fakeTransport, keepAliveIntervalMs: 0 });

describe('a tool-policy change wins over a refresh in flight', () => {
  test('the refresh that started under the old policy does not publish its approval flags', async () => {
    let gateResources: Promise<void> | undefined;
    const factory = (): McpClientLike => ({
      async connect() {},
      async listTools() { return { tools: [{ name: 'create_note' }] }; },
      async listResources() {
        const gate = gateResources;
        gateResources = undefined;
        if (gate) await gate;
        return { resources: [] };
      },
      async callTool() { return { content: [] }; },
      async close() {},
    });
    const manager = managerWith(factory);
    await manager.initialize();
    await manager.updateToolPolicy('docs', 'create_note', { requiresHumanApproval: false });
    const { promise, resolve } = Promise.withResolvers<void>();
    gateResources = promise;
    const refresh = manager.refreshServer('docs');
    await Bun.sleep(5);
    await manager.updateToolPolicy('docs', 'create_note', { requiresHumanApproval: true });
    resolve();
    await refresh;
    expect(manager.getTool('docs__create_note')?.requiresHumanApproval).toBe(true);
    await manager.shutdown();
  });
});
