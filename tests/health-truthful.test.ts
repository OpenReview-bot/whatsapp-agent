import { describe, expect, it } from 'bun:test';
import { createApiServer } from '../src/server/api';
import { MemoryStore } from '../src/domain/memory-store';
import { SSEBroadcaster } from '../src/server/sse';
import { DiagnosticsCore } from '../src/observability/diagnostics-core';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { PairingState } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const MIN = 60_000;

function appWith(options: {
  state?: PairingState['state'];
  transportMode?: 'baileys' | 'meta-cloud';
  stateAgeMs?: number;
  memoryStore?: MemoryStore;
} = {}) {
  const memoryStore = options.memoryStore ?? new MemoryStore({ dataDir: ':memory:' });
  const whatsappClient = options.transportMode === 'meta-cloud' ? undefined : new WhatsAppSocketClient();
  if (whatsappClient) {
    const state = options.state ?? 'connected';
    const updatedAt = Date.now() - (options.stateAgeMs ?? 0);
    whatsappClient.getState = () => ({ state, updatedAt });
    whatsappClient.disconnect = async () => {};
  }
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const app = createApiServer({
    memoryStore,
    whatsappClient,
    moderatorAgent,
    sse: new SSEBroadcaster(),
    diagnostics: new DiagnosticsCore(),
    transportMode: options.transportMode,
  });
  return { app, memoryStore };
}

function makeMute(memoryStore: MemoryStore) {
  const now = Date.now();
  const store = memoryStore.getTransportHealthStore();
  store.recordState('connected', now - 3 * 60 * MIN);
  store.recordInbound(now - 3 * 60 * MIN);
  // Two sends that reached the transport and never got an acceptance.
  const ledger = memoryStore.getSendLedger();
  for (const [index, ago] of [30 * MIN, 20 * MIN].entries()) {
    const intent = ledger.createIntent({
      sourceKind: 'ui', sourceId: `mute-${index}`, sourceRevision: 1,
      actionKind: 'text', chatId: '15550001111@s.whatsapp.net', text: 'probe',
      policyRevision: 1,
    }, now - ago - MIN);
    const claimed = ledger.claim(intent.id, 'test-owner', now - ago - 1000, 30_000);
    if (!claimed) throw new Error('claim failed');
    expect(ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id, now - ago)).toBe(true);
    ledger.uncertain(intent.id, claimed.attempt.id, 'transport_timeout', now - ago + 1000);
  }
}

describe('#451 truthful liveness', () => {
  it('liveness runs a real database probe and reports schema health', async () => {
    const { app, memoryStore } = appWith();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body: Record<string, unknown> = await res.json();
    expect(body.status).toBe('ok');
    expect(body.database).toBe('available');
    expect(body.checks).toMatchObject({ database: { status: 'pass' } });
    memoryStore.close();
  });

  it('a closed database fails liveness with cause unavailable and a runbook', async () => {
    const { app, memoryStore } = appWith();
    memoryStore.close();
    const res = await app.request('/health');
    expect(res.status).toBe(503);
    const body: { status: string; checks: { database: { status: string; cause?: string; runbook?: string } } } = await res.json();
    expect(body.status).toBe('unhealthy');
    expect(body.checks.database.status).toBe('fail');
    expect(body.checks.database.cause).toBe('unavailable');
    expect(body.checks.database.runbook).toBeTruthy();
  });
});

