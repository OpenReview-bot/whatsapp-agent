import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #442: DNS rebinding vs the main listener. A rebound browser origin sends the
// attacker's domain in Host (and Origin) over a loopback connection; the main
// listener must pin Host to loopback/configured hosts in every mode and must
// honor forwarded headers only in explicit trusted-proxy mode (#448 L1).

const OWNER_TOKEN = ['host', 'pinning', 'owner', 'token', 'with', 'adequate', 'entropy'].join('-');

const stores: MemoryStore[] = [];
const ENV_KEYS = ['AGENT_ALLOWED_HOSTS', 'AGENT_ALLOWED_ORIGINS', 'AGENT_TRUSTED_PROXY', 'HOST'] as const;
const savedEnv = new Map<string, string | undefined>();

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const key of ENV_KEYS) {
    const saved = savedEnv.get(key);
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
  savedEnv.clear();
});

function createApp(options: { dashboardToken?: string; onDisconnect?: () => void } = {}) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: 'private-customer', name: 'Private customer', unreadCount: 0, isGroup: false, agentMode: 'human' });
  const whatsappClient = new WhatsAppSocketClient();
  if (options.onDisconnect) {
    const onDisconnect = options.onDisconnect;
    whatsappClient.disconnect = async () => { onDisconnect(); };
  }
  return createApiServer({
    memoryStore,
    whatsappClient,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
    dashboardToken: options.dashboardToken,
  });
}

