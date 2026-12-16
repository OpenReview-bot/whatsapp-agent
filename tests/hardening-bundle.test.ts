import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { evictSessions, sessionIsLive } from '../src/server/dashboard-auth';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';

// #448 L4 and L8: the contact import must not buffer an unbounded body, and an owner session must
// not stay usable all day because it was opened once.

const DASHBOARD_TOKEN = 'test-owner-token-with-adequate-entropy-123456';
const HOUR = 3_600_000;

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function appWithAuth() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  return createApiServer({
    dashboardToken: DASHBOARD_TOKEN,
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(new GeminiClient({ apiKey: 'test-key' }), memoryStore),
    sse: new SSEBroadcaster()
  });
}

async function signIn(app: ReturnType<typeof appWithAuth>): Promise<string> {
  const res = await app.request('/api/auth/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: DASHBOARD_TOKEN })
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

describe('the contact import body is capped (#448 L4)', () => {
  test('an oversized import is refused with 413', async () => {
    const app = appWithAuth();
    const res = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${DASHBOARD_TOKEN}` },
      body: JSON.stringify({ csv: 'phone,name\n'.repeat(400_000) })
    });
    expect(res.status).toBe(413);
  });

  test('a normal import still works', async () => {
    const app = appWithAuth();
    const res = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${DASHBOARD_TOKEN}` },
      body: JSON.stringify({ csv: 'phone,name\n+201001112223,Sara\n' })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ imported: 1 });
  });
});

describe('a session ends when it goes idle (#448 L8)', () => {
  test('the rule reads the absolute life and the idle window', () => {
    const now = 1_000_000_000;
    expect(sessionIsLive({ expiresAt: now + HOUR, lastSeenAt: now - 60_000 }, now)).toBe(true);
    expect(sessionIsLive({ expiresAt: now + HOUR, lastSeenAt: now - 3 * HOUR }, now)).toBe(false);
    expect(sessionIsLive({ expiresAt: now - 1, lastSeenAt: now }, now)).toBe(false);
  });

  test('eviction clears dead sessions first and never the one signing in', () => {
    const now = 1_000_000_000;
    const sessions = new Map<string, { expiresAt: number; lastSeenAt: number }>([
      ['expired', { expiresAt: now - 1, lastSeenAt: now - HOUR }],
      ['idle', { expiresAt: now + HOUR, lastSeenAt: now - 5 * HOUR }],
      ['fresh', { expiresAt: now + HOUR, lastSeenAt: now - 60_000 }]
    ]);
    evictSessions(sessions, now, null, 2);
    expect([...sessions.keys()]).toEqual(['fresh']);
  });

  test('eviction drops the longest-idle session, not the one just signed in', () => {
    const now = 1_000_000_000;
    const sessions = new Map<string, { expiresAt: number; lastSeenAt: number }>([
      ['older', { expiresAt: now + HOUR, lastSeenAt: now - 30 * 60_000 }],
      ['newer', { expiresAt: now + HOUR, lastSeenAt: now - 60_000 }]
    ]);
    evictSessions(sessions, now, 'newer', 2);
    expect([...sessions.keys()]).toEqual(['newer']);
  });

  test('an idle cookie stops working while an active one keeps working', async () => {
    const app = appWithAuth();
    const cookie = await signIn(app);
    expect((await app.request('/api/chats', { headers: { cookie } })).status).toBe(200);

    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 3 * HOUR;
      expect((await app.request('/api/chats', { headers: { cookie } })).status).toBe(401);
    } finally {
      Date.now = realNow;
    }
  });
});
