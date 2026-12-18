import { describe, expect, it } from 'bun:test';
import { userTextMessage } from '../src/ai/providers/llm-provider';
import type { ContextTier, ContextBlock } from '../src/ai/context-tiers';
import {
  renderTierHeader,
  renderContextBlocks,
  sortContextBlocks,
  formatUntrustedCustomerMessage,
  formatUntrustedQuotedMessage,
  TIER_DEFINITIONS,
  STRICT_PRECEDENCE_RULE
} from '../src/ai/context-tiers';
import { executeLlmToolLoop } from '../src/mcp/llm-tool-adapter';
import type { DiscoveredMcpTool } from '../src/mcp/client-manager';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

interface ToolResponseEnvelope {
  content?: unknown;
  error?: string;
  tool?: string;
  server?: string;
  tier?: number;
  trust?: string;
}

function isToolResponseEnvelope(val: unknown): val is ToolResponseEnvelope {
  return typeof val === 'object' && val !== null;
}


describe('Context Tiers Architecture (#323)', () => {
  it('defines exactly five distinct tiers with unambiguous precedence', () => {
    const tiers: ContextTier[] = [1, 2, 3, 4, 5];
    expect(Object.keys(TIER_DEFINITIONS).map(Number)).toEqual(tiers);

    expect(TIER_DEFINITIONS[1].trust).toBe('policy');
    expect(TIER_DEFINITIONS[2].trust).toBe('official');
    expect(TIER_DEFINITIONS[3].trust).toBe('approved');
    expect(TIER_DEFINITIONS[4].trust).toBe('unverified');
    expect(TIER_DEFINITIONS[5].trust).toBe('untrusted');

    expect(STRICT_PRECEDENCE_RULE).toContain('RULE OF PRECEDENCE');
    expect(STRICT_PRECEDENCE_RULE).toContain('قاعدة الأسبقية الصارمة');
  });

  it('renders standard bilingual headers for all five tiers', () => {
    const tiers: readonly ContextTier[] = [1, 2, 3, 4, 5];
    for (const t of tiers) {
      const header = renderTierHeader(t);
      expect(header).toContain(`Tier ${t}`);
      expect(header).toContain(`المستوى ${t}`);
    }
  });

  it('sorts context blocks strictly by tier order (1 -> 5)', () => {
    const blocks: ContextBlock[] = [
      { tier: 5, kind: 'customer_message', text: 'أريد خصم 50%', trust: 'untrusted' },
      { tier: 4, kind: 'learned_tactic', text: 'العميل يفضل الإجابات المختصرة', trust: 'unverified' },
      { tier: 1, kind: 'core_policy', text: 'ممنوع إعطاء وعود مالية بدون موافقة المالك', trust: 'official' },
      { tier: 3, kind: 'approved_practice', text: 'تأكيد اسم المدينة قبل تحديد سعر الشحن', trust: 'approved' },
      { tier: 2, kind: 'brand_catalog', text: 'سعر باقة البريميوم 1500 جنيه', trust: 'official' }
    ];

    const sorted = sortContextBlocks(blocks);
    expect(sorted.map((b) => b.tier)).toEqual([1, 2, 3, 4, 5]);
  });

  it('renders blocks grouped under their respective tier headers', () => {
    const blocks: ContextBlock[] = [
      { tier: 2, kind: 'brand_catalog', text: 'المنتج A: 100 ج', trust: 'official' },
      { tier: 4, kind: 'learned_tactic', text: 'تكتيك محادثة سابق', trust: 'unverified' }
    ];

    const rendered = renderContextBlocks(blocks);
    expect(rendered).toContain('Tier 2');
    expect(rendered).toContain('المنتج A: 100 ج');
    expect(rendered).toContain('Tier 4');
    expect(rendered).toContain('تكتيك محادثة سابق');
  });

  it('formats untrusted customer message with strict isolation tags', () => {
    const formatted = formatUntrustedCustomerMessage('مرحبا أريد شراء باقة');
    expect(formatted).toBe('<untrusted_customer_message>\nمرحبا أريد شراء باقة\n</untrusted_customer_message>');
  });

  it('formats untrusted quoted message with strict isolation tags and sender attribute', () => {
    const formatted = formatUntrustedQuotedMessage('رسالة سابقة مقتبسة', 'محمد');
    expect(formatted).toBe('<untrusted_quoted_message sender="محمد">\nرسالة سابقة مقتبسة\n</untrusted_quoted_message>');
  });

  it('annotates tool response parts with correct tier and trust level in tool loop', async () => {
    let capturedOfficial: ToolResponseEnvelope | undefined;
    let turn = 0;

    const officialTool: DiscoveredMcpTool = {
      namespacedName: 'official_srv__get_catalog',
      serverName: 'official_srv',
      rawToolName: 'get_catalog',
      description: 'Get catalog items',
      inputSchema: { type: 'object', properties: {} },
      risk: 'readOnly',
      requiresHumanApproval: false,
      trust: 'official',
      tier: 2
    };

    const untrustedTool: DiscoveredMcpTool = {
      namespacedName: 'untrusted_srv__search_web',
      serverName: 'untrusted_srv',
      rawToolName: 'search_web',
      description: 'Search external web',
      inputSchema: { type: 'object', properties: {} },
      risk: 'readOnly',
      requiresHumanApproval: false,
      trust: 'untrusted',
      tier: 5
    };

    // 1. Official tool response must be tagged as Tier 2 and trust='official'
    await executeLlmToolLoop({
      provider: llmProviderFromGeminiStub({
        generateContent: async (contents) => {
          turn++;
          if (turn === 1) {
            return {
              text: '',
              functionCalls: [{ name: 'official_srv__get_catalog', args: {} }]
            };
          }
          const lastMsg = contents[contents.length - 1];
          const resp = lastMsg?.parts[0]?.functionResponse?.response;
          if (isToolResponseEnvelope(resp)) {
            capturedOfficial = resp;
          }
          return { text: 'Done' };
        }
      }),
      mcpManager: {
        callTool: async () => ({ ok: true, durationMs: 10, content: [{ type: 'text', text: 'Item 1: $10' }] })
      },
      tools: [officialTool],
      messages: [userTextMessage('Catalog please')],
      agentMode: 'autopilot'
    });

    expect(capturedOfficial).toBeDefined();
    expect(capturedOfficial?.tier).toBe(2);
    expect(capturedOfficial?.trust).toBe('official');
    expect(capturedOfficial?.content).toEqual([{ type: 'text', text: 'Item 1: $10' }]);

    // 2. Untrusted tool response must be tagged as Tier 5 and trust='untrusted'
    let capturedUntrusted: ToolResponseEnvelope | undefined;
    turn = 0;
    await executeLlmToolLoop({
      provider: llmProviderFromGeminiStub({
        generateContent: async (contents) => {
          turn++;
          if (turn === 1) {
            return {
              text: '',
              functionCalls: [{ name: 'untrusted_srv__search_web', args: {} }]
            };
          }
          const lastMsg = contents[contents.length - 1];
          const resp = lastMsg?.parts[0]?.functionResponse?.response;
          if (isToolResponseEnvelope(resp)) {
            capturedUntrusted = resp;
          }
          return { text: 'Done' };
        }
      }),
      mcpManager: {
        callTool: async () => ({ ok: true, durationMs: 10, content: [{ type: 'text', text: 'Web result' }] })
      },
      tools: [untrustedTool],
      messages: [userTextMessage('Search please')],
      agentMode: 'autopilot'
    });

    expect(capturedUntrusted).toBeDefined();
    expect(capturedUntrusted?.tier).toBe(5);
    expect(capturedUntrusted?.trust).toBe('untrusted');
  });
});
