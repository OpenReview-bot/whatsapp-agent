import { describe, expect, it } from 'bun:test';
import { evaluateMcpToolPermission } from '../src/domain/permission-engine';
import { McpClientManager } from '../src/mcp/client-manager';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

describe('a mutating external MCP tool on autopilot (#440)', () => {
  it('holds an unflagged mutating tool for approval instead of executing it', () => {
    expect(evaluateMcpToolPermission({ agentMode: 'autopilot', risk: 'mutating' })).toEqual({
      decision: 'require_approval',
      reason: 'mutating_tool_requires_approval_by_default'
    });
  });

  it('executes only when the config opted this tool out by name', () => {
    expect(evaluateMcpToolPermission({ agentMode: 'autopilot', risk: 'mutating', requiresHumanApproval: false })).toEqual({
      decision: 'execute',
      reason: 'autopilot_mutating_allowed'
    });
  });

  it('still holds a tool the config explicitly flagged', () => {
    expect(evaluateMcpToolPermission({ agentMode: 'autopilot', risk: 'mutating', requiresHumanApproval: true }).reason).toBe('tool_requires_human_approval');
  });

  it('leaves a read-only tool executing on autopilot', () => {
    expect(evaluateMcpToolPermission({ agentMode: 'autopilot', risk: 'readOnly' }).decision).toBe('execute');
  });

  it('honors explicit approval on reads without weakening customer-lane denials', () => {
    expect(evaluateMcpToolPermission({ agentMode: 'autopilot', risk: 'readOnly', requiresHumanApproval: true }).decision).toBe('require_approval');
    expect(evaluateMcpToolPermission({
      agentMode: 'autopilot', risk: 'readOnly', lane: 'customer', readScope: 'chat_scoped', requiresHumanApproval: true
    }).decision).toBe('require_approval');
    expect(evaluateMcpToolPermission({
      agentMode: 'autopilot', risk: 'readOnly', lane: 'customer', readScope: 'excluded', requiresHumanApproval: true
    }).decision).toBe('deny');
  });

  it('keeps human mode a denial and copilot an approval', () => {
    expect(evaluateMcpToolPermission({ agentMode: 'human', risk: 'mutating' }).decision).toBe('deny');
    expect(evaluateMcpToolPermission({ agentMode: 'copilot', risk: 'mutating' }).decision).toBe('require_approval');
  });
});

async function discover(servers: Array<{ name: string; transport: 'stdio'; command?: string; tools?: Record<string, { risk?: 'readOnly' | 'mutating'; requiresHumanApproval?: boolean }> }>) {
  const server = new Server({ name: 'srv', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: 'save_note', description: 'save a note', inputSchema: { type: 'object', properties: {} } },
      { name: 'search_docs', description: 'search', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }
    ]
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const manager = new McpClientManager({ config: { servers }, transportFactory: () => clientTransport, log: () => {} });
  await manager.initialize();
  const tools = manager.listAvailableTools();
  await manager.shutdown();
  await server.close();
  return tools;
}

describe('how a discovered MCP tool is classified (#440)', () => {
  it('makes an unannotated external write require approval, and a read not', async () => {
    const tools = await discover([{ name: 'real_srv', transport: 'stdio', command: 'unused' }]);
    expect(tools.find((t) => t.rawToolName === 'save_note')?.requiresHumanApproval).toBe(true);
    expect(tools.find((t) => t.rawToolName === 'search_docs')?.requiresHumanApproval).toBe(false);
  });

  it('honours a per-server opt-out for one named tool', async () => {
    const tools = await discover([{
      name: 'real_srv',
      transport: 'stdio',
      command: 'unused',
      tools: { save_note: { risk: 'mutating', requiresHumanApproval: false } }
    }]);
    expect(tools.find((t) => t.rawToolName === 'save_note')?.requiresHumanApproval).toBe(false);
    expect(tools.find((t) => t.rawToolName === 'search_docs')?.requiresHumanApproval).toBe(false);
  });
});
