import { describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CrmStore } from '../../src/crm/crm-store';
import {
  classifyWebhookFailure,
  nextWebhookRetryDelayMs,
  parseRetryAfterMs,
  signWebhookPayload,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_LADDER_MS,
} from '../../src/crm/webhook-dispatcher';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const T0 = 1_700_000_000_000;
const noJitter = () => 0.5;

function mustId(value: string | undefined): string {
  if (!value) throw new Error('expected an id');
  return value;
}

function makeStore(): { db: Database; store: CrmStore; endpointId: string; secret: string } {
  const db = new Database(':memory:');
  const store = new CrmStore(db);
  const { endpoint, secret } = store.createWebhook('https://example.com/hook', ['contact.tagged']);
  return { db, store, endpointId: endpoint.id, secret };
}

interface FetchCall {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function stubFetch(
  respond: (call: FetchCall, index: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? init.body : '';
    const call: FetchCall = { url: String(input), headers, body };
    calls.push(call);
    return respond(call, calls.length - 1);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('webhook retry policy (pure)', () => {
  test('ladder is 1m/5m/15m/1h/6h and exhausts after max attempts', () => {
    expect([...WEBHOOK_RETRY_LADDER_MS]).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
    expect(nextWebhookRetryDelayMs(1, { random: noJitter })).toBe(60_000);
    expect(nextWebhookRetryDelayMs(2, { random: noJitter })).toBe(300_000);
    expect(nextWebhookRetryDelayMs(5, { random: noJitter })).toBe(21_600_000);
    expect(nextWebhookRetryDelayMs(WEBHOOK_MAX_ATTEMPTS, { random: noJitter })).toBeUndefined();
  });

  test('jitter stays within ±20% of the ladder step', () => {
    expect(nextWebhookRetryDelayMs(1, { random: () => 0 })).toBe(48_000);
    expect(nextWebhookRetryDelayMs(1, { random: () => 1 })).toBe(72_000);
  });

  test('Retry-After is honored and capped at 1h, never faster than the ladder', () => {
    expect(nextWebhookRetryDelayMs(1, { random: noJitter, retryAfterMs: 120_000 })).toBe(120_000);
    expect(nextWebhookRetryDelayMs(1, { random: noJitter, retryAfterMs: 99_999_000 })).toBe(3_600_000);
    expect(nextWebhookRetryDelayMs(1, { random: noJitter, retryAfterMs: 5_000 })).toBe(60_000);
  });

  test('parseRetryAfterMs handles seconds and HTTP-date forms', () => {
    expect(parseRetryAfterMs('120', T0)).toBe(120_000);
    expect(parseRetryAfterMs(new Date(T0 + 90_000).toUTCString(), T0)).toBe(90_000);
    expect(parseRetryAfterMs(null, T0)).toBeUndefined();
    expect(parseRetryAfterMs('garbage', T0)).toBeUndefined();
  });

  test('permanent statuses are exactly 400/401/403/404/410/422; the rest is transient', () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
      expect(classifyWebhookFailure(status)).toBe('permanent');
    }
    for (const status of [408, 409, 425, 429, 500, 502, 503]) {
      expect(classifyWebhookFailure(status)).toBe('transient');
    }
    expect(classifyWebhookFailure(undefined)).toBe('transient');
  });
});

describe('durable webhook delivery ledger', () => {
  test('enqueue persists payload before any network call; a fresh store instance drains it (crash safety)', async () => {
    const { db, store, endpointId } = makeStore();
    const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: '123', tag: 'vip' }, { now: T0 });
    expect(queued?.state).toBe('pending');
    expect(queued?.attemptCount).toBe(0);

    // Simulate process death + restart: a new store over the same database.
    const restarted = new CrmStore(db);
    const { fetchImpl, calls } = stubFetch(() => new Response('ok', { status: 200 }));
    const summary = await restarted.drainDueWebhookDeliveries({ now: T0 + 1_000, fetchImpl, random: noJitter });
    expect(summary.delivered).toBe(1);
    expect(calls.length).toBe(1);
    // #492: the signed body carries the versioned envelope; legacy fields
    // stay readable at data.<field> exactly as before.
    const deliveredBody: unknown = JSON.parse(calls[0]?.body ?? '{}');
    if (deliveredBody === null || typeof deliveredBody !== 'object' || Array.isArray(deliveredBody)) {
      throw new Error('expected delivered body object');
    }
    const bodyRecord = Object.fromEntries(Object.entries(deliveredBody));
    expect(bodyRecord.version).toBe(1);
    expect(bodyRecord.source).toBe('crm');
    const bodyData = bodyRecord.data;
    if (bodyData === null || typeof bodyData !== 'object' || Array.isArray(bodyData)) {
      throw new Error('expected delivered body data object');
    }
    const dataRecord = Object.fromEntries(Object.entries(bodyData));
    expect(dataRecord.chatId).toBe('123');
    expect(dataRecord.tag).toBe('vip');
    expect(dataRecord.data).toEqual({ chatId: '123', tag: 'vip' });

    const [log] = restarted.listWebhookDeliveries(endpointId);
    expect(log?.state).toBe('delivered');
    expect(log?.ok).toBe(true);
    expect(log?.attemptCount).toBe(1);
    expect(log?.payload?.chatId).toBe('123');
    expect(log?.payload?.tag).toBe('vip');
    expect(log?.payload?.version).toBe(1);
  });