describe('host pinning on the main listener (#442)', () => {
  test('tokenless mode: a rebound foreign Host cannot read or mutate the local-owner API', async () => {
    setEnv({});
    let disconnects = 0;
    const app = createApp({ onDisconnect: () => { disconnects++; } });

    // DNS-rebinding shape: the browser believes it is same-origin with the
    // attacker domain, so Host and Origin both carry that domain.
    const mutation = await app.request('http://evil.example/api/disconnect', {
      method: 'POST',
      headers: { origin: 'http://evil.example' },
    });
    expect(mutation.status).toBe(403);
    expect(disconnects).toBe(0);

    const read = await app.request('http://evil.example/api/chats', {
      headers: { origin: 'http://evil.example' },
    });
    expect(read.status).toBe(403);
    expect(await read.text()).not.toContain('private-customer');

    const health = await app.request('http://evil.example/health');
    expect(health.status).toBe(403);
  });

  test('tokenless mode: loopback Host variants keep working', async () => {
    setEnv({});
    let disconnects = 0;
    const app = createApp({ onDisconnect: () => { disconnects++; } });
    for (const base of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000', 'http://localhost', 'http://127.0.0.2:3000', 'http://app.localhost:3000']) {
      const res = await app.request(base + '/api/disconnect', {
        method: 'POST',
        headers: { origin: base },
      });
      expect(res.status).toBe(200);
    }
    expect(disconnects).toBe(6);
    expect((await app.request('/api/chats')).status).toBe(200);
  });

  test('tokenless mode: a non-loopback IP Host is rejected (bind is loopback, so it can only be spoofed)', async () => {
    setEnv({});
    const app = createApp();
    expect((await app.request('http://192.168.1.5:3000/api/chats')).status).toBe(403);
    expect((await app.request('http://203.0.113.9:3000/api/chats')).status).toBe(403);
  });

  test('token mode: a foreign Host never reaches the API, even with a valid owner token', async () => {
    setEnv({});
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    const foreign = await app.request('http://evil.example/api/chats', {
      headers: { authorization: 'Bearer ' + OWNER_TOKEN },
    });
    expect(foreign.status).toBe(403);

    const loopback = await app.request('http://127.0.0.1:3000/api/chats', {
      headers: { authorization: 'Bearer ' + OWNER_TOKEN },
    });
    expect(loopback.status).toBe(200);

    // LAN / orchestrator-probe access by IP literal stays usable in token
    // mode: rebinding needs a domain name, and auth still guards the API.
    const lanIp = await app.request('http://192.168.1.5:3000/api/chats', {
      headers: { authorization: 'Bearer ' + OWNER_TOKEN },
    });
    expect(lanIp.status).toBe(200);
    const lanIpAnon = await app.request('http://192.168.1.5:3000/api/chats');
    expect(lanIpAnon.status).toBe(401);
  });

  test('a Host header that disagrees with the request URL host is rejected', async () => {
    setEnv({});
    const app = createApp();
    const spoofed = await app.request('http://127.0.0.1:3000/api/chats', {
      headers: { host: 'evil.example' },
    });
    expect(spoofed.status).toBe(403);
    const mismatchedLoopback = await app.request('http://127.0.0.1:3000/api/chats', {
      headers: { host: 'localhost:3000' },
    });
    expect(mismatchedLoopback.status).toBe(403);
  });

  test('malformed Host authorities are rejected', async () => {
    setEnv({});
    const app = createApp();
    for (const host of ['evil.example:99999', 'evil.example:abc', 'a b.example', 'user@evil.example', 'evil.example/path', 'evil.example,localhost']) {
      const res = await app.request('http://127.0.0.1:3000/api/chats', { headers: { host } });
      expect(res.status).toBe(403);
    }
    // A trailing dot names the same host; it must not smuggle a foreign one in.
    expect((await app.request('http://evil.example.:3000/api/chats')).status).toBe(403);
    expect((await app.request('http://localhost.:3000/api/chats')).status).toBe(200);
  });

  test('configured hosts pass; unconfigured subdomains and lookalikes do not', async () => {
    setEnv({ AGENT_ALLOWED_HOSTS: 'wa.example.com, internal.example:8443, *.ops.example.com' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    const auth = { authorization: 'Bearer ' + OWNER_TOKEN };
    expect((await app.request('https://wa.example.com/api/chats', { headers: auth })).status).toBe(200);
    expect((await app.request('http://internal.example:8443/api/chats', { headers: auth })).status).toBe(200);
    expect((await app.request('http://internal.example:3000/api/chats', { headers: auth })).status).toBe(403);
    expect((await app.request('https://api.ops.example.com/api/chats', { headers: auth })).status).toBe(200);
    expect((await app.request('https://ops.example.com/api/chats', { headers: auth })).status).toBe(403);
    expect((await app.request('https://sub.wa.example.com/api/chats', { headers: auth })).status).toBe(403);
    expect((await app.request('https://wa.example.com.evil.example/api/chats', { headers: auth })).status).toBe(403);
  });

  test('hosts named by AGENT_ALLOWED_ORIGINS are pinned hosts (documented proxy shape)', async () => {
    setEnv({ AGENT_ALLOWED_ORIGINS: 'https://wa.repocloud.io' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    const auth = { authorization: 'Bearer ' + OWNER_TOKEN };
    expect((await app.request('https://wa.repocloud.io/api/chats', { headers: auth })).status).toBe(200);
    expect((await app.request('https://other.repocloud.io/api/chats', { headers: auth })).status).toBe(403);
  });

  test('the specific bind HOST is a pinned host', async () => {
    setEnv({ HOST: 'agent.lan' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    const auth = { authorization: 'Bearer ' + OWNER_TOKEN };
    expect((await app.request('http://agent.lan:3000/api/chats', { headers: auth })).status).toBe(200);
    expect((await app.request('http://other.lan:3000/api/chats', { headers: auth })).status).toBe(403);
  });

  test('forwarded headers are ignored by default: they cannot create a same-origin pass', async () => {
    // wa.repocloud.io is deliberately NOT a configured origin here: only the
    // spoofed forwarded headers claim it, and by default they count for nothing.
    setEnv({});
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    // Spoofed forwarded headers claiming the public origin, direct loopback call.
    const spoofed = await app.request('http://127.0.0.1:3000/api/auth/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://wa.repocloud.io',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'wa.repocloud.io',
      },
      body: JSON.stringify({ token: OWNER_TOKEN }),
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.headers.get('set-cookie')).toBeNull();
  });

  test('trusted-proxy mode honors forwarded host/proto only for pinned hosts', async () => {
    setEnv({ AGENT_TRUSTED_PROXY: 'true', AGENT_ALLOWED_ORIGINS: 'https://wa.repocloud.io' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    const login = await app.request('http://127.0.0.1:3000/api/auth/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://wa.repocloud.io',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'wa.repocloud.io',
      },
      body: JSON.stringify({ token: OWNER_TOKEN }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');

    // A forwarded host outside the pin set is rejected even in proxy mode.
    const foreignForwarded = await app.request('http://127.0.0.1:3000/api/chats', {
      headers: {
        authorization: 'Bearer ' + OWNER_TOKEN,
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
      },
    });
    expect(foreignForwarded.status).toBe(403);

    // Direct access that bypasses the proxy is still pinned by its raw Host.
    const direct = await app.request('http://evil.example/api/chats', {
      headers: { authorization: 'Bearer ' + OWNER_TOKEN },
    });
    expect(direct.status).toBe(403);
  });

  test('trusted-proxy mode also reads the RFC 7239 Forwarded header', async () => {
    setEnv({ AGENT_TRUSTED_PROXY: 'true', AGENT_ALLOWED_HOSTS: 'wa.example.com' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    const login = await app.request('http://127.0.0.1:3000/api/auth/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://wa.example.com',
        forwarded: 'for=203.0.113.7;proto=https;host=wa.example.com',
      },
      body: JSON.stringify({ token: OWNER_TOKEN }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie') ?? '').toContain('Secure');
  });

  test('cookie Secure ignores spoofed forwarded proto by default (#448 L1)', async () => {
    setEnv({ AGENT_ALLOWED_ORIGINS: 'https://wa.repocloud.io' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });

    // Loopback HTTP login claiming https via forwarded headers: no Secure.
    const loopbackLogin = await app.request('http://127.0.0.1:3000/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'wa.repocloud.io' },
      body: JSON.stringify({ token: OWNER_TOKEN }),
    });
    expect(loopbackLogin.status).toBe(200);
    expect(loopbackLogin.headers.get('set-cookie') ?? '').not.toContain('Secure');

    // Configured public host claiming http via forwarded headers: still Secure,
    // the spoofed downgrade must not strip it.
    const publicLogin = await app.request('http://wa.repocloud.io/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'http' },
      body: JSON.stringify({ token: OWNER_TOKEN }),
    });
    expect(publicLogin.status).toBe(200);
    expect(publicLogin.headers.get('set-cookie') ?? '').toContain('Secure');
  });

  test('real loopback listener: rebound Host over a live socket is rejected before any mutation', async () => {
    setEnv({});
    let disconnects = 0;
    const app = createApp({ onDisconnect: () => { disconnects++; } });
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    try {
      const rebound = await fetch('http://127.0.0.1:' + server.port + '/api/disconnect', {
        method: 'POST',
        headers: { host: 'evil.example', origin: 'http://evil.example' },
      });
      expect(rebound.status).toBe(403);
      expect(disconnects).toBe(0);

      const local = await fetch('http://127.0.0.1:' + server.port + '/api/disconnect', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:' + server.port },
      });
      expect(local.status).toBe(200);
      expect(disconnects).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  test('exotic IPv4 loopback encodings normalize to loopback, not past it', async () => {
    setEnv({});
    const app = createApp();
    for (const base of ['http://2130706433:3000', 'http://0x7f000001:3000', 'http://0177.0.0.1:3000', 'http://127.1:3000']) {
      expect((await app.request(base + '/api/chats')).status).toBe(200);
    }
    // 192.168.1.5 in decimal form is still a non-loopback IP: rejected tokenless.
    expect((await app.request('http://3232235781:3000/api/chats')).status).toBe(403);
  });

  test('invalid pinning configuration fails loudly instead of silently widening', async () => {
    setEnv({ AGENT_ALLOWED_HOSTS: 'not a host!' });
    expect(() => createApp()).toThrow(/AGENT_ALLOWED_HOSTS/);
    setEnv({ AGENT_TRUSTED_PROXY: 'maybe' });
    expect(() => createApp()).toThrow(/AGENT_TRUSTED_PROXY/);
    setEnv({ AGENT_ALLOWED_ORIGINS: 'not-a-url' });
    expect(() => createApp()).toThrow(/AGENT_ALLOWED_ORIGINS/);
  });

  test('trusted-proxy mode requires a strong dashboard token at startup', async () => {
    const { assertTrustedProxyRequiresToken } = await import('../src/server/host-pinning');
    expect(() => assertTrustedProxyRequiresToken({ AGENT_TRUSTED_PROXY: 'true' })).toThrow(/AGENT_DASHBOARD_TOKEN/);
    expect(() => assertTrustedProxyRequiresToken({ AGENT_TRUSTED_PROXY: 'true', AGENT_DASHBOARD_TOKEN: 'short' })).toThrow(/AGENT_DASHBOARD_TOKEN/);
    expect(() => assertTrustedProxyRequiresToken({ AGENT_TRUSTED_PROXY: 'true', AGENT_DASHBOARD_TOKEN: OWNER_TOKEN })).not.toThrow();
    expect(() => assertTrustedProxyRequiresToken({})).not.toThrow();
  });

  test('routes registered after the API app (Meta webhook shape) inherit the pin', async () => {
    setEnv({ AGENT_ALLOWED_HOSTS: 'hooks.example.com' });
    const app = createApp({ dashboardToken: OWNER_TOKEN });
    let hits = 0;
    app.post('/webhooks/meta', (c) => { hits++; return c.text('ok'); });
    expect((await app.request('http://evil.example/webhooks/meta', { method: 'POST' })).status).toBe(403);
    expect(hits).toBe(0);
    expect((await app.request('https://hooks.example.com/webhooks/meta', { method: 'POST' })).status).toBe(200);
    expect(hits).toBe(1);
  });
});
