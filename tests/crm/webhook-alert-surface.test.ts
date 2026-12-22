import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CrmStore } from '../../src/crm/crm-store';
import { classifyWebhookFailure } from '../../src/crm/webhook-dispatcher';
import {
  classifyWebhookHttpStatus,
  WEBHOOK_PERMANENT_HTTP_STATUSES,
} from '../../src/domain/failure-classification';
import type { WebhookAlert } from '../../src/crm/types';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster, type SSEMessage } from '../../src/server/sse';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';
import { runDoctor, type DoctorProbes } from '../../src/doctor';

const T0 = 1_700_000_000_000;
const noJitter = () => 0.5;

function makeStore(): { db: Database; store: CrmStore; endpointId: string } {
  const db = new Database(':memory:');
  const store = new CrmStore(db);
  const { endpoint } = store.createWebhook('https://example.com/hook', ['contact.tagged']);
  return { db, store, endpointId: endpoint.id };
}

function stubFetch(respond: () => Response): typeof fetch {
  return async () => respond();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrow an SSE/HTTP payload to the alert fields the assertions need. */
function alertPayloadOf(data: unknown): { id: string; endpointId: string; kind: string; active: number } {
  if (!isRecord(data) || !isRecord(data.alert) || !isRecord(data.summary)) {
    throw new Error('expected an alert payload with alert + summary');
  }
  const { id, endpointId, kind } = data.alert;
  const { active } = data.summary;
  if (typeof id !== 'string' || typeof endpointId !== 'string' || typeof kind !== 'string' || typeof active !== 'number') {
    throw new Error('alert payload fields have unexpected types');
  }
  return { id, endpointId, kind, active };
}

async function tripBreaker(store: CrmStore): Promise<void> {
  const fetchImpl = stubFetch(() => new Response('boom', { status: 500 }));
  for (let i = 0; i < 5; i += 1) {
    store.enqueueWebhookEvent('contact.tagged', { chatId: String(i) }, { now: T0 + i });
  }
  await store.drainDueWebhookDeliveries({ now: T0 + 10, fetchImpl, random: noJitter });
}

describe('shared webhook HTTP-status classification (#453 fold-in)', () => {
  test('parity: shared classifier matches the legacy permanent set for every status', () => {
    const legacyPermanent = new Set([400, 401, 403, 404, 410, 422]);
    expect([...WEBHOOK_PERMANENT_HTTP_STATUSES].toSorted((a, b) => a - b)).toEqual(
      [...legacyPermanent].toSorted((a, b) => a - b),
    );
    for (let status = 100; status <= 599; status += 1) {
      const expected = legacyPermanent.has(status) ? 'permanent' : 'transient';
      expect(classifyWebhookHttpStatus(status)).toBe(expected);
      // The dispatcher delegates to the shared classifier: no drift possible.
      expect(classifyWebhookFailure(status)).toBe(expected);
    }
    expect(classifyWebhookHttpStatus(undefined)).toBe('transient');
    expect(classifyWebhookFailure(undefined)).toBe('transient');
  });

  test('SSRF block reasons keep their dispatcher-level semantics', () => {
    expect(classifyWebhookFailure(undefined, 'dns_resolution_failed')).toBe('transient');
    expect(classifyWebhookFailure(200, 'dns_private_address')).toBe('permanent');
  });
});

describe('webhook alert lifecycle sinks (#453 remainder)', () => {
  test('breaker trip raises exactly one alert; recovery resolves it through the resolved sink', async () => {
    const { store, endpointId } = makeStore();
    const raised: WebhookAlert[] = [];
    const resolved: WebhookAlert[] = [];
    store.onWebhookAlert = (alert) => raised.push(alert);
    store.onWebhookAlertResolved = (alert) => resolved.push(alert);

    await tripBreaker(store);
    expect(raised.filter((a) => a.kind === 'circuit_open')).toHaveLength(1);
    expect(resolved).toHaveLength(0);
    expect(store.webhookAlertSummary().active).toBeGreaterThanOrEqual(1);

    const healthy = stubFetch(() => new Response('ok', { status: 200 }));
    await store.resumeWebhookEndpoint(endpointId, { now: T0 + 180_000, fetchImpl: healthy, random: noJitter });

    const circuitResolved = resolved.filter((a) => a.kind === 'circuit_open');
    expect(circuitResolved).toHaveLength(1);
    expect(circuitResolved[0]?.endpointId).toBe(endpointId);
    expect(circuitResolved[0]?.resolvedAt).toBe(T0 + 180_000);
    expect(store.webhookAlertSummary().active).toBe(0);
  });

  test('alert storm dedupe: many dead-letters raise one alert and resolve once', async () => {
    const { store, endpointId } = makeStore();
    const raised: WebhookAlert[] = [];
    const resolved: WebhookAlert[] = [];
    store.onWebhookAlert = (alert) => raised.push(alert);
    store.onWebhookAlertResolved = (alert) => resolved.push(alert);

    const gone = stubFetch(() => new Response('gone', { status: 410 }));
    for (let i = 0; i < 6; i += 1) {
      store.enqueueWebhookEvent('contact.tagged', { chatId: String(i) }, { now: T0 + i });
    }
    await store.drainDueWebhookDeliveries({ now: T0 + 10, fetchImpl: gone, random: noJitter });
    expect(raised.filter((a) => a.kind === 'dead_letter')).toHaveLength(1);

    // Re-arm: after recovery resolves, a fresh failure raises a new alert.
    // The dead-letter storm also tripped the breaker, so recovery goes
    // through the half-open resume probe.
    const healthy = stubFetch(() => new Response('ok', { status: 200 }));
    store.enqueueWebhookEvent('contact.tagged', { chatId: 'ok' }, { now: T0 + 20 });
    await store.resumeWebhookEndpoint(endpointId, { now: T0 + 21, fetchImpl: healthy, random: noJitter });
    expect(resolved.filter((a) => a.kind === 'dead_letter')).toHaveLength(1);

    store.enqueueWebhookEvent('contact.tagged', { chatId: 'again' }, { now: T0 + 30 });
    await store.drainDueWebhookDeliveries({ now: T0 + 31, fetchImpl: gone, random: noJitter });
    expect(raised.filter((a) => a.kind === 'dead_letter')).toHaveLength(2);
    const stillActive = store.listWebhookAlerts().filter((a) => !a.resolvedAt);
    expect(stillActive).toHaveLength(1);
    expect(stillActive[0]?.endpointId).toBe(endpointId);
  });

  test('a throwing resolved sink never breaks delivery bookkeeping', async () => {
    const { store, endpointId } = makeStore();
    store.onWebhookAlertResolved = () => {
      throw new Error('sink down');
    };
    await tripBreaker(store);
    const healthy = stubFetch(() => new Response('ok', { status: 200 }));
    const resumed = await store.resumeWebhookEndpoint(endpointId, {
      now: T0 + 180_000,
      fetchImpl: healthy,
      random: noJitter,
    });
    expect(resumed?.endpoint.paused).toBe(false);
    expect(store.listWebhookAlerts().every((a) => a.resolvedAt !== undefined)).toBe(true);
  });
});

describe('webhook alert acknowledgement (#453 remainder)', () => {
  test('acknowledge mutes without resolving; dedupe still holds; summary splits counts', async () => {
    const { store } = makeStore();
    const raised: WebhookAlert[] = [];
    const acknowledged: WebhookAlert[] = [];
    store.onWebhookAlert = (alert) => raised.push(alert);
    store.onWebhookAlertAcknowledged = (alert) => acknowledged.push(alert);

    await tripBreaker(store);
    const alert = store.listWebhookAlerts().find((a) => a.kind === 'circuit_open' && !a.resolvedAt);
    expect(alert).toBeDefined();
    if (!alert) return;

    const acked = store.acknowledgeWebhookAlert(alert.id, T0 + 100);
    expect(acked?.acknowledgedAt).toBe(T0 + 100);
    expect(acked?.resolvedAt).toBeUndefined();
    expect(acknowledged).toHaveLength(1);

    const summary = store.webhookAlertSummary();
    expect(summary.acknowledged).toBe(1);
    expect(summary.active).toBe(0);

    // Idempotent: a second acknowledge keeps the first timestamp, no new sink call.
    const again = store.acknowledgeWebhookAlert(alert.id, T0 + 200);
    expect(again?.acknowledgedAt).toBe(T0 + 100);
    expect(acknowledged).toHaveLength(1);

    // Acknowledged alerts still dedupe: no fresh raise while unresolved.
    const before = raised.length;
    const gone = stubFetch(() => new Response('boom', { status: 500 }));
    await store.drainDueWebhookDeliveries({ now: T0 + 300, fetchImpl: gone, random: noJitter });
    expect(raised.length).toBe(before);
  });

  test('acknowledging a resolved or unknown alert returns null', async () => {
    const { store, endpointId } = makeStore();
    expect(store.acknowledgeWebhookAlert('no-such-alert', T0)).toBeNull();

    await tripBreaker(store);
    const alert = store.listWebhookAlerts().find((a) => a.kind === 'circuit_open');
    expect(alert).toBeDefined();
    if (!alert) return;
    const healthy = stubFetch(() => new Response('ok', { status: 200 }));
    await store.resumeWebhookEndpoint(endpointId, { now: T0 + 180_000, fetchImpl: healthy, random: noJitter });
    expect(store.acknowledgeWebhookAlert(alert.id, T0 + 190_000)).toBeNull();
  });

  test('overview reports unacknowledged active alerts for the dashboard badge', async () => {
    const { store } = makeStore();
    expect(store.getOverview([]).activeWebhookAlerts).toBe(0);
    await tripBreaker(store);
    expect(store.getOverview([]).activeWebhookAlerts).toBeGreaterThanOrEqual(1);
    const alert = store.listWebhookAlerts().find((a) => !a.resolvedAt);
    if (!alert) throw new Error('expected an active alert');
    store.acknowledgeWebhookAlert(alert.id, T0 + 100);
    const remaining = store.listWebhookAlerts().filter((a) => !a.resolvedAt && !a.acknowledgedAt);
    expect(store.getOverview([]).activeWebhookAlerts).toBe(remaining.length);
  });
});

describe('webhook alert owner surface over HTTP + SSE (#453 remainder)', () => {
  test('breaker trip broadcasts exactly one SSE alert; recovery broadcasts resolved; acknowledge route mutes', async () => {
    const mem = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const moderator = new ModeratorAgent(
      llmProviderFromGeminiStub({
        generateContent: async () => {
          throw new Error('Unexpected Gemini call in CRM test');
        },
      }),
      mem,
    );
    const sse = new SSEBroadcaster();
    const events: SSEMessage[] = [];
    sse.subscribe((msg) => events.push(msg));
    const app = createApiServer({ memoryStore: mem, moderatorAgent: moderator, sse });
    try {
      const crm = mem.getCrmStore();
      const { endpoint } = crm.createWebhook('https://example.com/hook', ['contact.tagged']);
      await tripBreaker(crm);

      const raisedEvents = events.filter((e) => e.event === 'crm_webhook_alert');
      const circuitEvents = raisedEvents.filter((e) => alertPayloadOf(e.data).kind === 'circuit_open');
      expect(circuitEvents).toHaveLength(1);
      const payload = alertPayloadOf(circuitEvents[0]?.data);
      expect(payload.endpointId).toBe(endpoint.id);
      expect(payload.active).toBeGreaterThanOrEqual(1);
      // The stream never carries the endpoint URL or secret.
      expect(JSON.stringify(circuitEvents[0]?.data)).not.toContain('example.com');

      // /api/status carries the counts for the owner's first paint.
      const statusRes = await app.request('/api/status');
      expect(statusRes.status).toBe(200);
      const status: unknown = await statusRes.json();
      if (!isRecord(status) || !isRecord(status.webhookAlerts) || typeof status.webhookAlerts.active !== 'number') {
        throw new Error('status payload is missing webhookAlerts.active');
      }
      expect(status.webhookAlerts.active).toBeGreaterThanOrEqual(1);

      // Acknowledge over HTTP: 200 once, idempotent, 404 for unknown.
      const alertId = payload.id;
      const ackRes = await app.request(`/api/crm/webhooks/alerts/${alertId}/acknowledge`, { method: 'POST' });
      expect(ackRes.status).toBe(200);
      const ackBody: unknown = await ackRes.json();
      if (!isRecord(ackBody) || !isRecord(ackBody.alert) || typeof ackBody.alert.acknowledgedAt !== 'number') {
        throw new Error('acknowledge payload is missing alert.acknowledgedAt');
      }
      const ackAgain = await app.request(`/api/crm/webhooks/alerts/${alertId}/acknowledge`, { method: 'POST' });
      expect(ackAgain.status).toBe(200);
      const ackMissing = await app.request('/api/crm/webhooks/alerts/nope/acknowledge', { method: 'POST' });
      expect(ackMissing.status).toBe(404);

      // Recovery broadcasts the resolved event and zeroes the active count.
      const healthy = stubFetch(() => new Response('ok', { status: 200 }));
      await crm.resumeWebhookEndpoint(endpoint.id, { now: T0 + 180_000, fetchImpl: healthy, random: noJitter });
      const resolvedEvents = events.filter((e) => e.event === 'crm_webhook_alert_resolved');
      expect(resolvedEvents.some((e) => alertPayloadOf(e.data).kind === 'circuit_open')).toBe(true);
      const lastResolved = alertPayloadOf(resolvedEvents[resolvedEvents.length - 1]?.data);
      expect(lastResolved.active).toBe(0);

      // Acknowledging after resolution is a 404, not a silent success.
      const ackResolved = await app.request(`/api/crm/webhooks/alerts/${alertId}/acknowledge`, { method: 'POST' });
      expect(ackResolved.status).toBe(404);
    } finally {
      mem.close();
    }
  });
});

const doctorBase = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
  bunVersion: '1.4.5',
  env: { GEMINI_API_KEY: 'k' },
  openStorage: () => 2,
  uiBuilt: () => true,
  gcloudAuthenticated: async () => false,
  sessionPaired: () => true,
  ...over,
});

