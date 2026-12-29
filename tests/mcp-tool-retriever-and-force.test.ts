import { describe, expect, test } from 'bun:test';
import { toClaudeMessagesRequest } from '../src/ai/providers/claude-provider';
import { resolveGeminiProviderModels } from '../src/ai/providers/gemini-models';
import { toGeminiOptions } from '../src/ai/providers/gemini-provider';
import type { LlmGenerateOptions, LlmProvider } from '../src/ai/providers/llm-provider';
import { toOpenAiChatRequest } from '../src/ai/providers/openai-compatible-provider';
import type { DiscoveredMcpTool } from '../src/mcp/mcp-client-types';
import { classifyToolRisk } from '../src/mcp/mcp-discovery-helpers';
import { executeLlmToolLoop } from '../src/mcp/llm-tool-adapter';
import { DISCOVER_TOOLS_NAME, resolveMaxInjectedTools, selectTurnMcpToolsAndResources } from '../src/mcp/tool-retriever';

function makeTool(serverName: string, rawToolName: string, description: string): DiscoveredMcpTool {
  return {
    namespacedName: `${serverName}__${rawToolName}`,
    serverName,
    rawToolName,
    description,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    risk: 'readOnly',
    requiresHumanApproval: false,
    customerLaneScope: 'public_catalog',
  };
}

