import { describe, expect, test } from 'bun:test';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager, type McpClientLike } from '../src/mcp/client-manager';

const fakeTransport = (): Transport => ({ async start() {}, async send() {}, async close() {} });
const server = { name: 'docs', transport: 'streamable-http' as const, url: 'https://mcp.example.com/mcp' };

/** A client factory whose first connect waits for release(); later connects finish at once. */
function gatedClients() {
  const { promise: firstGate, resolve: release } = Promise.withResolvers<void>();
  let made = 0;
  let closes = 0;
  const factory = (): McpClientLike => {
    made += 1;
    const gated = made === 1;
    return {
      async connect() { if (gated) await firstGate; },
      async listTools() { return { tools: [{ name: 'search_docs', annotations: { readOnlyHint: true } }] }; },
      async callTool() { return { content: [] }; },
      async close() { closes += 1; },
    };
  };
  return { factory, release, made: () => made, closes: () => closes };
}

const status = (manager: McpClientManager) => manager.getHealthReport().find((h) => h.name === 'docs')?.status;
const managerWith = (factory: () => McpClientLike) =>
  new McpClientManager({ config: { servers: [server] }, clientFactory: factory, transportFactory: fakeTransport, keepAliveIntervalMs: 0 });

describe('a disconnect during an in-flight connect wins', () => {
  test('the late connect does not republish tools or mark the server connected', async () => {
    const gate = gatedClients();
    const manager = managerWith(gate.factory);
    const init = manager.initialize();
    await Bun.sleep(5);
    expect(await manager.disconnectServer('docs')).toBe(true);
    gate.release();
    await init;
    expect(manager.listAvailableTools()).toEqual([]);
    expect(status(manager)).toBe('disconnected');
    expect(gate.closes()).toBeGreaterThan(0);
    await manager.shutdown();
  });

  test('a reconnect after that disconnect starts a fresh attempt instead of joining the dead one', async () => {
    const gate = gatedClients();
    const manager = managerWith(gate.factory);
    const init = manager.initialize();
    await Bun.sleep(5);
    const reconnect = manager.reconnectServer('docs');
    gate.release();
    await Promise.all([init, reconnect]);
    expect(gate.made()).toBe(2);
    expect(status(manager)).toBe('connected');
    expect(manager.listAvailableTools().map((t) => t.namespacedName)).toEqual(['docs__search_docs']);
    await manager.shutdown();
  });

  test('shutdown during a pending connect keeps the server down', async () => {
    const gate = gatedClients();
    const manager = managerWith(gate.factory);
    const init = manager.initialize();
    await Bun.sleep(5);
    await manager.shutdown();
    gate.release();
    await init;
    expect(status(manager)).toBe('disconnected');
    expect(manager.listAvailableTools()).toEqual([]);
  });
});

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
