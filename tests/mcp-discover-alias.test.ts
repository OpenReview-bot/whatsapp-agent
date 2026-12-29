import { describe, expect, test } from 'bun:test';
import { resolveGeminiProviderModels } from '../src/ai/providers/gemini-models';
import type { LlmMessage, LlmProvider } from '../src/ai/providers/llm-provider';
import type { DiscoveredMcpTool } from '../src/mcp/mcp-client-types';
import { executeLlmToolLoop } from '../src/mcp/llm-tool-adapter';
import { DISCOVER_TOOLS_NAME } from '../src/mcp/tool-retriever';

const hidden: DiscoveredMcpTool = {
  namespacedName: 'shopify__check_inventory', serverName: 'shopify', rawToolName: 'check_inventory',
  description: 'Check product inventory stock', inputSchema: { type: 'object', properties: {} },
  risk: 'readOnly', requiresHumanApproval: false,
};
const discover: DiscoveredMcpTool = {
  namespacedName: DISCOVER_TOOLS_NAME, serverName: 'mcp_meta', rawToolName: 'discover_tools',
  description: 'Discover hidden tools', inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  risk: 'readOnly', requiresHumanApproval: false, customerLaneScope: 'public_catalog',
};

describe('the discovery result answers the name the model called', () => {
  test('the mcp__discover_tools alias gets a result under that alias', async () => {
    const seen: LlmMessage[][] = [];
    const provider: LlmProvider = {
      id: 'fake',
      capabilities: {
        toolCalling: true, jsonSchema: true, multimodal: false, groundedSearch: false,
        thinking: false, audioTranscription: false, draftGeneration: false,
      },
      models: resolveGeminiProviderModels({}),
      fallbackChainFor: (m) => [m ?? 'fake-1'],
      thinkingLevelFor: () => undefined,
      setUnifiedModel: () => {},
      async generate(messages) {
        seen.push(messages.map((m) => ({ role: m.role, parts: [...m.parts] })));
        return seen.length === 1
          ? { text: '', toolCalls: [{ name: 'mcp__discover_tools', args: { query: 'inventory stock' } }] }
          : { text: 'done', toolCalls: [] };
      },
    };
    const result = await executeLlmToolLoop({
      provider,
      mcpManager: { async callTool() { return { ok: true, content: [], durationMs: 1 }; } },
      tools: [discover],
      discoverableTools: [hidden],
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'check stock' }] }],
      agentMode: 'autopilot',
    });
    expect(result.status).toBe('completed');
    const results = (seen[1] ?? []).flatMap((m) => m.parts).filter((p) => p.type === 'toolResult');
    expect(results.map((p) => ('name' in p ? p.name : ''))).toEqual(['mcp__discover_tools']);
  });

  test('a discovery call after the pool is empty gets an empty local answer', async () => {
    const seen: LlmMessage[][] = [];
    let externalCalls = 0;
    const provider: LlmProvider = {
      id: 'fake',
      capabilities: {
        toolCalling: true, jsonSchema: true, multimodal: false, groundedSearch: false,
        thinking: false, audioTranscription: false, draftGeneration: false,
      },
      models: resolveGeminiProviderModels({}),
      fallbackChainFor: (m) => [m ?? 'fake-1'],
      thinkingLevelFor: () => undefined,
      setUnifiedModel: () => {},
      async generate(messages) {
        seen.push(messages.map((m) => ({ role: m.role, parts: [...m.parts] })));
        return seen.length === 1
          ? { text: '', toolCalls: [{ name: DISCOVER_TOOLS_NAME, args: { query: 'anything' } }] }
          : { text: 'done', toolCalls: [] };
      },
    };
    await executeLlmToolLoop({
      provider,
      mcpManager: { async callTool() { externalCalls += 1; return { ok: true, content: [], durationMs: 1 }; } },
      tools: [discover],
      discoverableTools: [],
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      agentMode: 'autopilot',
    });
    expect(externalCalls).toBe(0);
    const results = (seen[1] ?? []).flatMap((m) => m.parts).filter((p) => p.type === 'toolResult');
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results[0])).toContain('"remainingHiddenCount":0');
  });
});
