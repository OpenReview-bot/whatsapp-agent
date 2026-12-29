import { describe, expect, test } from 'bun:test';
import { buildReadResourceTool, toolApprovalRequired } from '../src/mcp/mcp-discovery-helpers';
import type { McpServerConfig } from '../src/mcp/mcp-client-types';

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
