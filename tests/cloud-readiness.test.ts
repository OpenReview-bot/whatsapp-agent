import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { resolveDataDir, resolveDataPath } from '../src/domain/data-dir';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

describe('Cloud & Reverse-Proxy Readiness', () => {
  const originalDataDir = process.env.DATA_DIR;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (originalDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = originalDataDir;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolveDataDir defaults to ./data and honors DATA_DIR env var', () => {
    delete process.env.DATA_DIR;
    expect(resolveDataDir()).toBe('./data');
    expect(resolveDataPath('session')).toBe('data/session');

    process.env.DATA_DIR = '/app/data';
    expect(resolveDataDir()).toBe('/app/data');
    expect(resolveDataPath('session')).toBe('/app/data/session');
    expect(resolveDataDir(':memory:')).toBe(':memory:');
    expect(resolveDataPath('session', ':memory:')).toBe(':memory:');
  });

  test('MemoryStore uses DATA_DIR when options.dataDir is omitted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-data-dir-'));
    tempDirs.push(dir);
    process.env.DATA_DIR = dir;

    const store = new MemoryStore();
    try {
      expect(store.getDataDir()).toBe(dir);
      expect(store.verifyWriteCommit()).toBe(true);
    } finally {
      store.close();
    }
  });

  test('GET /health and GET /api/health return 200 without auth', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore);
    const app = createApiServer({
      memoryStore,
      moderatorAgent,
      sse: new SSEBroadcaster(),
      dashboardToken: 'a-very-secure-token-with-24-plus-chars'
    });

    try {
      const res = await app.request('http://127.0.0.1:3000/health');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('ok');
      expect(body.database).toBe('available');
      expect(typeof body.uptimeSeconds).toBe('number');

      const apiRes = await app.request('http://127.0.0.1:3000/api/health');
      expect(apiRes.status).toBe(200);
    } finally {
      memoryStore.close();
    }
  });

  test('reverse proxy X-Forwarded-Proto/Host works for same-origin auth and sets Secure HttpOnly SameSite=Strict cookie', async () => {
    const token = 'a-very-secure-token-with-24-plus-chars';
    // #442: forwarded headers are honored only in explicit trusted-proxy mode.
    process.env.AGENT_TRUSTED_PROXY = 'true';
    process.env.AGENT_ALLOWED_ORIGINS = 'https://wa.repocloud.io';
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore);
    const app = createApiServer({
      memoryStore,
      moderatorAgent,
      sse: new SSEBroadcaster(),
      dashboardToken: token
    });

    try {
      // Same-origin HTTPS request behind TLS-terminating reverse proxy
      const loginRes = await app.request('http://127.0.0.1:3000/api/auth/session', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://wa.repocloud.io',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'wa.repocloud.io'
        },
        body: JSON.stringify({ token })
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('wa_owner_session=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      expect(setCookie).toContain('Secure');

      // Untrusted cross-origin mutation must still be rejected
      const evilRes = await app.request('http://127.0.0.1:3000/api/auth/session', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'wa.repocloud.io'
        },
        body: JSON.stringify({ token })
      });
      expect(evilRes.status).toBe(403);
    } finally {
      delete process.env.AGENT_TRUSTED_PROXY;
      delete process.env.AGENT_ALLOWED_ORIGINS;
      memoryStore.close();
    }
  });
});