  test('transient failure follows the ladder and goes dead after max attempts', async () => {
    const { store, endpointId } = makeStore();
    const { fetchImpl, calls } = stubFetch(() => new Response('boom', { status: 500 }));
    const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });

    let now = T0;
    const expectedDelays = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];
    // Attempts 1-4 climb the ladder; attempt 5 trips the circuit-breaker
    // (5 consecutive failures), pausing the endpoint with the delivery
    // still scheduled. The final attempt runs as the resume probe.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const early = await store.drainDueWebhookDeliveries({ now: now - 1, fetchImpl, random: noJitter });
      expect(early.attempted).toBe(0);
      const summary = await store.drainDueWebhookDeliveries({ now, fetchImpl, random: noJitter });
      expect(summary.attempted).toBe(1);
      const [log] = store.listWebhookDeliveries(endpointId);
      expect(log?.attemptCount).toBe(attempt);
      expect(log?.state).toBe('failed');
      expect(log?.nextAttemptAt).toBe(now + (expectedDelays[attempt - 1] ?? 0));
      now = log?.nextAttemptAt ?? now;
    }
    expect(store.listWebhooks()[0]?.paused).toBe(true);
    const whilePaused = await store.drainDueWebhookDeliveries({ now, fetchImpl, random: noJitter });
    expect(whilePaused.attempted).toBe(0);

    const resumed = await store.resumeWebhookEndpoint(endpointId, { now, fetchImpl, random: noJitter });
    expect(resumed?.probe?.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(resumed?.probe?.state).toBe('dead');
    expect(resumed?.probe?.nextAttemptAt).toBeUndefined();
    expect(resumed?.endpoint.paused).toBe(true);
    expect(calls.length).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(mustId(queued?.id)).toBe(mustId(store.listWebhookDeliveries(endpointId)[0]?.id));
  });

  test('permanent 4xx goes dead in a single attempt', async () => {
    const { store, endpointId } = makeStore();
    const { fetchImpl, calls } = stubFetch(() => new Response('gone', { status: 404 }));
    store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });
    await store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    const [log] = store.listWebhookDeliveries(endpointId);
    expect(log?.state).toBe('dead');
    expect(log?.attemptCount).toBe(1);
    expect(calls.length).toBe(1);
  });

  test('429 Retry-After drives the next attempt time, capped at 1h', async () => {
    const { store, endpointId } = makeStore();
    const { fetchImpl } = stubFetch(
      () => new Response('slow down', { status: 429, headers: { 'Retry-After': '99999' } }),
    );
    store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });
    await store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    const [log] = store.listWebhookDeliveries(endpointId);
    expect(log?.state).toBe('failed');
    expect(log?.nextAttemptAt).toBe(T0 + 3_600_000);
  });

  test('each attempt re-signs with a fresh timestamp but keeps a stable delivery id', async () => {
    const { store, secret } = makeStore();
    const { fetchImpl, calls } = stubFetch((_call, i) =>
      i === 0 ? new Response('boom', { status: 500 }) : new Response('ok', { status: 200 }),
    );
    const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: '9' }, { now: T0 });
    await store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    await store.drainDueWebhookDeliveries({ now: T0 + 60_000, fetchImpl, random: noJitter });
    expect(calls.length).toBe(2);
    expect(calls[0]?.headers['x-wa-delivery-id']).toBe(mustId(queued?.id));
    expect(calls[1]?.headers['x-wa-delivery-id']).toBe(mustId(queued?.id));
    expect(calls[0]?.headers['x-wa-attempt']).toBe('1');
    expect(calls[1]?.headers['x-wa-attempt']).toBe('2');
    expect(calls[0]?.headers['x-wa-timestamp']).not.toBe(calls[1]?.headers['x-wa-timestamp']);
    for (const call of calls) {
      const ts = Number(call.headers['x-wa-timestamp']);
      expect(call.headers['x-wa-signature-256']).toBe(signWebhookPayload(secret, ts, call.body));
    }
  });

  test('duplicate concurrent drains deliver once per attempt (lease claim)', async () => {
    const { store } = makeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchImpl, calls } = stubFetch(async () => {
      await gate;
      return new Response('ok', { status: 200 });
    });
    store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });
    const first = store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    const second = store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.attempted + b.attempted).toBe(1);
    expect(calls.length).toBe(1);
  });

  test('a paused request does not reserve rows the worker has not reached', async () => {
    const { db, store } = makeStore();
    const [first] = store.enqueueWebhookEvent('contact.tagged', { chatId: 'one' }, { now: T0 });
    const [second] = store.enqueueWebhookEvent('contact.tagged', { chatId: 'two' }, { now: T0 + 1 });
    const begun = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    const pausedFetch = stubFetch(() => {
      begun.resolve();
      return release.promise;
    });
    const fresh = stubFetch(() => new Response(null, { status: 204 }));
    const paused = store.drainDueWebhookDeliveries({ now: T0 + 1, fetchImpl: pausedFetch.fetchImpl });
    try {
      await begun.promise;
      const result = await store.drainDueWebhookDeliveries({ now: T0 + 1, fetchImpl: fresh.fetchImpl });
      expect(result.logs.map(log => log.id)).toEqual([mustId(second?.id)]);
      expect(store.getWebhookDelivery(mustId(first?.id))?.state).toBe('pending');
    } finally {
      release.resolve(new Response(null, { status: 204 }));
      await paused;
      db.close();
    }
  });

  test('an exhausted lease is retired rather than sent a seventh time', async () => {
    const { db, store } = makeStore();
    try {
      const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: 'one' }, { now: T0 });
      const id = mustId(queued?.id);
      db.run("UPDATE crm_webhook_deliveries SET claim_token = 'expired', claim_until = ?, attempt_count = ? WHERE id = ?", [T0 + 1, WEBHOOK_MAX_ATTEMPTS, id]);
      const { fetchImpl, calls } = stubFetch(() => new Response(null, { status: 204 }));
      expect((await store.drainDueWebhookDeliveries({ now: T0 + 2, fetchImpl })).attempted).toBe(0);
      expect(calls).toHaveLength(0);
      expect(store.getWebhookDelivery(id)).toMatchObject({ state: 'dead', attemptCount: WEBHOOK_MAX_ATTEMPTS });
    } finally {
      db.close();
    }
  });

  test('a late result cannot replace a newer delivery outcome', async () => {
    const { db, store } = makeStore();
    const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: 'one' }, { now: T0 });
    const begun = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    const oldFetch = stubFetch(() => {
      begun.resolve();
      return release.promise;
    });
    const freshFetch = stubFetch(() => new Response(null, { status: 204 }));
    const stale = store.drainDueWebhookDeliveries({ now: T0, fetchImpl: oldFetch.fetchImpl });
    try {
      await begun.promise;
      expect((await store.drainDueWebhookDeliveries({ now: T0 + 31_000, fetchImpl: freshFetch.fetchImpl })).delivered).toBe(1);
      release.resolve(new Response(null, { status: 500 }));
      await stale;
      expect(store.getWebhookDelivery(mustId(queued?.id))).toMatchObject({ state: 'delivered', attemptCount: 2 });
    } finally {
      release.resolve(new Response(null, { status: 500 }));
      await stale;
      db.close();
    }
  });

  test('an expired claim lease is reclaimed and the stuck attempt counts', async () => {
    const { db, store, endpointId } = makeStore();
    const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });
    // Simulate a worker that claimed the row and died mid-delivery.
    db.query(
      `UPDATE crm_webhook_deliveries SET claim_token = 'dead-worker', claim_until = ?, attempt_count = 1 WHERE id = ?`,
    ).run(T0 + 30_000, mustId(queued?.id));
    const { fetchImpl, calls } = stubFetch(() => new Response('ok', { status: 200 }));
    const summary = await store.drainDueWebhookDeliveries({ now: T0 + 31_000, fetchImpl, random: noJitter });
    expect(summary.delivered).toBe(1);
    expect(calls.length).toBe(1);
    expect(store.listWebhookDeliveries(endpointId)[0]?.attemptCount).toBe(2);
  });

  test('queued deliveries older than 24h go dead without a fetch', async () => {
    const { store, endpointId } = makeStore();
    const { fetchImpl, calls } = stubFetch(() => new Response('ok', { status: 200 }));
    store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });
    const summary = await store.drainDueWebhookDeliveries({ now: T0 + 25 * 3_600_000, fetchImpl, random: noJitter });
    expect(summary.expired).toBe(1);
    expect(calls.length).toBe(0);
    expect(store.listWebhookDeliveries(endpointId)[0]?.state).toBe('dead');
    expect(store.listWebhookAlerts().some((a) => a.kind === 'dead_letter' && !a.resolvedAt)).toBe(true);
  });
});

