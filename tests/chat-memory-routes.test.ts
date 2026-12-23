import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { boundedQueryInt, registerChatMemoryRoutes } from '../src/server/chat-memory-routes';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #792 review: non-numeric limit and depth values fall back to the default instead of NaN. */

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function app() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const hono = new Hono();
  registerChatMemoryRoutes(hono, {
    memoryStore,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore),
  });
  return hono;
}

describe('boundedQueryInt', () => {
  it('uses the default for a missing, empty or non-numeric value', () => {
    expect(boundedQueryInt(undefined, 15, 1, 50)).toBe(15);
    expect(boundedQueryInt('', 15, 1, 50)).toBe(15);
    expect(boundedQueryInt('abc', 15, 1, 50)).toBe(15);
    expect(boundedQueryInt('Infinity', 2, 1, 3)).toBe(2);
  });

  it('clamps and floors a numeric value', () => {
    expect(boundedQueryInt('0', 15, 1, 50)).toBe(1);
    expect(boundedQueryInt('500', 15, 1, 50)).toBe(50);
    expect(boundedQueryInt('2.9', 2, 1, 3)).toBe(2);
  });
});

describe('chat memory routes with non-numeric query values', () => {
  const chatId = '201000000000@s.whatsapp.net';

  it('lists enterprise memories when limit is not a number', async () => {
    const response = await app().request(`/api/chats/${chatId}/enterprise-memory?limit=abc`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ chatId, memories: [] });
  });

  it('searches memory when limit is not a number', async () => {
    const response = await app().request(`/api/chats/${chatId}/memory-search?q=hello&limit=abc`);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ chatId, query: 'hello' });
  });

  it('reads the memory graph when depth is not a number', async () => {
    const response = await app().request(`/api/chats/${chatId}/memory-graph?q=hello&depth=abc`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ chatId, query: 'hello' });
  });
});
