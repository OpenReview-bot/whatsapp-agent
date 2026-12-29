import { describe, expect, test } from 'bun:test';
import { resolveGeminiProviderModels } from '../src/ai/providers/gemini-models';
import type { LlmProvider } from '../src/ai/providers/llm-provider';
import type { DiscoveredMcpTool, McpToolCallResult } from '../src/mcp/mcp-client-types';
import { executeLlmToolLoop } from '../src/mcp/llm-tool-adapter';

const lookup: DiscoveredMcpTool = {
  namespacedName: 'salla__get_order', serverName: 'salla', rawToolName: 'get_order', description: 'Get order',
  inputSchema: { type: 'object', properties: {} }, risk: 'readOnly', requiresHumanApproval: false, customerLaneScope: 'public_catalog',
};

function providerThatFailsAfterTheCall(): LlmProvider {
  let calls = 0;
  return {
    id: 'fake',
    capabilities: {
      toolCalling: true, jsonSchema: true, multimodal: false, groundedSearch: false,
      thinking: false, audioTranscription: false, draftGeneration: false,
    },
    models: resolveGeminiProviderModels({}),
    fallbackChainFor: (m) => [m ?? 'fake-1'],
    thinkingLevelFor: () => undefined,
    setUnifiedModel: () => {},
    async generate() {
      calls += 1;
      if (calls === 1) return { text: '', toolCalls: [{ name: 'salla__get_order', args: {} }] };
      throw new Error('provider down');
    },
  };
}

async function run(result: McpToolCallResult): Promise<string[]> {
  const dispatched: string[] = [];
  await executeLlmToolLoop({
    provider: providerThatFailsAfterTheCall(),
    mcpManager: { async callTool() { return result; } },
    tools: [lookup],
    forcedToolNames: ['salla__get_order'],
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'order?' }] }],
    agentMode: 'autopilot',
    onToolDispatched: (name) => dispatched.push(name),
  }).catch(() => undefined);
  return dispatched;
}

describe('a once override is used up when its tool runs', () => {
  test('a call that reached the server is reported before the next model call can fail', async () => {
    expect(await run({ ok: true, content: [], durationMs: 1 })).toEqual(['salla__get_order']);
  });

  test('a timeout may have run, so it still counts', async () => {
    expect(await run({ ok: false, content: null, error: 'timed out', durationMs: 20_000 })).toEqual(['salla__get_order']);
  });

  test('a call refused before dispatch does not use the override', async () => {
    expect(await run({ ok: false, dispatched: false, content: null, error: 'not connected', durationMs: 0 })).toEqual([]);
  });
});