describe('endpoint circuit-breaker', () => {
  test('resuming a paused endpoint allows only the probe until it succeeds', async () => {
    const { db, store, endpointId } = makeStore();
    store.enqueueWebhookEvent('contact.tagged', { chatId: 'one' }, { now: T0 });
    store.enqueueWebhookEvent('contact.tagged', { chatId: 'two' }, { now: T0 });
    db.run("UPDATE crm_webhook_endpoints SET paused_at = ?, paused_reason = 'circuit_breaker', failure_count = 5 WHERE id = ?", [T0, endpointId]);
    const begun = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    const probeFetch = stubFetch(() => {
      begun.resolve();
      return release.promise;
    });
    const ordinary = stubFetch(() => new Response(null, { status: 204 }));
    const resuming = store.resumeWebhookEndpoint(endpointId, { now: T0 + 1, fetchImpl: probeFetch.fetchImpl });
    try {
      await begun.promise;
      expect((await store.drainDueWebhookDeliveries({ now: T0 + 2, fetchImpl: ordinary.fetchImpl })).attempted).toBe(0);
      expect((await store.resumeWebhookEndpoint(endpointId, { now: T0 + 2, fetchImpl: ordinary.fetchImpl }))?.endpoint.paused).toBe(true);
      expect(ordinary.calls).toHaveLength(0);
      release.resolve(new Response(null, { status: 204 }));
      expect((await resuming)?.endpoint.paused).toBe(false);
      expect((await store.drainDueWebhookDeliveries({ now: T0 + 3, fetchImpl: ordinary.fetchImpl })).delivered).toBe(1);
    } finally {
      release.resolve(new Response(null, { status: 204 }));
      await resuming;
      db.close();
    }
  });

  test('5 consecutive failures pause the endpoint with one alert; resume probes half-open', async () => {
    const { store, endpointId } = makeStore();
    const alerts: string[] = [];
    store.onWebhookAlert = (alert) => alerts.push(alert.kind);
    let healthy = false;
    const { fetchImpl, calls } = stubFetch(() =>
      healthy ? new Response('ok', { status: 200 }) : new Response('boom', { status: 500 }),
    );

    for (let i = 0; i < 5; i += 1) {
      store.enqueueWebhookEvent('contact.tagged', { chatId: String(i) }, { now: T0 + i });
    }
    await store.drainDueWebhookDeliveries({ now: T0 + 10, fetchImpl, random: noJitter });
    const paused = store.listWebhooks()[0];
    expect(paused?.paused).toBe(true);
    expect(paused?.failureCount).toBeGreaterThanOrEqual(5);
    expect(alerts.filter((k) => k === 'circuit_open').length).toBe(1);

    // While paused, drains make no network calls.
    const callsBefore = calls.length;
    const skipped = await store.drainDueWebhookDeliveries({ now: T0 + 60_000, fetchImpl, random: noJitter });
    expect(skipped.attempted).toBe(0);
    expect(calls.length).toBe(callsBefore);

    // Resume while still unhealthy: the half-open probe fails and re-pauses.
    const failedProbe = await store.resumeWebhookEndpoint(endpointId, { now: T0 + 120_000, fetchImpl, random: noJitter });
    expect(failedProbe?.endpoint.paused).toBe(true);
    expect(failedProbe?.probe?.ok).toBe(false);

    // Resume once healthy: probe succeeds, breaker closes, alert re-arms.
    healthy = true;
    const goodProbe = await store.resumeWebhookEndpoint(endpointId, { now: T0 + 180_000, fetchImpl, random: noJitter });
    expect(goodProbe?.endpoint.paused).toBe(false);
    expect(goodProbe?.endpoint.failureCount).toBe(0);
    expect(goodProbe?.probe?.ok).toBe(true);
    expect(store.listWebhookAlerts().every((a) => a.resolvedAt !== undefined)).toBe(true);
  });

  test('dead-letter alert is deduped per endpoint and re-arms after recovery', async () => {
    const { store, endpointId } = makeStore();
    const { fetchImpl } = stubFetch(() => new Response('gone', { status: 410 }));
    store.enqueueWebhookEvent('contact.tagged', { chatId: '1' }, { now: T0 });
    store.enqueueWebhookEvent('contact.tagged', { chatId: '2' }, { now: T0 });
    await store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    const active = store.listWebhookAlerts().filter((a) => a.kind === 'dead_letter' && !a.resolvedAt);
    expect(active.length).toBe(1);
    expect(active[0]?.endpointId).toBe(endpointId);
    expect(active[0]?.message.length).toBeGreaterThan(10);
  });
});