describe('doctor webhook alert check (#453 remainder)', () => {
  const base = doctorBase;

  test('active alerts warn (never fail) and name the recovery path', async () => {
    const report = await runDoctor(
      base({ webhookAlerts: () => ({ active: 2, acknowledged: 1, oldestActiveAgeMs: 42 * 60_000 }) }),
    );
    const check = report.checks.find((c) => c.id === 'crm-webhook-alerts');
    expect(check?.level).toBe('warn');
    expect(check?.label).toContain('2 CRM webhook alert(s)');
    expect(check?.detail).toContain('resolve automatically on recovery');
    expect(report.exitCode).toBe(0);
  });

  test('acknowledged-only and clean states pass; a throwing probe warns', async () => {
    const acked = await runDoctor(base({ webhookAlerts: () => ({ active: 0, acknowledged: 3 }) }));
    expect(acked.checks.find((c) => c.id === 'crm-webhook-alerts')?.level).toBe('pass');
    const clean = await runDoctor(base({ webhookAlerts: () => ({ active: 0, acknowledged: 0 }) }));
    expect(clean.checks.find((c) => c.id === 'crm-webhook-alerts')?.label).toContain('No active');
    const broken = await runDoctor(
      base({
        webhookAlerts: () => {
          throw new Error('db locked');
        },
      }),
    );
    expect(broken.checks.find((c) => c.id === 'crm-webhook-alerts')?.level).toBe('warn');
    const absent = await runDoctor(base());
    expect(absent.checks.find((c) => c.id === 'crm-webhook-alerts')).toBeUndefined();
  });
});
