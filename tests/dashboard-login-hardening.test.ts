import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { resolveLoginPeer, resolveLoginPolicy, type LoginPolicy } from '../src/server/dashboard-auth';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';

// #445: the login endpoint is the only unauthenticated mutation. It must not buffer an unbounded
// body, and one attacker must not be able to lock the owner out from behind a shared proxy.

const DASHBOARD_TOKEN = 'test-owner-token-with-adequate-entropy-123456';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function appWithLogin(policy?: LoginPolicy) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const app = createApiServer({
    dashboardToken: DASHBOARD_TOKEN,
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(new GeminiClient({ apiKey: 'test-key' }), memoryStore),
    sse: new SSEBroadcaster(),
    ...(policy ? { loginPolicy: policy } : {})
  });
  return app;
}

describe('the login body is capped (#445 M4)', () => {
  test('an oversized body is refused with 413 before it is parsed', async () => {
    const app = appWithLogin();
    const res = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: DASHBOARD_TOKEN, padding: 'x'.repeat(64 * 1024) })
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  test('a normal login still works', async () => {
    const app = appWithLogin();
    const res = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: DASHBOARD_TOKEN })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('HttpOnly');
  });
});

describe('who a login is counted against (#445 M6)', () => {
  const open: LoginPolicy = { trustedProxies: [], trustAnyProxy: false, ownerPeers: [] };

  test('counts the transport peer when no proxy is declared, whatever the header says', () => {
    expect(resolveLoginPeer('203.0.113.9', '198.51.100.7', open)).toBe('203.0.113.9');
  });

  test('believes the forwarded client only from a declared proxy', () => {
    const proxied: LoginPolicy = { trustedProxies: ['10.0.0.5'], trustAnyProxy: false, ownerPeers: [] };
    expect(resolveLoginPeer('10.0.0.5', '198.51.100.7, 10.0.0.5', proxied)).toBe('198.51.100.7');
    expect(resolveLoginPeer('203.0.113.9', '198.51.100.7', proxied)).toBe('203.0.113.9');
  });

  test('ignores a forwarded value that is not an address', () => {
    const proxied: LoginPolicy = { trustedProxies: ['10.0.0.5'], trustAnyProxy: false, ownerPeers: [] };
    expect(resolveLoginPeer('10.0.0.5', 'not-an-ip, also:bad:stuff', proxied)).toBe('10.0.0.5');
  });

  test('reads the policy from the environment, defaulting to trusting nothing', () => {
    expect(resolveLoginPolicy({})).toEqual({ trustedProxies: [], trustAnyProxy: false, ownerPeers: [] });
    expect(resolveLoginPolicy({
      AGENT_DASHBOARD_TRUSTED_PROXY: '1',
      AGENT_DASHBOARD_OWNER_PEERS: '198.51.100.7, 10.0.0.5'
    })).toEqual({ trustedProxies: [], trustAnyProxy: true, ownerPeers: ['198.51.100.7', '10.0.0.5'] });
  });
});