describe('redrive', () => {
  test('redrive starts a new attempt chain under the same delivery id', async () => {
    const { store, endpointId } = makeStore();
    let healthy = false;
    const { fetchImpl, calls } = stubFetch(() =>
      healthy ? new Response('ok', { status: 200 }) : new Response('gone', { status: 404 }),
    );
    const [queued] = store.enqueueWebhookEvent('contact.tagged', { chatId: '7' }, { now: T0 });
    await store.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });
    expect(store.listWebhookDeliveries(endpointId)[0]?.state).toBe('dead');

    const redriven = store.redriveWebhookDelivery(mustId(queued?.id), { now: T0 + 10_000 });
    expect(redriven?.id).toBe(mustId(queued?.id));
    expect(redriven?.state).toBe('pending');
    expect(redriven?.attemptCount).toBe(0);

    healthy = true;
    await store.drainDueWebhookDeliveries({ now: T0 + 10_000, fetchImpl, random: noJitter });
    expect(store.listWebhookDeliveries(endpointId)[0]?.state).toBe('delivered');
    expect(calls.at(-1)?.headers['x-wa-delivery-id']).toBe(mustId(queued?.id));
    expect(calls.at(-1)?.headers['x-wa-attempt']).toBe('1');

    // A delivered delivery cannot be redriven.
    expect(store.redriveWebhookDelivery(mustId(queued?.id), { now: T0 + 20_000 })).toBeNull();
  });
});

