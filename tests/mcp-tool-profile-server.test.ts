import { describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { CORE_TOOLS, mcpToolProfileTools } from '../src/mcp/tool-profiles';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #1056 slice 1: a tool profile narrows both tools/list and tools/call, and changes nothing else.

async function connect(scope: { readOnly?: boolean; toolProfile?: ReadonlySet<string> }) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
    whatsappClient: new WhatsAppSocketClient(),
    ...scope,
  });
  const mcp = new Client({ name: 'tool-profile-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

async function call(mcp: Client, name: string, args: Record<string, unknown> = {}) {
  const response = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  const item = response.content[0];
  return { isError: response.isError === true, text: item?.type === 'text' ? item.text : '' };
}

function profile(name: 'core' | 'readonly'): ReadonlySet<string> {
  const tools = mcpToolProfileTools(name);
  if (!tools) throw new Error('expected a narrowing profile');
  return tools;
}

/** The outcome of approving a draft that does not exist: the guardrail's own answer. */
const approve = (mcp: Client) => mcp.callTool({ name: 'whatsapp_approve_draft', arguments: { draftId: 'missing-draft' } })
  .then(() => 'resolved', (error: unknown) => (error instanceof Error ? error.message : String(error)));

describe('MCP tool profile on the server (#1056)', () => {
  it('lists exactly the core tools under the core profile', async () => {
    const mcp = await connect({ toolProfile: profile('core') });
    const listed = (await mcp.listTools()).tools.map((tool) => tool.name);
    expect(listed.toSorted()).toEqual([...CORE_TOOLS].toSorted());
  });

  it('refuses a tool outside the profile exactly like an unknown name, even though the owner could call it', async () => {
    const mcp = await connect({ toolProfile: profile('core') });
    expect(await call(mcp, 'whatsapp_send_message', { chatId: '1@s.whatsapp.net', text: 'hi' }))
      .toEqual({ isError: true, text: 'Unknown tool: whatsapp_send_message' });
    expect(await call(mcp, 'whatsapp_search_messages', { query: 'x' }))
      .toEqual({ isError: true, text: 'Unknown tool: whatsapp_search_messages' });
  });

  it('keeps every tool when no profile is set', async () => {
    const full = (await (await connect({})).listTools()).tools.length;
    expect(full).toBeGreaterThan(CORE_TOOLS.length * 5);
  });

  it('never widens a read-only principal: readonly profile plus read-only mode still hides writes', async () => {
    const listed = (await (await connect({ readOnly: true, toolProfile: profile('core') })).listTools()).tools.map((tool) => tool.name);
    expect(listed).not.toContain('whatsapp_approve_draft');
    expect(listed).toContain('whatsapp_list_drafts');
  });

  it('runs a kept tool through the same checks as without a profile', async () => {
    const withProfile = await approve(await connect({ toolProfile: profile('core') }));
    expect(withProfile).toContain('Draft missing-draft not found');
    expect(withProfile).toBe(await approve(await connect({})));
  });
});
