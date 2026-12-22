import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createApiServer } from '../src/server/api';
import { assertSafeDashboardBind, dashboardLoginPeer, readTrustedLoginProxies } from '../src/server/dashboard-auth';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const DASHBOARD_TOKEN = 'test-owner-token-with-adequate-entropy-123456';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function appWithDashboardAuth() {
  let disconnects = 0;
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: 'private-customer', name: 'Private customer', unreadCount: 0, isGroup: false, agentMode: 'human' });
  const whatsappClient = new WhatsAppSocketClient();
  whatsappClient.disconnect = async () => { disconnects++; };
  const app = createApiServer({
    dashboardToken: DASHBOARD_TOKEN,
    memoryStore,
    whatsappClient,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster()
  });
  return { app, getDisconnects: () => disconnects };
}

describe('Self-hosted dashboard access', () => {
  test('blocks chat data, commands and event streaming without owner authentication', async () => {
    const { app, getDisconnects } = appWithDashboardAuth();
    expect((await app.request('/api/chats')).status).toBe(401);
    expect((await app.request('/api/events')).status).toBe(401);
    expect((await app.request('/api/disconnect', { method: 'POST' })).status).toBe(401);
    expect(getDisconnects()).toBe(0);
    const status = await app.request('/api/auth/status');
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ required: true, authenticated: false });

    // Funnel reads are owner/key-gated (#446): the /api/funnel/ prefix
    // stays exempt from the session middleware (machine API), but the
    // handlers authorize explicitly, so unauthenticated reads are 401
    // and the owner session passes.
    expect((await app.request('/api/funnel/methods')).status).toBe(401);
    expect((await app.request('/api/funnel/stats')).status).toBe(401);
    const ownerFunnel = await app.request('/api/funnel/methods', {
      headers: { Authorization: `Bearer ${DASHBOARD_TOKEN}` }
    });
    expect(ownerFunnel.status).toBe(200);
  });

  test('owner login sets a private same-site cookie, supports requests, and logout invalidates it', async () => {
    const { app } = appWithDashboardAuth();
    const invalid = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'incorrect-token' })
    });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('set-cookie')).toBeNull();

    const login = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: DASHBOARD_TOKEN })
    });
    expect(login.status).toBe(200);
    const cookieHeader = login.headers.get('set-cookie') ?? '';
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('SameSite=Strict');
    expect(cookieHeader).toContain('Path=/api');
    expect(cookieHeader).not.toContain(DASHBOARD_TOKEN);

    const cookie = cookieHeader.split(';')[0] ?? '';
    expect((await app.request('/api/chats', { headers: { cookie } })).status).toBe(200);
    const status = await app.request('/api/auth/status', { headers: { cookie } });
    expect(await status.json()).toMatchObject({ authenticated: true });
    const logout = await app.request('/api/auth/session', { method: 'DELETE', headers: { cookie } });
    expect(logout.status).toBe(200);
    expect((await app.request('/api/chats', { headers: { cookie } })).status).toBe(401);
  });

  test('expires idle owner sessions without changing the absolute lifetime', async () => {
    const { app } = appWithDashboardAuth();
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const res = await app.request('/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: DASHBOARD_TOKEN })
      });
      expect(res.status).toBe(200);
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      now += 60 * 60_000;
      expect((await app.request('/api/chats', { headers: { cookie } })).status).toBe(200);
      now += 2 * 60 * 60_000;
      expect((await app.request('/api/chats', { headers: { cookie } })).status).toBe(401);
    } finally { clock.mockRestore(); }
  });

  test('enforces the documented login request size limit', async () => {
    const { app } = appWithDashboardAuth();
    const res = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: DASHBOARD_TOKEN, padding: ' '.repeat(4096) })
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  test('scopes login accounting to the adjacent client of an explicitly trusted proxy', () => {
    const trusted = readTrustedLoginProxies('192.0.2.1, 2001:0db8::1, true');
    expect([...trusted]).toEqual(['192.0.2.1', '2001:db8::1']);
    expect(dashboardLoginPeer('192.0.2.1', '198.51.100.5, 203.0.113.6', trusted)).toBe('203.0.113.6');
    expect(dashboardLoginPeer('2001:db8::1', '2001:db8::2', trusted)).toBe('2001:db8::2');
    expect(dashboardLoginPeer('192.0.2.1', undefined, trusted)).toBe('192.0.2.1');
    expect(dashboardLoginPeer('192.0.2.2', '203.0.113.6', trusted)).toBe('192.0.2.2');
  });

  test('protects dashboard and API responses with browser security headers', async () => {
    const { app } = appWithDashboardAuth();
    app.get('/dashboard-test', (c) => c.html('<html><body>synthetic</body></html>'));
    app.get('/assets/test.js', (c) => c.text('export {}', 200, { 'Content-Type': 'application/javascript' }));
    for (const path of ['/dashboard-test', '/assets/test.js', '/api/auth/status', '/api/chats']) {
      const res = await app.request(path);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("'unsafe-eval'");
    }
  });

  test('bounds owner login failures from the actual peer even if forwarded headers change', async () => {
    const { app } = appWithDashboardAuth();
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    const login = (token: string, i: number) => fetch('http://127.0.0.1:' + server.port + '/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.' + i },
      body: JSON.stringify({ token })
    });
    try {
      for (let i = 1; i <= 5; i++) expect((await login('wrong', i)).status).toBe(401);
      const denied = await login('wrong', 6);
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(denied.headers.get('cache-control')).toBe('no-store');
      expect(denied.headers.get('set-cookie')).toBeNull();
    } finally { await server.stop(true); }
  });

  test('concurrent login attempts share the same bound and successful login clears failures after backoff', async () => {
    const { app } = appWithDashboardAuth();
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const login = async (token: string, address: string): Promise<Response> => app.request('/api/auth/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    }, { requestIP: () => ({ address, port: 12345, family: 'IPv4' }) });
    try {
      const burst = await Promise.all(Array.from({ length: 10 }, () => login('wrong', '192.0.2.1')));
      expect(burst.filter((res) => res.status === 401)).toHaveLength(5);
      expect(burst.filter((res) => res.status === 429)).toHaveLength(5);
      expect((await login(DASHBOARD_TOKEN, '192.0.2.2')).status).toBe(200);
      const blocked = await login(DASHBOARD_TOKEN, '192.0.2.1');
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBe('30');
      now += 30_000;
      expect((await login('wrong', '192.0.2.1')).status).toBe(401);
      expect((await login('wrong', '192.0.2.1')).headers.get('retry-after')).toBe('60');
      now += 60_000;
      expect((await login(DASHBOARD_TOKEN, '192.0.2.1')).status).toBe(200);
      expect((await login('wrong', '192.0.2.1')).status).toBe(401);
      expect((await login('wrong', '192.0.2.1')).status).toBe(401);
    } finally { clock.mockRestore(); }
  });

  test('does not lock out unrecorded peers when failure table reaches capacity', async () => {
    const { app } = appWithDashboardAuth();
    const login = (token: string, address: string) => app.request('/api/auth/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    }, { requestIP: () => ({ address, port: 12345, family: 'IPv4' }) });

    // Fill failure table with distinct peers
    for (let i = 1; i <= 64; i++) {
      expect((await login('wrong', '10.0.0.' + i)).status).toBe(401);
    }
    // An unrecorded peer with correct token can still log in successfully
    const successRes = await login(DASHBOARD_TOKEN, '10.1.2.3');
    expect(successRes.status).toBe(200);
    // An unrecorded peer with incorrect token receives 401, not 429
    const failRes = await login('wrong', '10.1.2.4');
    expect(failRes.status).toBe(401);
  });

  test('CLI service access uses an authenticated header and never needs browser cookies', async () => {
    const { app } = appWithDashboardAuth();
    expect((await app.request('/api/chats', {
      headers: { authorization: 'Bearer ' + DASHBOARD_TOKEN }
    })).status).toBe(200);
    expect((await app.request('/api/chats', {
      headers: { authorization: 'Bearer not-the-owner-token' }
    })).status).toBe(401);
  });

  test('loopback stays usable without a dashboard token, exposed listeners require one', () => {
    expect(() => assertSafeDashboardBind('127.0.0.1', '')).not.toThrow();
    expect(() => assertSafeDashboardBind('localhost', '')).not.toThrow();
    expect(() => assertSafeDashboardBind('::1', '')).not.toThrow();
    expect(() => assertSafeDashboardBind('0.0.0.0', '')).toThrow(/AGENT_DASHBOARD_TOKEN/);
    expect(() => assertSafeDashboardBind('192.168.1.5', '')).toThrow(/AGENT_DASHBOARD_TOKEN/);
    expect(() => assertSafeDashboardBind('0.0.0.0', DASHBOARD_TOKEN)).not.toThrow();
  });
});