describe('legacy migration', () => {
  test('pre-existing deliveries gain ledger columns; legacy failures are dead and not redrivable', () => {
    const db = new Database(':memory:');
    db.run(`
      CREATE TABLE crm_webhook_endpoints (
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
        events_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        failure_count INTEGER NOT NULL DEFAULT 0, last_triggered_at INTEGER, created_at INTEGER NOT NULL
      );
      CREATE TABLE crm_webhook_deliveries (
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, endpoint_id TEXT NOT NULL, event TEXT NOT NULL,
        status_code INTEGER, ok INTEGER NOT NULL, error TEXT, duration_ms INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      INSERT INTO crm_webhook_endpoints VALUES ('ep1','default','https://example.com/h','whsec_x','["contact.tagged"]',1,1,NULL,${T0});
      INSERT INTO crm_webhook_deliveries VALUES ('ok1','default','ep1','contact.tagged',200,1,NULL,12,${T0});
      INSERT INTO crm_webhook_deliveries VALUES ('bad1','default','ep1','contact.tagged',500,0,'HTTP 500',9,${T0});
    `);
    const store = new CrmStore(db);
    const logs = store.listWebhookDeliveries('ep1');
    expect(logs.find((l) => l.id === 'ok1')?.state).toBe('delivered');
    expect(logs.find((l) => l.id === 'bad1')?.state).toBe('dead');
    expect(logs.find((l) => l.id === 'bad1')?.lastError).toBe('HTTP 500');
    expect(store.redriveWebhookDelivery('bad1', { now: T0 })).toBeNull();
  });
});

