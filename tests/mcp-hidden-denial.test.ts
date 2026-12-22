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
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #206 decision 5A: a hidden tool is denied exactly like a name that does not exist.

async function connect(scope: { readOnly?: boolean; allowedTools?: ReadonlySet<string> }) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
    whatsappClient: new WhatsAppSocketClient(),
    ...scope,
  });
  const mcp = new Client({ name: 'hidden-denial-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

async function call(mcp: Client, name: string) {
  const response = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: {} }));
  const item = response.content[0];
  return { isError: response.isError === true, text: item?.type === 'text' ? item.text : '' };
}

const shape = (result: { isError: boolean; text: string }, name: string) =>
  ({ isError: result.isError, text: result.text.replace(name, '<name>') });

describe('hidden tool calls (#206)', () => {
  const scopes: Array<[string, { readOnly?: boolean; allowedTools?: ReadonlySet<string> }, string]> = [
    ['a read-only runner', { readOnly: true }, 'whatsapp_send_message'],
    ['an attach reader', { readOnly: true, allowedTools: runtimeAttachAllowedTools(false) }, 'whatsapp_send_message'],
    ['an attach writer', { allowedTools: runtimeAttachAllowedTools(true) }, 'whatsapp_get_pairing'],
  ];

  for (const [label, scope, hidden] of scopes) {
    it(`denies a hidden tool for ${label} exactly like an unknown name`, async () => {
      const mcp = await connect(scope);
      const listed = (await mcp.listTools()).tools.map((tool) => tool.name);
      expect(listed).not.toContain(hidden);
      const hiddenResult = await call(mcp, hidden);
      const unknownResult = await call(mcp, 'whatsapp_no_such_tool');
      expect(hiddenResult).toEqual({ isError: true, text: `Unknown tool: ${hidden}` });
      expect(shape(hiddenResult, hidden)).toEqual(shape(unknownResult, 'whatsapp_no_such_tool'));
      expect(hiddenResult.text).not.toMatch(/read-only|granted|scope|session/i);
    });
  }

  it('gives the owner the same answer for a name that does not exist', async () => {
    const mcp = await connect({});
    expect(await call(mcp, 'whatsapp_no_such_tool')).toEqual({ isError: true, text: 'Unknown tool: whatsapp_no_such_tool' });
  });
});
