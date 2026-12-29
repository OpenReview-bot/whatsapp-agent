import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { AGREEMENT_KINDS, MAX_AGREEMENT_CHARS } from '../src/domain/contact-agreements-store';
import { MemoryStore } from '../src/domain/memory-store';
import { registerContactAgreementsRoutes } from '../src/server/contact-agreements-routes';
import { SSEBroadcaster } from '../src/server/sse';
import * as ui from '../ui/src/api/contact-agreements';

const CHAT = '201000000923@s.whatsapp.net';
const originalFetch = globalThis.fetch;
const stores: MemoryStore[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const store of stores.splice(0)) store.close();
});

const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

function serveRoutes(): void {
  const memoryStore = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'copilot' });
  const server = new Hono();
  registerContactAgreementsRoutes(server, { memoryStore, sse: new SSEBroadcaster() }, { resolveActor: () => 'owner' });
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => server.request(requestUrl(input), init);
}

describe('cockpit agreements client (#923)', () => {
  it('keeps the same kinds and length limit as the store', () => {
    expect([...ui.AGREEMENT_KINDS]).toEqual([...AGREEMENT_KINDS]);
    expect(ui.MAX_AGREEMENT_CHARS).toBe(MAX_AGREEMENT_CHARS);
  });

  it('adds, lists and closes through the real routes, and closed ones show only on request', async () => {
    serveRoutes();
    const added = await ui.contactAgreementsApi.addAgreement(CHAT, 'payment', 'Pays on the 15th');
    expect(added).toMatchObject({ kind: 'payment', body: 'Pays on the 15th', status: 'open', authorId: 'owner' });
    expect(await ui.contactAgreementsApi.listAgreements(CHAT)).toHaveLength(1);

    const closed = await ui.contactAgreementsApi.closeAgreement(CHAT, added.id);
    expect(closed.status).toBe('closed');
    expect(closed.closedBy).toBe('owner');
    expect(await ui.contactAgreementsApi.listAgreements(CHAT)).toHaveLength(0);
    expect(await ui.contactAgreementsApi.listAgreements(CHAT, { includeClosed: true })).toHaveLength(1);
  });

  it('turns a refused add into an error the panel can show', async () => {
    serveRoutes();
    const outcome = await ui.contactAgreementsApi.addAgreement(CHAT, 'other', 'x'.repeat(MAX_AGREEMENT_CHARS + 1))
      .then(() => 'added', (error: unknown) => (error instanceof Error ? 'refused' : 'unknown'));
    expect(outcome).toBe('refused');
  });
});