describe('Smart bilingual tool/resource retriever & forced tool choice', () => {
  test('selects Arabic-matched e-commerce tools + pinned tools and exposes discover_tools when pruned', () => {
    const tools: DiscoveredMcpTool[] = [
      makeTool('salla', 'get_order', 'Fetch order tracking status from Salla KSA'),
      makeTool('notion', 'search_pages', 'Search internal Notion wiki pages and FAQs'),
      makeTool('github', 'list_issues', 'List repository issues'),
      makeTool('linear', 'get_cycle', 'Get sprint cycle progress'),
      makeTool('shopify', 'check_inventory', 'Check product stock quantity'),
    ];
    const resources = [
      { serverName: 'notion', uri: 'notion://returns', name: 'Return Policy', description: 'سياسة الاسترجاع' },
      { serverName: 'salla', uri: 'connector://salla/overview', name: 'Salla Overview' },
    ];

    const res = selectTurnMcpToolsAndResources({
      queryText: 'فين الطلب بتاعي يا فندم؟',
      allTools: tools,
      allResources: resources,
      pinnedToolNames: ['notion__search_pages'],
      maxTools: 3,
      maxResources: 2,
    });

    const names = res.selectedTools.map((t) => t.namespacedName);
    expect(names).toContain('notion__search_pages');
    expect(names).toContain('salla__get_order');
    expect(names).toContain(DISCOVER_TOOLS_NAME);
    expect(res.prunedCount).toBeGreaterThan(0);
  });

  test('maps toolChoice=any to native wire formats across Gemini, OpenAI-compatible, and Claude', () => {
    const opts: LlmGenerateOptions = {
      tools: [{ name: 'salla__get_order', description: 'Get order', parameters: { type: 'object', properties: {} } }],
      toolChoice: { mode: 'any', allowedToolNames: ['salla__get_order'] },
    };

    const gemini = toGeminiOptions(opts);
    expect(gemini.toolConfig).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['salla__get_order'] },
    });

    const openai = toOpenAiChatRequest([{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }], opts, 'gpt-4o-mini');
    expect(openai.tool_choice).toEqual({ type: 'function', function: { name: 'salla__get_order' } });

    const claude = toClaudeMessagesRequest([{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }], opts, 'claude-3-7-sonnet-latest');
    expect(claude.tool_choice).toEqual({ type: 'tool', name: 'salla__get_order' });
  });

  test('forces toolChoice on iteration 1 and unlocks hidden tools via mcp__discover_tools', async () => {
    const seenToolChoices: Array<LlmGenerateOptions['toolChoice']> = [];
    const seenToolNames: string[][] = [];
    let callIdx = 0;

    const fakeProvider: LlmProvider = {
      id: 'fake',
      capabilities: {
        toolCalling: true, jsonSchema: true, multimodal: false, groundedSearch: false,
        thinking: false, audioTranscription: false, draftGeneration: false,
      },
      models: resolveGeminiProviderModels({}),
      fallbackChainFor: (m) => [m ?? 'fake-1'],
      thinkingLevelFor: () => undefined,
      setUnifiedModel: () => {},
      async generate(_messages, options) {
        callIdx += 1;
        seenToolChoices.push(options?.toolChoice);
        seenToolNames.push((options?.tools ?? []).map((t) => t.name));
        if (callIdx === 1) {
          return {
            text: '',
            toolCalls: [{ name: DISCOVER_TOOLS_NAME, args: { query: 'shopify inventory' } }],
          };
        }
        if (callIdx === 2) {
          return {
            text: '',
            toolCalls: [{ name: 'shopify__check_inventory', args: { query: 'sku-1' } }],
          };
        }
        return { text: 'Stock available: 5 units', toolCalls: [] };
      },
    };

    const result = await executeLlmToolLoop({
      provider: fakeProvider,
      mcpManager: {
        async callTool(name) {
          return { ok: true, content: [{ type: 'text', text: `called:${name}` }], durationMs: 2 };
        },
      },
      tools: [
        makeTool('salla', 'get_order', 'Get order'),
        {
          namespacedName: DISCOVER_TOOLS_NAME,
          serverName: 'mcp_meta',
          rawToolName: 'discover_tools',
          description: 'Discover hidden tools',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          risk: 'readOnly',
          requiresHumanApproval: false,
          customerLaneScope: 'public_catalog',
        },
      ],
      discoverableTools: [makeTool('shopify', 'check_inventory', 'Check product inventory stock')],
      forcedToolNames: ['salla__get_order'],
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'check stock' }] }],
      agentMode: 'autopilot',
    });

    expect(result.status).toBe('completed');
    expect(seenToolChoices[0]).toEqual({ mode: 'any', allowedToolNames: ['salla__get_order'] });
    expect(seenToolChoices[1]).toBeUndefined();
    expect(seenToolNames[1]).toContain('shopify__check_inventory');
  });

  test('clamps MCP_MAX_INJECTED_TOOLS and classifies read/write prefixes with approvalPolicy', () => {
    expect(resolveMaxInjectedTools({})).toBe(8);
    expect(resolveMaxInjectedTools({ MCP_MAX_INJECTED_TOOLS: '5' })).toBe(5);
    expect(resolveMaxInjectedTools({ MCP_MAX_INJECTED_TOOLS: '999' })).toBe(50);

    const writeOnlySrv = { name: 'zapier', transport: 'streamable-http' as const, approvalPolicy: 'write_only' as const };
    // A read-like name never lowers an unannotated tool below the server default (mutating).
    expect(classifyToolRisk(writeOnlySrv, 'inspect_zapier_actions')).toMatchObject({ risk: 'mutating', requiresHumanApproval: true });
    expect(classifyToolRisk(writeOnlySrv, 'get_or_create_customer')).toMatchObject({ risk: 'mutating', requiresHumanApproval: true });
    expect(classifyToolRisk(writeOnlySrv, 'find_order', { readOnlyHint: true })).toMatchObject({ risk: 'readOnly', requiresHumanApproval: false });
    expect(classifyToolRisk({ ...writeOnlySrv, defaultRisk: 'readOnly' as const }, 'find_order')).toMatchObject({ risk: 'readOnly', requiresHumanApproval: false });
    expect(classifyToolRisk({ ...writeOnlySrv, defaultRisk: 'readOnly' as const }, 'cancel_order')).toMatchObject({ risk: 'mutating', requiresHumanApproval: true });
    expect(classifyToolRisk(writeOnlySrv, 'cancel_order')).toMatchObject({ risk: 'mutating', requiresHumanApproval: true });

    const alwaysAskSrv = { name: 'zapier', transport: 'streamable-http' as const, approvalPolicy: 'always_ask' as const };
    expect(classifyToolRisk(alwaysAskSrv, 'get_customer', { readOnlyHint: true })).toMatchObject({ risk: 'readOnly', requiresHumanApproval: true });

    const autoSrv = { name: 'zapier', transport: 'streamable-http' as const, approvalPolicy: 'auto_approve' as const };
    // auto_approve never opts a write out by itself (FL-077); only an exact-tool override does.
    expect(classifyToolRisk(autoSrv, 'create_note')).toMatchObject({ risk: 'mutating', requiresHumanApproval: true });
    expect(classifyToolRisk({ ...autoSrv, tools: { create_note: { requiresHumanApproval: false } } }, 'create_note'))
      .toMatchObject({ risk: 'mutating', requiresHumanApproval: false });
    expect(classifyToolRisk(autoSrv, 'get_customer', { readOnlyHint: true })).toMatchObject({ risk: 'readOnly', requiresHumanApproval: false });
    expect(classifyToolRisk(autoSrv, 'delete_all', { destructiveHint: true })).toMatchObject({ risk: 'mutating', requiresHumanApproval: true });
  });
});
