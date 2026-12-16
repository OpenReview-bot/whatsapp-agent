import { describe, expect, test } from 'bun:test';
import { createCapabilities } from '../src/agent/capabilities-api';
import { registerOperationalHarnessTools } from '../src/agent/harness-tools';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import type { GeminiClient } from '../src/ai/gemini-client';

describe('Agentic Harness ToolRegistry', () => {
  test('registers Sales Agent and Offer-Lab tools by default', () => {
    const caps = createCapabilities(':memory:');
    try {
      const names = caps.registry.list('default').map((t) => t.name);
      expect(names).toContain('sales.catalog_search');
      expect(names).toContain('sales.calculate_offer');
      expect(names).toContain('sales.log_deal_stage');
      expect(names).toContain('sales.schedule_followup');
      expect(names).toContain('offer_lab.analyze_unit_economics');
      expect(names).toContain('offer_lab.simulate_buyer_panel');
    } finally {
      caps.close();
    }
  });

  test('executes Offer-Lab, Funnel, and Sticker Studio harness tools', async () => {
    const caps = createCapabilities(':memory:');
    const stickersSent: Array<{ chatId: string; bytes: number }> = [];
    let funnelCalled = false;

    registerOperationalHarnessTools(caps.registry, 'default', {
      funnelEngine: {
        dispatch: async (req) => {
          funnelCalled = true;
          return {
            traceId: 'trace-1',
            method: req.method,
            mode: 'ALL_SETTLED',
            startedAt: new Date().toISOString(),
            totalDurationMs: 1,
            success: true,
            quorumMet: true,
            successfulCount: 0,
            failedCount: 0,
            results: [],
            errors: [],
          };
        },
      },
      sendSticker: async (chatId, bytes) => {
        stickersSent.push({ chatId, bytes: bytes.byteLength });
      },
    });

    try {
      const names = caps.registry.list('default').map((t) => t.name);
      expect(names).toContain('funnel.scatter_gather');
      expect(names).toContain('whatsapp.send_sticker');

      const econ = await caps.registry.run({
        brandId: 'default',
        toolName: 'offer_lab.analyze_unit_economics',
        workflowId: 'wf-harness-1',
        idempotencyKey: 'econ-1',
        input: { business: 'Tea', unit: 'cup', price: 10, planPerDay: 10 },
      });
      expect(econ.status).toBe('confirmed');

      const funnel = await caps.registry.run({
        brandId: 'default',
        toolName: 'funnel.scatter_gather',
        workflowId: 'wf-harness-1',
        idempotencyKey: 'funnel-1',
        input: { method: 'WEBHOOK_FANOUT' },
      });
      expect(funnel.status).toBe('confirmed');
      expect(funnelCalled).toBe(true);

      const sticker = await caps.registry.run({
        brandId: 'default',
        toolName: 'whatsapp.send_sticker',
        workflowId: 'wf-harness-1',
        idempotencyKey: 'sticker-1',
        input: { chatId: '201000000000@s.whatsapp.net', stickerBase64: Buffer.from('RIFFWEBP').toString('base64') },
      });
      expect(sticker.status).toBe('confirmed');
      expect(stickersSent).toEqual([{ chatId: '201000000000@s.whatsapp.net', bytes: 8 }]);
    } finally {
      caps.close();
    }
  });

  test('ModeratorAgent exposes ToolRegistry tools to the LLM and executes function calls with permission gating', async () => {
    const caps = createCapabilities(':memory:');
    registerOperationalHarnessTools(caps.registry, 'default', {
      sendSticker: async () => undefined,
    });
    const memory = new MemoryStore({ dbPath: ':memory:' });
    const declaredTools: string[] = [];
    let turn = 0;
    const mockGemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async (_contents, options) => {
        if (options?.functionDeclarations) {
          for (const decl of options.functionDeclarations) declaredTools.push(decl.name);
        }
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            functionCalls: [
              {
                name: 'sales.catalog_search',
                args: { query: 'tea' },
              },
            ],
          };
        }
        return {
          text: JSON.stringify({
            action: 'reply',
            intent: 'general_faq',
            replyText: 'Catalog search completed for tea.',
            reasoning: 'Searched via sales catalog tool',
            confidence: 0.95,
            simulatedDelayMs: 500,
          }),
        };
      },
    };

    try {
      const moderator = new ModeratorAgent(mockGemini, memory, {
        toolRegistry: caps.registry,
        brandId: 'default',
        contextFoldEngine: undefined,
      });
      const incomingMsg = {
        id: 'msg-harness-1',
        chatId: '201000000001@s.whatsapp.net',
        sender: '201000000001@s.whatsapp.net',
        text: 'Do you sell tea?',
        timestamp: Date.now(),
        fromMe: false,
        isFromMe: false,
        isGroup: false,
        type: 'text' as const,
        mediaType: 'text' as const,
      };
      memory.addMessage(incomingMsg);
      memory.setChatMode(incomingMsg.chatId, 'autopilot');
      const result = await moderator.processInboundMessage(incomingMsg, { dryRun: true });

      // #439: internal Offer-Lab reads stay out of the customer-lane manifest;
      // public-catalog reads and approval-gated writes are still declared.
      expect(declaredTools).not.toContain('offer_lab.analyze_unit_economics');
      expect(declaredTools).toContain('sales.catalog_search');
      expect(declaredTools).toContain('whatsapp.send_sticker');
      expect(result.decision.action).toBe('reply');
      expect(result.decision.replyText).toContain('Catalog search completed');
      expect((result.decision.externalToolCalls ?? []).filter((t) => t.decision === 'execute').map((t) => t.namespacedName)).toContain('sales.catalog_search');
      expect(turn).toBe(2);
    } finally {
      caps.close();
      memory.close();
    }
  });
});