describe('#451 truthful readiness', () => {
  it('a mute connected socket is unready and reports the episode age', async () => {
    const { app, memoryStore } = appWith({ state: 'connected' });
    makeMute(memoryStore);
    const res = await app.request('/readyz');
    expect(res.status).toBe(503);
    const body: {
      status: string;
      checks: { transport: { mute: { mute: boolean; episodeAgeMs: number; unackedCount: number } } };
      failures: { check: string; cause: string; runbook: string }[];
    } = await res.json();
    expect(body.status).toBe('unready');
    expect(body.checks.transport.mute.mute).toBe(true);
    expect(body.checks.transport.mute.unackedCount).toBe(2);
    expect(body.checks.transport.mute.episodeAgeMs).toBeGreaterThan(2 * 60 * MIN);
    const failure = body.failures.find((f) => f.check === 'transport.mute');
    expect(failure?.cause).toBe('degraded');
    expect(failure?.runbook).toBeTruthy();
    memoryStore.close();
  });

  it('a healthy connected socket stays ready and surfaces ledger ages', async () => {
    const { app, memoryStore } = appWith({ state: 'connected' });
    const res = await app.request('/readyz');
    expect(res.status).toBe(200);
    const body: {
      checks: { ledger: { oldestUncertainAgeMs: number; oldestPendingInboundAgeMs: number } };
      failures: unknown[];
    } = await res.json();
    expect(body.checks.ledger.oldestUncertainAgeMs).toBe(0);
    expect(body.checks.ledger.oldestPendingInboundAgeMs).toBe(0);
    expect(body.failures).toEqual([]);
    memoryStore.close();
  });

  it('a socket stuck in connecting past the deadline is unready with a stuck failure', async () => {
    const { app, memoryStore } = appWith({ state: 'connecting', stateAgeMs: 10 * MIN });
    const store = memoryStore.getTransportHealthStore();
    store.recordState('connecting', Date.now() - 10 * MIN);
    const res = await app.request('/readyz');
    expect(res.status).toBe(503);
    const body: { failures: { check: string; cause: string }[] } = await res.json();
    expect(body.failures.some((f) => f.check === 'transport.stuck-connecting')).toBe(true);
    memoryStore.close();
  });

  it('a disconnected socket fails with cause unavailable, not a bare string', async () => {
    const { app, memoryStore } = appWith({ state: 'disconnected' });
    const res = await app.request('/readyz');
    expect(res.status).toBe(503);
    const body: { failures: { check: string; cause: string; runbook: string }[] } = await res.json();
    const failure = body.failures.find((f) => f.check === 'transport');
    expect(failure?.cause).toBe('unavailable');
    expect(failure?.runbook).toBeTruthy();
    memoryStore.close();
  });

  it('Meta mode is no longer unconditionally ready: webhook silence + transport failures is unready', async () => {
    const { app, memoryStore } = appWith({ transportMode: 'meta-cloud' });
    const now = Date.now();
    const store = memoryStore.getTransportHealthStore();
    store.recordState('meta-cloud', now - 3 * 60 * MIN);
    store.recordInbound(now - 3 * 60 * MIN);
    const ledger = memoryStore.getSendLedger();
    for (const [index, ago] of [30 * MIN, 10 * MIN].entries()) {
      const intent = ledger.createIntent({
        sourceKind: 'ui', sourceId: `meta-mute-${index}`, sourceRevision: 1,
        actionKind: 'text', chatId: '15550001111@s.whatsapp.net', text: 'probe',
        policyRevision: 1,
      }, now - ago - MIN);
      const claimed = ledger.claim(intent.id, 'test-owner', now - ago - 1000, 30_000);
      if (!claimed) throw new Error('claim failed');
      expect(ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id, now - ago)).toBe(true);
      ledger.uncertain(intent.id, claimed.attempt.id, 'meta_meta_side_500', now - ago + 1000);
    }
    const res = await app.request('/readyz');
    expect(res.status).toBe(503);
    const body: { checks: { transport: { mute: { mute: boolean } } } } = await res.json();
    expect(body.checks.transport.mute.mute).toBe(true);
    memoryStore.close();
  });

  it('health payloads never carry message targets (no chat ids or phone numbers)', async () => {
    const { app, memoryStore } = appWith({ state: 'connected' });
    makeMute(memoryStore);
    for (const path of ['/health', '/readyz']) {
      const res = await app.request(path);
      const text = await res.text();
      expect(text).not.toContain('15550001111');
      expect(text).not.toContain('@s.whatsapp.net');
    }
    memoryStore.close();
  });

  it('a closed database fails readiness with cause unavailable', async () => {
    const { app, memoryStore } = appWith({ state: 'connected' });
    memoryStore.close();
    const res = await app.request('/readyz');
    expect(res.status).toBe(503);
    const body: { failures: { check: string; cause: string }[] } = await res.json();
    expect(body.failures.some((f) => f.check === 'database' && f.cause === 'unavailable')).toBe(true);
  });
});
