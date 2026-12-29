import { describe, expect, test } from 'bun:test';
import { buildReadResourceTool, listAllResources, toolApprovalRequired } from '../src/mcp/mcp-discovery-helpers';
import type { McpClientLike, McpServerConfig } from '../src/mcp/mcp-client-types';

const server = (extra: Partial<McpServerConfig> = {}): McpServerConfig => ({ name: 'docs', transport: 'streamable-http', ...extra });

describe('synthetic read_resource follows the server approval policy', () => {
  test('always_ask holds a resource read with no tool override', () => {
    const tool = buildReadResourceTool(server({ approvalPolicy: 'always_ask' }), []);
    expect(tool.requiresHumanApproval).toBe(true);
    expect(tool.synthetic).toBe(true);
    expect(toolApprovalRequired(server({ approvalPolicy: 'always_ask' }), 'read_resource', 'readOnly')).toBe(true);
  });

  test('an exact override still decides, and write_only lets reads through', () => {
    const opted = server({ approvalPolicy: 'always_ask', tools: { read_resource: { requiresHumanApproval: false } } });
    expect(buildReadResourceTool(opted, []).requiresHumanApproval).toBe(false);
    expect(buildReadResourceTool(server(), []).requiresHumanApproval).toBe(false);
  });
});

describe('resource discovery survives a missing template listing', () => {
  const methodNotFound = Object.assign(new Error('Method not found'), { code: -32601 });
  const baseClient: McpClientLike = {
    async connect() {},
    async listTools() { return { tools: [] }; },
    async callTool() { return { content: [] }; },
    async close() {},
  };

  test('Method Not Found on templates keeps the static resources', async () => {
    const client: McpClientLike = {
      ...baseClient,
      listResources: async () => ({ resources: [{ uri: 'doc://one', name: 'one' }] }),
      listResourceTemplates: async () => { throw methodNotFound; },
    };
    const found = await listAllResources(client, server());
    expect(found.map((r) => r.uri)).toEqual(['doc://one']);
  });

  test('any other template failure still surfaces', async () => {
    const client: McpClientLike = {
      ...baseClient,
      listResources: async () => ({ resources: [] }),
      listResourceTemplates: async () => { throw new Error('boom'); },
    };
    const outcome = await listAllResources(client, server()).then(() => 'resolved', (error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome instanceof Error ? outcome.message : '').toBe('boom');
  });
});
