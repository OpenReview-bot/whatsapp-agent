import { describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { McpClientManager } from '../src/mcp/client-manager';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #200 review: approving a draft that carries a side-effecting tool call must run that tool once, even
// when the approval is sent twice at the same moment (a double click, or a retry of a slow request).
describe('a draft approval runs its tool once', () => {
  test('two approvals arriving together execute the tool a single time', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const chatId = '201000000001@s.whatsapp.net';
    memoryStore.setChatMode(chatId, 'copilot');
    memoryStore.saveDraft({
      id: 'draft_tool_once',
      chatId,
      incomingMessageId: 'msg-1',
      incomingText: 'Mark deal d-42 as won',
      proposedReply: 'Deal d-42 is now marked as Closed Won!',
      reasoning: 'test',
      confidence: 0.9,
      status: 'pending',
      createdAt: Date.now(),
      toolCall: {
        namespacedName: 'crm__update_deal',
        serverName: 'crm',
        toolName: 'update_deal',
        args: { dealId: 'd-42', stage: 'won' },
        risk: 'mutating'
      }
    });

    let toolCalls = 0;
    const mcpClientManager = new McpClientManager({ configPath: '/tmp/no-mcp-clients-for-approval-test.json' });
    mcpClientManager.callTool = async (_namespacedName: string, _args?: Record<string, unknown>) => {
      toolCalls += 1;
      // Slow enough that a second approval is certain to arrive while this one is running.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { ok: true, content: [{ ok: true }], durationMs: 50 };
    };
    const whatsappClient = new WhatsAppSocketClient();
    const sent: string[] = [];
    whatsappClient.sendMessage = async (_chatId: string, text: string) => {
      sent.push(text);
      return { messageId: 'wa-msg-1' };
    };
    whatsappClient.getState = () => ({ state: 'connected', updatedAt: Date.now() });

    const app = createApiServer({
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore, {}),
      sse: new SSEBroadcaster(),
      mcpClientManager,
      whatsappClient
    });

    const approve = () => app.request('/api/drafts/draft_tool_once/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const [first, second] = await Promise.all([approve(), approve()]);
    const statuses = [first.status, second.status].toSorted((a, b) => a - b);

    expect(toolCalls).toBe(1);
    expect(sent).toHaveLength(1);
    expect(statuses).toEqual([200, 409]);

    memoryStore.close();
  });
});
