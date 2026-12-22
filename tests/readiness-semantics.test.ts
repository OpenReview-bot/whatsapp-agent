import { describe, expect, it } from 'bun:test';
import { createApiServer } from '../src/server/api';
import { MemoryStore } from '../src/domain/memory-store';
import { SSEBroadcaster } from '../src/server/sse';
import { DiagnosticsCore } from '../src/observability/diagnostics-core';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { resolveEgressProxyConfig } from '../src/transport/egress-proxy';
import type { PairingState } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

function appWith(state: PairingState['state'], transportMode?: 'baileys' | 'meta-cloud', proxyUrl?: string) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const whatsappClient = transportMode === 'meta-cloud' ? undefined : new WhatsAppSocketClient(
    proxyUrl === undefined ? {} : { egressProxy: resolveEgressProxyConfig({ WA_EGRESS_PROXY_URL: proxyUrl }) },
  );
  if (whatsappClient) {
    whatsappClient.getState = () => ({ state, updatedAt: Date.now() });
    whatsappClient.disconnect = async () => {};
  }
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  return createApiServer({
    memoryStore,
    whatsappClient,
    moderatorAgent,
    sse: new SSEBroadcaster(),
    diagnostics: new DiagnosticsCore(),
    transportMode
  });
}

describe('WA-010 readiness semantics', () => {
  it('a disconnected Baileys channel with a healthy database is NOT ready', async () => {
    const res = await appWith('disconnected').request('/readyz');
    expect(res.status).toBe(503);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      status: 'unready',
      checks: { database: 'healthy', transport: { state: 'disconnected', ready: false } }
    });
  });

  it('a failed Baileys channel is NOT ready', async () => {
    const res = await appWith('failed').request('/readyz');
    expect(res.status).toBe(503);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ status: 'unready' });
  });

  it('a connecting Baileys channel is NOT ready yet', async () => {
    const res = await appWith('connecting').request('/readyz');
    expect(res.status).toBe(503);
  });

  it('a connected Baileys channel with a healthy database IS ready', async () => {
    const res = await appWith('connected').request('/readyz');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ status: 'ready', checks: { transport: { ready: true } } });
  });

  it('#494: an invalid egress proxy config is a named readiness failure', async () => {
    const res = await appWith('failed', 'baileys', 'gopher://127.0.0.1:70').request('/readyz');
    expect(res.status).toBe(503);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      checks: { transport: { proxy: { configured: true, state: 'invalid' } } },
      failures: expect.arrayContaining([expect.objectContaining({ check: 'transport.proxy', cause: 'config' })]),
    });
  });

  it('#494: a configured proxy reports its state without leaking credentials or endpoint to anonymous probes', async () => {
    const pass = ['proxy', 'secret', '494'].join('-');
    const res = await appWith('connected', 'baileys', `socks5h://user:${pass}@127.0.0.1:9050`).request('/readyz');
    const text = await res.text();
    expect(text).not.toContain(pass);
    expect(text).not.toContain('127.0.0.1:9050');
    const body: unknown = JSON.parse(text);
    expect(body).toMatchObject({
      checks: { transport: { proxy: { configured: true, scheme: 'socks5h' } } },
    });
  });

  it('#494: no proxy configured reports direct egress state none', async () => {
    const res = await appWith('connected').request('/readyz');
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      checks: { transport: { proxy: { configured: false, state: 'none' } } },
    });
  });

  it('meta-cloud mode has no persistent socket; readiness reflects the datastore and reports the mode', async () => {
    const res = await appWith('disconnected', 'meta-cloud').request('/readyz');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ checks: { transport: { mode: 'meta-cloud' } } });
  });
});
