import { describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDiscoveryPager, DiscoveryCursorError, discoveryScopeFingerprint, resolveToolsPageSize } from '../src/mcp/discovery-cursor';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { runtimeAttachAllowedTools } from '../src/server/runtime-attach';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #206 decision 4A: opaque, scope-bound, fail-closed cursors for tools/list.

const items = Array.from({ length: 7 }, (_, index) => `tool_${index}`);
const scope = discoveryScopeFingerprint('owner', items);
const reason = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof DiscoveryCursorError) return error.reason;
    throw error;
  }
  return 'accepted';
};

describe('discovery pager', () => {
  it('pages a scoped listing to the end with server-chosen pages', () => {
    const pager = createDiscoveryPager({ pageSize: 3 });
    const first = pager.page(items, scope, undefined);
    expect(first.items).toEqual(['tool_0', 'tool_1', 'tool_2']);
    const second = pager.page(items, scope, first.nextCursor);
    const third = pager.page(items, scope, second.nextCursor);
    expect([...second.items, ...third.items]).toEqual(['tool_3', 'tool_4', 'tool_5', 'tool_6']);
    expect(third.nextCursor).toBeUndefined();
  });

  it('refuses malformed, foreign, tampered, rescoped and stale cursors', () => {
    const pager = createDiscoveryPager({ pageSize: 3 });
    const cursor = pager.page(items, scope, undefined).nextCursor ?? '';
    expect(reason(() => pager.page(items, scope, 'not a cursor'))).toBe('malformed');
    const elsewhere = createDiscoveryPager({ pageSize: 3, secret: randomBytes(32) }).page(items, scope, undefined).nextCursor ?? '';
    expect(reason(() => pager.page(items, scope, elsewhere))).toBe('foreign');
    const [body, signature] = cursor.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ o: 6, s: scope })).toString('base64url');
    expect(reason(() => pager.page(items, scope, `${forgedBody}.${signature}`))).toBe('foreign');
    expect(body).toBeTruthy();
    // A grant that shrinks between pages changes the scope, so the next page is refused.
    const narrower = items.slice(0, 5);
    expect(reason(() => pager.page(narrower, discoveryScopeFingerprint('owner', narrower), cursor))).toBe('scope_changed');
    expect(reason(() => pager.page(items, discoveryScopeFingerprint('scoped_reader', items), cursor))).toBe('scope_changed');
  });

  it('refuses every cursor while paging is off, and returns one full page', () => {
    const pager = createDiscoveryPager();
    expect(pager.page(items, scope, undefined)).toEqual({ items });
    expect(reason(() => pager.page(items, scope, 'anything'))).toBe('paging_off');
  });

  it('reads the page size setting strictly', () => {
    expect(resolveToolsPageSize(undefined)).toBeUndefined();
    expect(resolveToolsPageSize('0')).toBeUndefined();
    expect(resolveToolsPageSize('abc')).toBeUndefined();
    expect(resolveToolsPageSize(' 50 ')).toBe(50);
  });
});

async function connect(scopeOptions: { readOnly?: boolean; allowedTools?: ReadonlySet<string>; toolsPageSize?: number }) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
    whatsappClient: new WhatsAppSocketClient(),
    ...scopeOptions,
  });
  const mcp = new Client({ name: 'cursor-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

const failure = (promise: Promise<unknown>) => promise.then(() => 'accepted', (error: unknown) => (error instanceof Error ? error.message : String(error)));

describe('MCP tools/list cursors', () => {
  it('pages to exactly the unpaged listing when paging is on', async () => {
    const full = (await (await connect({})).listTools()).tools.map((tool) => tool.name);
    const paged = await connect({ toolsPageSize: 40 });
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await paged.listTools(cursor ? { cursor } : undefined);
      names.push(...page.tools.map((tool) => tool.name));
      cursor = page.nextCursor;
    } while (cursor);
    expect(names).toEqual(full);
  });

  it('refuses a cursor from another session, a tampered one, and any cursor while paging is off', async () => {
    const reader = await connect({ readOnly: true, allowedTools: runtimeAttachAllowedTools(false), toolsPageSize: 3 });
    const writer = await connect({ allowedTools: runtimeAttachAllowedTools(true), toolsPageSize: 3 });
    const cursor = (await reader.listTools()).nextCursor;
    if (!cursor) throw new Error('expected a cursor');
    expect((await reader.listTools({ cursor })).tools.length).toBeGreaterThan(0);
    expect(await failure(writer.listTools({ cursor }))).toContain('Invalid cursor');
    expect(await failure(reader.listTools({ cursor: `${cursor}x` }))).toContain('Invalid cursor');
    const unpaged = await connect({});
    expect(await failure(unpaged.listTools({ cursor }))).toContain('Invalid cursor');
  });
});