describe('dispatch compatibility + API routes', () => {
  test('dispatchWebhookEvent still delivers immediately and reports state', async () => {
    const { store } = makeStore();
    const { fetchImpl } = stubFetch(() => new Response('ok', { status: 200 }));
    const logs = await store.dispatchWebhookEvent('contact.tagged', { chatId: '3' }, { fetchImpl });
    expect(logs[0]?.ok).toBe(true);
    expect(logs[0]?.state).toBe('delivered');
  });

  test('redrive and resume routes work over HTTP', async () => {
    const mem = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const moderator = new ModeratorAgent(
      llmProviderFromGeminiStub({
        generateContent: async () => {
          throw new Error('Unexpected Gemini call in CRM test');
        },
      }),
      mem,
    );
    const app = createApiServer({ memoryStore: mem, moderatorAgent: moderator, sse: new SSEBroadcaster() });
    const crm = mem.getCrmStore();
    const { endpoint } = crm.createWebhook('https://example.com/hook', ['contact.tagged']);
    const { fetchImpl } = stubFetch(() => new Response('gone', { status: 404 }));
    const [queued] = crm.enqueueWebhookEvent('contact.tagged', { chatId: '5' }, { now: T0 });
    await crm.drainDueWebhookDeliveries({ now: T0, fetchImpl, random: noJitter });

    const redriveRes = await app.request(
      `/api/crm/webhooks/${endpoint.id}/deliveries/${queued?.id}/redrive`,
      { method: 'POST' },
    );
    expect(redriveRes.status).toBe(200);
    expect(await redriveRes.json()).toMatchObject({ delivery: { state: 'pending', id: mustId(queued?.id) } });

    const missingRes = await app.request(`/api/crm/webhooks/${endpoint.id}/deliveries/nope/redrive`, {
      method: 'POST',
    });
    expect(missingRes.status).toBe(404);

    const successful = stubFetch(() => new Response(null, { status: 204 }));
    const resumeEndpoint = crm.resumeWebhookEndpoint.bind(crm);
    const resumeSpy = spyOn(crm, 'resumeWebhookEndpoint').mockImplementation(
      (id, options) => resumeEndpoint(id, { ...options, fetchImpl: successful.fetchImpl }),
    );
    try {
      const resumeRes = await app.request(`/api/crm/webhooks/${endpoint.id}/resume`, { method: 'POST' });
      expect(resumeRes.status).toBe(200);
      expect(await resumeRes.json()).toMatchObject({ probe: { state: 'delivered', id: queued?.id } });
    } finally {
      resumeSpy.mockRestore();
      mem.close();
    }
  });
});
