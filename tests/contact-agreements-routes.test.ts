import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { MAX_AGREEMENT_CHARS } from '../src/domain/contact-agreements-store';
import { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/mcp/records';
import { registerContactAgreementsRoutes } from '../src/server/contact-agreements-routes';
import { SSEBroadcaster } from '../src/server/sse';

const CHAT_A = '201000000923@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function freshStore(): MemoryStore {
  const store = new MemoryStore({ dbPath: ':memory:' });
  stores.push(store);
  store.saveChat({ id: CHAT_A, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'copilot' });
  return store;
}

function routesApp() {
  const memoryStore = freshStore();
  const server = new Hono();
  const events: unknown[] = [];
  const sse = new SSEBroadcaster();
  const broadcast = sse.broadcast.bind(sse);
  sse.broadcast = (type, data) => { events.push({ type, data }); broadcast(type, data); };
  registerContactAgreementsRoutes(server, { memoryStore, sse }, { resolveActor: () => 'operator:3' });
  return { server, events };
}
const postJson = (server: Hono, path: string, body?: unknown) =>
  server.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });


describe('contact agreements routes (#923)', () => {
  it('adds, lists and closes, taking the actor from the server and logging no agreement text', async () => {
    const { server, events } = routesApp();
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => { lines.push(line); };
    let added: Response;
    try {
      added = await postJson(server, `/api/chats/${CHAT_A}/agreements`, { kind: 'meeting', body: 'Calls only after 6 PM', authorId: 'spoofed' });
    } finally {
      console.log = original;
    }
    expect(added.status).toBe(201);
    const created: unknown = await added.json();
    const agreement = isRecord(created) && isRecord(created.agreement) ? created.agreement : {};
    expect(agreement.authorId).toBe('operator:3');
    const id = String(agreement.id);
    expect(lines.join('\n')).not.toContain('Calls only after 6 PM');
    expect(lines.join('\n')).not.toContain('201000000923');
    const listed: unknown = await (await server.request(`/api/chats/${CHAT_A}/agreements`)).json();
    expect(isRecord(listed) && Array.isArray(listed.agreements) ? listed.agreements.length : -1).toBe(1);
    expect((await postJson(server, `/api/chats/${CHAT_A}/agreements/${id}/close`)).status).toBe(200);
    expect((await postJson(server, `/api/chats/${CHAT_A}/agreements/${id}/close`)).status).toBe(409);
    const history: unknown = await (await server.request(`/api/chats/${CHAT_A}/agreements?includeClosed=1`)).json();
    const rows = isRecord(history) && Array.isArray(history.agreements) ? history.agreements : [];
    expect(rows.map((row: unknown) => (isRecord(row) ? row.status : undefined))).toEqual(['closed']);
    expect(events).toHaveLength(2);
  });

  it('answers a bad kind, a long text and an unknown chat with the right status', async () => {
    const { server } = routesApp();
    expect((await postJson(server, `/api/chats/${CHAT_A}/agreements`, { kind: 'price', body: 'x' })).status).toBe(400);
    expect((await postJson(server, `/api/chats/${CHAT_A}/agreements`, { kind: 'other', body: 'x'.repeat(MAX_AGREEMENT_CHARS + 1) })).status).toBe(400);
    expect((await postJson(server, '/api/chats/201000000999@s.whatsapp.net/agreements', { kind: 'other', body: 'x' })).status).toBe(404);
    expect((await server.request('/api/chats/201000000999@s.whatsapp.net/agreements')).status).toBe(404);
  });
});
