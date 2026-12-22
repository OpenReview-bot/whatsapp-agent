import { describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { runtimeAttachAllowedTools } from '../src/server/runtime-attach';
import { SendIntentService } from '../src/domain/send-intent-service';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #200: the attach credential gains send and draft only when the owner opted into writes, and every
// send still goes through the owner's own delivery ledger with the caller's stable mutation id.
const CHAT = '201000000200@s.whatsapp.net';

async function connect(write: boolean, sent: string[]) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
    whatsappClient: new WhatsAppSocketClient(),
    sendIntents: new SendIntentService({
      memoryStore: memory,
      sendText: async (_chatId, text) => {
        sent.push(text);
        return { messageId: `native-${sent.length}` };
      },
    }),
    readOnly: !write,
    allowedTools: runtimeAttachAllowedTools(write),
  });
  const mcp = new Client({ name: 'attach-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

async function call(mcp: Client, name: string, args: Record<string, unknown>) {
  const response = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  const item = response.content[0];
  return { isError: response.isError === true, text: item?.type === 'text' ? item.text : '' };
}

describe('attach write grant (#200)', () => {
  it('refuses a send and does not even list the tool when the owner did not opt in', async () => {
    const sent: string[] = [];
    const mcp = await connect(false, sent);

    const tools = await mcp.listTools();
    expect(tools.tools.map((tool) => tool.name)).not.toContain('whatsapp_send_message');

    const result = await call(mcp, 'whatsapp_send_message', { chatId: CHAT, text: 'hello' });
    expect(result.isError).toBe(true);
    // #206: a tool outside the grant is denied exactly like a name that does not exist.
    expect(result.text).toBe('Unknown tool: whatsapp_send_message');
    expect((await call(mcp, 'whatsapp_no_such_tool', {})).text).toBe('Unknown tool: whatsapp_no_such_tool');
    expect(sent).toEqual([]);
  });

  it('sends through the owner delivery when the owner opted in', async () => {
    const sent: string[] = [];
    const mcp = await connect(true, sent);

    const tools = await mcp.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain('whatsapp_send_message');
    expect(tools.tools.map((tool) => tool.name)).toContain('whatsapp_approve_draft');

    const result = await call(mcp, 'whatsapp_send_message', { chatId: CHAT, text: 'الباقة بـ 5000 جنيه', mutationId: 'attach-turn-1' });
    expect(result.isError).toBe(false);
    expect(sent).toEqual(['الباقة بـ 5000 جنيه']);
  });

  it('keeps one operation per mutation id and refuses a changed payload on the same id', async () => {
    const sent: string[] = [];
    const mcp = await connect(true, sent);

    const first = await call(mcp, 'whatsapp_send_message', { chatId: CHAT, text: 'الطلب وصل', mutationId: 'attach-turn-2' });
    const replay = await call(mcp, 'whatsapp_send_message', { chatId: CHAT, text: 'الطلب وصل', mutationId: 'attach-turn-2' });
    // A changed payload on the same stable key is denied outright, not sent and not replayed.
    const changed = await call(mcp, 'whatsapp_send_message', { chatId: CHAT, text: 'الطلب اتلغى', mutationId: 'attach-turn-2' })
      .then((value) => ({ denied: false, text: value.text }), (reason: unknown) => ({ denied: true, text: String(reason) }));

    expect(first.isError).toBe(false);
    expect(replay.isError).toBe(false);
    // The same operation replays the same intent, so the customer still sees one message.
    expect(JSON.parse(first.text).intentId).toBe(JSON.parse(replay.text).intentId);
    expect(sent).toEqual(['الطلب وصل']);
    expect(changed.denied).toBe(true);
    expect(changed.text).toContain('different payload');
  });
});
