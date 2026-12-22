import { createHmac } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import {
  classifyFailure,
  ARCHIVE_RETRY_LADDER_MS,
  INBOUND_JOB_RETRY_LADDER_MS,
  MAX_ARCHIVE_ATTEMPTS,
  nextRetryDelayMs,
} from '../src/domain/failure-classification';
import {
  WebhookArchiveStore,
  WebhookReplayService,
  sanitizeWebhookHeaders,
  MAX_ARCHIVE_RAW_BYTES,
} from '../src/domain/webhook-archive';
import {
  MetaCloudApi,
  parseMetaWebhookEvents,
  type MetaCloudApiConfig,
  type MetaCloudWebhookEvent,
} from '../src/transport/meta-cloud-api';
import {
  WhatsAppSocketClient,
  sanitizeBaileysRawMessage,
} from '../src/transport/whatsapp-socket';

const phoneNumberId = '12345098765';
const config: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId,
  businessAccountId: 'waba-123',
  accessToken: ['test', 'cloud', 'access'].join('-'),
  appSecret: ['test', 'webhook', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'verify', 'code'].join('-'),
};
const fixedNow = 1_785_000_000_000;

function envelope(value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba-123',
      changes: [{
        field: 'messages',
        value: { metadata: { phone_number_id: phoneNumberId }, ...value },
      }],
    }],
  };
}

function textMessage(id = 'wamid.HBgSMTIzNDU2Nzg5', body = 'hello') {
  return {
    from: '201112223333', id, timestamp: '1785000000', type: 'text', text: { body },
  };
}

function signedRequest(body: string, secret = config.appSecret, extraHeaders: Record<string, string> = {}) {
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return new Request('https://local.example/webhooks/meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature, ...extraHeaders },
    body,
  });
}

function archiveStore() {
  return new WebhookArchiveStore(new Database(':memory:'));
}

function must<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error('expected ' + label);
  return value;
}

describe('failure classification', () => {
  test('permanent: schema, validation, identity, signature, non-429 4xx', () => {
    expect(classifyFailure(new Error('Invalid webhook envelope'))).toBe('permanent');
    expect(classifyFailure({ code: 'signature_invalid' })).toBe('permanent');
    expect(classifyFailure({ code: 'identity_mismatch' })).toBe('permanent');
    expect(classifyFailure({ status: 400 })).toBe('permanent');
    expect(classifyFailure({ status: 403 })).toBe('permanent');
    expect(classifyFailure({ code: 'parser_drop:unsupported_type' })).toBe('permanent');
  });

  test('transient: DB busy, timeout, network, 5xx, 429, and unknown in doubt', () => {
    expect(classifyFailure({ code: 'SQLITE_BUSY' })).toBe('transient');
    expect(classifyFailure(new Error('database is locked'))).toBe('transient');
    expect(classifyFailure({ status: 503 })).toBe('transient');
    expect(classifyFailure({ status: 429 })).toBe('transient');
    expect(classifyFailure(new Error('fetch failed'))).toBe('transient');
    expect(classifyFailure(new Error('something entirely novel'))).toBe('transient');
    expect(classifyFailure(undefined)).toBe('transient');
  });

  test('ladders match the issue: archive 1m/5m/15m/1h, jobs 30s/2m/10m/30m, max 5', () => {
    expect(ARCHIVE_RETRY_LADDER_MS).toEqual([60_000, 300_000, 900_000, 3_600_000]);
    expect(INBOUND_JOB_RETRY_LADDER_MS).toEqual([30_000, 120_000, 600_000, 1_800_000]);
    expect(MAX_ARCHIVE_ATTEMPTS).toBe(5);
    expect(nextRetryDelayMs(ARCHIVE_RETRY_LADDER_MS, 1)).toBe(60_000);
    expect(nextRetryDelayMs(ARCHIVE_RETRY_LADDER_MS, 4)).toBe(3_600_000);
    expect(nextRetryDelayMs(ARCHIVE_RETRY_LADDER_MS, 5)).toBeUndefined();
  });
});

describe('webhook archive store', () => {
  test('sanitizes credential headers but keeps the signature for re-verification', () => {
    const clean = sanitizeWebhookHeaders(new Headers({
      'x-hub-signature-256': 'sha256=abc',
      authorization: 'Bearer secret',
      cookie: 'session=secret',
      'x-api-key': 'secret',
      'content-type': 'application/json',
      'user-agent': 'facebookexternalua',
    }));
    expect(clean['x-hub-signature-256']).toBe('sha256=abc');
    expect(clean['content-type']).toBe('application/json');
    expect(clean.authorization).toBeUndefined();
    expect(clean.cookie).toBeUndefined();
    expect(clean['x-api-key']).toBeUndefined();
  });

  test('records, accepts, processes; identical redelivery dedupes durably', () => {
    const store = archiveStore();
    const first = store.record({
      provider: 'meta-cloud', rawBody: '{"a":1}', headers: {}, receivedAt: fixedNow,
    });
    expect(first.created).toBe(true);
    expect(first.row.status).toBe('received');
    store.markAccepted(first.row.id, true, fixedNow);
    store.markProcessed(first.row.id, fixedNow + 1);
    const again = store.record({
      provider: 'meta-cloud', rawBody: '{"a":1}', headers: {}, receivedAt: fixedNow + 2,
    });
    expect(again.created).toBe(false);
    expect(again.row.id).toBe(first.row.id);
    expect(again.row.status).toBe('processed');
    expect(store.summary(fixedNow).processed).toBe(1);
  });

  test('caps raw body at MAX_ARCHIVE_RAW_BYTES and flags truncation', () => {
    const store = archiveStore();
    const big = 'x'.repeat(MAX_ARCHIVE_RAW_BYTES + 10);
    const { row } = store.record({ provider: 'meta-cloud', rawBody: big, headers: {}, receivedAt: fixedNow });
    expect(row.rawBody.length).toBe(MAX_ARCHIVE_RAW_BYTES);
    expect(row.truncated).toBe(true);
  });

  test('caps multibyte archive text by UTF-8 bytes', () => {
    const store = archiveStore();
    const rawBody = 'ع'.repeat(MAX_ARCHIVE_RAW_BYTES);
    const { row } = store.record({ provider: 'baileys', rawBody, headers: {}, receivedAt: fixedNow });
    expect(Buffer.byteLength(row.rawBody, 'utf8')).toBeLessThanOrEqual(MAX_ARCHIVE_RAW_BYTES);
    expect(row.truncated).toBe(true);
    expect(row.rawBody).not.toContain('�');
  });

  test('transient errors climb the ladder to dead; permanent errors do not auto-replay', () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'meta-cloud', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markAccepted(row.id, true, fixedNow);
    let now = fixedNow;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const updated = store.markAttemptFailed(row.id, 'db busy', 'transient', now);
      if (attempt < 5) {
        expect(updated?.status).toBe('accepted');
        expect(updated?.nextAttemptAt).toBe(now + must(ARCHIVE_RETRY_LADDER_MS[attempt - 1], 'ladder step'));
        now = must(updated, 'updated row').nextAttemptAt;
      } else {
        expect(updated?.status).toBe('dead');
      }
    }
    const perm = store.record({ provider: 'meta-cloud', rawBody: '{"b":2}', headers: {}, receivedAt: fixedNow });
    const failed = store.markAttemptFailed(perm.row.id, 'bad schema', 'permanent', fixedNow);
    expect(failed?.status).toBe('error');
    expect(store.claimDue(fixedNow + 86_400_000, 10).map(r => r.id)).not.toContain(perm.row.id);
  });

  test('rows older than the 6h ingestion window go dead instead of replaying forever', () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'meta-cloud', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markAccepted(row.id, true, fixedNow);
    const updated = store.markAttemptFailed(row.id, 'db busy', 'transient', fixedNow + 6 * 3_600_000 + 1);
    expect(updated?.status).toBe('dead');
    expect(updated?.reasonCode).toBe('ingestion_window_expired');
  });

  test('requeue resurrects dead and error rows for manual replay', () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'meta-cloud', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markAttemptFailed(row.id, 'bad schema', 'permanent', fixedNow);
    const requeued = store.requeue(row.id, fixedNow + 1000);
    expect(requeued?.status).toBe('accepted');
    expect(requeued?.attempts).toBe(0);
    expect(store.claimDue(fixedNow + 1000, 10).map(r => r.id)).toContain(row.id);
    expect(store.requeue('missing-id', fixedNow)).toBeUndefined();
  });

  test('contact links track mentioned chats for export/erasure and prune with the row', () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'meta-cloud', rawBody: '{"c":1}', headers: {}, receivedAt: fixedNow });
    store.linkContacts(row.id, ['201112223333@s.whatsapp.net', '201112223333@s.whatsapp.net', '']);
    store.markProcessed(row.id, fixedNow);
    store.prune(fixedNow + 8 * 86_400_000);
    expect(store.get(row.id)).toBeUndefined();
  });

  test('prune removes old processed rows but keeps recent dead rows', () => {
    const store = archiveStore();
    const old = store.record({ provider: 'meta-cloud', rawBody: '{"old":1}', headers: {}, receivedAt: fixedNow });
    store.markProcessed(old.row.id, fixedNow);
    const dead = store.record({ provider: 'meta-cloud', rawBody: '{"dead":1}', headers: {}, receivedAt: fixedNow });
    store.markAttemptFailed(dead.row.id, 'x', 'permanent', fixedNow);
    store.requeue(dead.row.id, fixedNow);
    for (let i = 0; i < 5; i++) store.markAttemptFailed(dead.row.id, 'db busy', 'transient', fixedNow);
    const pruned = store.prune(fixedNow + 8 * 86_400_000);
    expect(pruned).toBe(1);
    expect(store.get(dead.row.id)?.status).toBe('dead');
  });
});

function archivedClient(store: WebhookArchiveStore, onEvent?: (e: MetaCloudWebhookEvent) => void | Promise<void>): MetaCloudApi {
  return new MetaCloudApi({
    config, now: () => fixedNow, onEvent, archive: store,
  });
}

describe('meta accept-before-ack with archive', () => {
  test('archives raw bytes before processing and marks processed after dispatch', async () => {
    const store = archiveStore();
    const events: MetaCloudWebhookEvent[] = [];
    const client = archivedClient(store, e => { events.push(e); });
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const response = await client.handleWebhookPost(signedRequest(body));
    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    const rows = store.list(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('processed');
    expect(rows[0]?.signatureValid).toBe(true);
    expect(rows[0]?.rawBody).toBe(body);
  });

  test('a transient lane failure keeps the row on the retry ladder over a permanent one (#448 L7)', async () => {
    const store = archiveStore();
    const client = archivedClient(store, (event) => {
      if (!('chatId' in event)) return;
      if (event.chatId.startsWith('201112223333')) throw new Error('schema validation failed');
      throw new Error('database is locked');
    });
    const body = JSON.stringify(envelope({ messages: [
      textMessage('wamid.PERMANENT'),
      { ...textMessage('wamid.TRANSIENT'), from: '201112224444' },
    ] }));
    expect((await client.handleWebhookPost(signedRequest(body))).status).toBe(200);
    const row = must(store.list(10)[0], 'archived row');
    expect(row.status).not.toBe('error');
    expect(row.lastError).toContain('database is locked');
  });

  test('a lane that rejects with undefined still keeps the row on the retry ladder', async () => {
    const store = archiveStore();
    const nullish: unknown = undefined;
    const client = archivedClient(store, async (event) => {
      if (!('chatId' in event)) return;
      if (event.chatId.startsWith('201112223333')) throw new Error('schema validation failed');
      await Promise.reject(nullish);
    });
    const body = JSON.stringify(envelope({ messages: [
      textMessage('wamid.PERMANENT'),
      { ...textMessage('wamid.NULLISH'), from: '201112224444' },
    ] }));
    expect((await client.handleWebhookPost(signedRequest(body))).status).toBe(200);
    const row = must(store.list(10)[0], 'archived row');
    // Scheduled for its first retry: not processed, not dead, not parked as error.
    expect(row.status).toBe('accepted');
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).toBe(fixedNow + must(nextRetryDelayMs(ARCHIVE_RETRY_LADDER_MS, 1), 'first retry delay'));
  });

  test('distinguishes a live delivery from an archive retry for transport liveness', async () => {
    const store = archiveStore();
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const origins: Array<string | undefined> = [];
    const client = new MetaCloudApi({
      config, now: () => fixedNow, archive: store,
      onEvent: (_event, origin?: string) => {
        origins.push(origin);
        if (origins.length === 1) throw new Error('synthetic transient failure');
      },
    });
    expect((await client.handleWebhookPost(signedRequest(body))).status).toBe(200);
    const accepted = must(store.list(10, 'accepted')[0], 'accepted row');
    expect(await client.replayArchived(accepted.id)).toBe('processed');
    expect(origins).toEqual(['live', 'archive']);
  });

  test('signature failure leaves a forensic error row and still returns 401', async () => {
    const store = archiveStore();
    const client = archivedClient(store, () => {});
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const response = await client.handleWebhookPost(signedRequest(body, 'wrong-secret'));
    expect(response.status).toBe(401);
    const rows = store.list(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('error');
    expect(rows[0]?.signatureValid).toBe(false);
    expect(rows[0]?.reasonCode).toBe('signature_invalid');
  });

  test('forged first delivery cannot poison the authenticated replay signature', async () => {
    const store = archiveStore();
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    let fail = true;
    const events: MetaCloudWebhookEvent[] = [];
    const client = archivedClient(store, e => { if (fail) throw new Error('database is locked'); events.push(e); });
    expect((await client.handleWebhookPost(signedRequest(body, 'wrong-secret'))).status).toBe(401);
    expect((await client.handleWebhookPost(signedRequest(body))).status).toBe(200);
    const accepted = must(store.list(10, 'accepted')[0], 'accepted row');
    fail = false;
    expect(await client.replayArchived(accepted.id)).toBe('processed');
    expect(events).toHaveLength(1);
  });

  test('forged duplicate cannot downgrade an accepted authenticated delivery', async () => {
    const store = archiveStore();
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const client = archivedClient(store, () => { throw new Error('database is locked'); });
    expect((await client.handleWebhookPost(signedRequest(body))).status).toBe(200);
    const accepted = must(store.list(10, 'accepted')[0], 'accepted row');
    expect((await client.handleWebhookPost(signedRequest(body, 'wrong-secret'))).status).toBe(401);
    expect(store.get(accepted.id)?.status).toBe('accepted');
    expect(store.get(accepted.id)?.signatureValid).toBe(true);
  });

  test('manual replay of processed archive does not dispatch after restart', async () => {
    const store = archiveStore();
    const events: MetaCloudWebhookEvent[] = [];
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    expect((await archivedClient(store, e => { events.push(e); }).handleWebhookPost(signedRequest(body))).status).toBe(200);
    const row = must(store.list(1)[0], 'processed row');
    expect(await archivedClient(store, e => { events.push(e); }).replayArchived(row.id)).toBe('skipped');
    expect(events).toHaveLength(1);
  });

  test('archive-write failure returns 503 so the provider redelivers', async () => {
    const brokenDb = new Database(':memory:');
    const broken = new WebhookArchiveStore(brokenDb);
    brokenDb.close(); // every archive write now fails, like a dead disk
    const client = new MetaCloudApi({ config, now: () => fixedNow, onEvent: () => {}, archive: broken });
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const response = await client.handleWebhookPost(signedRequest(body));
    expect(response.status).toBe(503);
  });

  test('processing failure after accept returns 200 and schedules ladder replay (crash-between-ack)', async () => {
    const store = archiveStore();
    let calls = 0;
    const client = archivedClient(store, () => { calls++; throw new Error('database is locked'); });
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const response = await client.handleWebhookPost(signedRequest(body));
    expect(response.status).toBe(200);
    expect(calls).toBe(1);
    const row = must(store.list(1)[0], 'archive row');
    expect(row.status).toBe('accepted');
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).toBe(fixedNow + 60_000);
  });

  test('parser drops become archive outcomes with reason codes, never silent', async () => {
    const store = archiveStore();
    const events: MetaCloudWebhookEvent[] = [];
    const client = archivedClient(store, e => { events.push(e); });
    const body = JSON.stringify(envelope({
      messages: [
        textMessage(),
        { from: '201112223333', id: 'not-a-wamid', timestamp: '1785000000', type: 'text', text: { body: 'hi' } },
        { from: 'bad', id: 'wamid.BAD', timestamp: 'x', type: 'text', text: { body: 'hi' } },
      ],
    }));
    const response = await client.handleWebhookPost(signedRequest(body));
    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    const row = must(store.list(1)[0], 'archive row');
    expect(row.status).toBe('error');
    expect(row.reasonCode).toContain('parser_drop');
    expect(row.droppedCount).toBe(2);
  });

  test('duplicate redelivery after restart does not double-dispatch', async () => {
    const store = archiveStore();
    const events: MetaCloudWebhookEvent[] = [];
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    const first = archivedClient(store, e => { events.push(e); });
    expect((await first.handleWebhookPost(signedRequest(body))).status).toBe(200);
    // Fresh process: new client, same durable store, empty in-memory dedupe.
    const restarted = archivedClient(store, e => { events.push(e); });
    expect((await restarted.handleWebhookPost(signedRequest(body))).status).toBe(200);
    expect(events).toHaveLength(1);
  });

  test('replay re-drives an accepted row through the same parser and dispatch', async () => {
    const store = archiveStore();
    let fail = true;
    const events: MetaCloudWebhookEvent[] = [];
    const client = archivedClient(store, e => { if (fail) throw new Error('database is locked'); events.push(e); });
    const body = JSON.stringify(envelope({ messages: [textMessage()] }));
    await client.handleWebhookPost(signedRequest(body));
    const row = must(store.list(1)[0], 'archive row');
    fail = false;
    const outcome = await client.replayArchived(row.id);
    expect(outcome).toBe('processed');
    expect(events).toHaveLength(1);
    expect(store.get(row.id)?.status).toBe('processed');
    expect(store.get(row.id)?.replayCount).toBe(1);
  });

  test('parser is a pure exported function reporting drops with codes', () => {
    const parsed = parseMetaWebhookEvents(
      envelope({ messages: [{ from: '201112223333', id: 'wamid.X', timestamp: 'not-a-time', type: 'text', text: { body: 'hi' } }] }),
      { businessAccountId: 'waba-123', phoneNumberId },
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.events).toHaveLength(0);
      expect(parsed.drops).toEqual([{ code: 'invalid_timestamp' }]);
    }
    // Structurally valid unsupported content is an explicit event upstream, not a drop.
    const sticker = parseMetaWebhookEvents(
      envelope({ messages: [{ from: '201112223333', id: 'wamid.S', timestamp: '1785000000', type: 'sticker', sticker: {} }] }),
      { businessAccountId: 'waba-123', phoneNumberId },
    );
    expect(sticker.ok).toBe(true);
    if (sticker.ok) {
      expect(sticker.events).toEqual([expect.objectContaining({ kind: 'unsupported_content' })]);
      expect(sticker.drops).toHaveLength(0);
    }
    const bad = parseMetaWebhookEvents({ object: 'nope' }, { businessAccountId: 'waba-123', phoneNumberId });
    expect(bad.ok).toBe(false);
  });
});

describe('replay sweep and deduped alert', () => {
  test('sweep replays due rows, dead-letters exhausted ones, alerts once, auto-resolves', async () => {
    const store = archiveStore();
    const alerts: string[] = [];
    const replay = new WebhookReplayService({
      store,
      processors: {
        'meta-cloud': async () => { throw new Error('database is locked'); },
      },
      onAlert: (kind) => { alerts.push(kind); },
    });
    const { row } = store.record({ provider: 'meta-cloud', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markAccepted(row.id, true, fixedNow);
    let now = fixedNow;
    for (let i = 0; i < 5; i++) {
      const result = await replay.sweep(now);
      expect(result.attempted).toBe(1);
      now = store.get(row.id)?.nextAttemptAt ?? now;
    }
    expect(store.get(row.id)?.status).toBe('dead');
    expect(alerts).toEqual(['raised']);
    // Further sweeps do not re-alert for the same episode.
    await replay.sweep(now + 3_600_000);
    expect(alerts).toEqual(['raised']);
    // Operator requeues and the processor now succeeds: alert auto-resolves.
    store.requeue(row.id, now);
    const recovering = new WebhookReplayService({
      store,
      processors: { 'meta-cloud': async () => 'processed' as const },
      onAlert: (kind) => { alerts.push(kind); },
    });
    expect(recovering).toBeDefined();
    const result = await replay.sweep(now);
    expect(result.attempted).toBe(1); // still failing processor: back on the ladder
    // Requeue is operator action: dead returned to zero, so the episode resolved.
    expect(alerts).toEqual(['raised', 'resolved']);
  });

  test('overlapping sweeps and manual replay do not drive the same archive concurrently', async () => {
    const store = archiveStore();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const replay = new WebhookReplayService({ store, processors: { baileys: async () => {
      calls++;
      started.resolve();
      await gate.promise;
      return 'processed';
    } } });
    const { row } = store.record({ provider: 'baileys', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markAccepted(row.id, null, fixedNow);
    const first = replay.sweep(fixedNow);
    await started.promise;
    const second = replay.sweep(fixedNow);
    const manual = replay.replayOne(row.id, fixedNow);
    gate.resolve();
    await first;
    await second;
    await manual;
    expect(calls).toBe(1);
    expect(await replay.replayOne(row.id, fixedNow)).toBe('skipped');
    expect(calls).toBe(1);
  });

  test('truncated archive cannot be requeued or manually replayed', async () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'baileys', rawBody: '{}', headers: {}, receivedAt: fixedNow, truncated: true });
    store.markError(row.id, 'payload_too_large', fixedNow);
    let calls = 0;
    const replay = new WebhookReplayService({ store, processors: { baileys: async () => { calls++; return 'processed'; } } });
    expect(store.requeue(row.id, fixedNow)).toBeUndefined();
    expect(await replay.replayOne(row.id, fixedNow)).toBe('skipped');
    expect(calls).toBe(0);
  });

  test('replay sweep leaves old terminal rows to the central retention policy', async () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'baileys', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markProcessed(row.id, fixedNow);
    const replay = new WebhookReplayService({ store, processors: {} });
    const result = await replay.sweep(fixedNow + 40 * 86_400_000);
    expect(result.pruned).toBe(0);
    expect(store.get(row.id)?.status).toBe('processed');
  });

  test('archive with a removed payload cannot be manually replayed or requeued', async () => {
    const store = archiveStore();
    const { row } = store.record({ provider: 'baileys', rawBody: '', headers: {}, receivedAt: fixedNow });
    store.markError(row.id, 'payload_removed', fixedNow);
    let calls = 0;
    const replay = new WebhookReplayService({ store, processors: { baileys: async () => { calls++; return 'processed'; } } });
    expect(store.requeue(row.id, fixedNow)).toBeUndefined();
    expect(await replay.replayOne(row.id, fixedNow)).toBe('skipped');
    expect(calls).toBe(0);
  });

  test('alert resolves when dead count returns to zero', async () => {
    const store = archiveStore();
    const alerts: string[] = [];
    let fail = true;
    const replay = new WebhookReplayService({
      store,
      processors: {
        'meta-cloud': async () => { if (fail) throw new Error('database is locked'); return 'processed' as const; },
      },
      onAlert: (kind) => { alerts.push(kind); },
    });
    const { row } = store.record({ provider: 'meta-cloud', rawBody: '{}', headers: {}, receivedAt: fixedNow });
    store.markAccepted(row.id, true, fixedNow);
    let now = fixedNow;
    for (let i = 0; i < 5; i++) {
      await replay.sweep(now);
      now = store.get(row.id)?.nextAttemptAt ?? now;
    }
    expect(alerts).toEqual(['raised']);
    store.requeue(row.id, now);
    fail = false;
    await replay.sweep(now);
    expect(store.get(row.id)?.status).toBe('processed');
    expect(alerts).toEqual(['raised', 'resolved']);
  });
});

describe('baileys drop archiving', () => {
  test('sanitizer strips media bytes and keys, keeps metadata', () => {
    const raw = {
      key: { id: 'ABC', remoteJid: '201112223333@s.whatsapp.net' },
      message: {
        imageMessage: {
          mimetype: 'image/jpeg', caption: 'hi', jpegThumbnail: 'aGVsbG8=',
          mediaKey: 'secret', directPath: '/v/t62', url: 'https://mmg.whatsapp.net/x',
        },
      },
    };
    const clean = sanitizeBaileysRawMessage(raw);
    expect(clean).toMatchObject({
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'hi', directPath: '/v/t62' } },
    });
    expect(JSON.stringify(clean)).not.toContain('jpegThumbnail');
    expect(JSON.stringify(clean)).not.toContain('mediaKey');
    expect(JSON.stringify(clean)).not.toContain('secret');
  });

  test('replayArchivedMessage re-parses a stored raw message and reports drops', async () => {
    const client = new WhatsAppSocketClient({});
    const ok = await client.replayArchivedMessage(JSON.stringify({
      key: { id: 'MSG1', remoteJid: '201112223333@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1785000000,
      pushName: 'Customer',
      message: { conversation: 'hello from archive' },
    }));
    expect(ok.message?.text).toBe('hello from archive');
    expect(ok.dropReason).toBeUndefined();

    // #579/#504: stickers replay as sticker messages now; the archive strips media
    // keys, so the descriptor is honest about being unretrievable (expired).
    const sticker = await client.replayArchivedMessage(JSON.stringify({
      key: { id: 'MSG2', remoteJid: '201112223333@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1785000000,
      message: { stickerMessage: { mimetype: 'image/webp' } },
    }));
    expect(sticker.message?.media).toMatchObject({ kind: 'sticker', unavailableReason: 'missing_key' });
    expect(sticker.message?.type).toBe('sticker');
    expect(sticker.message?.mediaKind).toBe('sticker');
    expect(sticker.dropReason).toBeUndefined();

    const dropped = await client.replayArchivedMessage(JSON.stringify({
      key: { id: 'MSG2B', remoteJid: '201112223333@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1785000000,
      // Stickers (#579/#504), polls (#497) and locations (#622) all parse now; an unknown shape still drops.
      message: { unknownFutureMessage: { mimetype: 'image/webp' } },
    }));
    expect(dropped.message).toBeUndefined();
    expect(dropped.dropReason).toBe('unsupported_message_type');

    const stub = await client.replayArchivedMessage(JSON.stringify({
      key: { id: 'MSG3', remoteJid: '201112223333@s.whatsapp.net', fromMe: false },
      messageStubType: 2,
    }));
    expect(stub.dropReason).toBe('message_stub');
  });

  test('unresolved LID is reported as a replayable drop reason', async () => {
    const client = new WhatsAppSocketClient({});
    const result = await client.replayArchivedMessage(JSON.stringify({
      key: { id: 'MSG4', remoteJid: '123456789@lid', fromMe: false },
      messageTimestamp: 1785000000,
      message: { conversation: 'lid hello' },
    }));
    expect(result.dropReason).toBe('unresolved_lid');
    expect(result.message?.text).toBe('lid hello');
  });
});

describe('ops API surface', () => {
  test('lists, requeues and replays archive rows behind dashboard auth', async () => {
    const { createApiServer } = await import('../src/server/api');
    const { GeminiClient } = await import('../src/ai/gemini-client');
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { MemoryStore } = await import('../src/domain/memory-store');
    const { SSEBroadcaster } = await import('../src/server/sse');
    const store = new MemoryStore({ dataDir: ':memory:' });
    try {
      const archive = store.getWebhookArchive();
      const { row } = archive.record({
        provider: 'meta-cloud', rawBody: '{"x":1}', headers: {}, receivedAt: fixedNow,
      });
      archive.markAttemptFailed(row.id, 'bad schema', 'permanent', fixedNow);
      const replay = new WebhookReplayService({
        store: archive,
        processors: { 'meta-cloud': async () => 'processed' as const },
      });
      const app = createApiServer({
        dashboardToken: 'owner-only-test-authorization-value',
        memoryStore: store,
        whatsappClient: new WhatsAppSocketClient(),
        moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), store),
        sse: new SSEBroadcaster(),
        webhookReplay: replay,
      });
      const auth = { headers: { authorization: 'Bearer owner-only-test-authorization-value' } };
      expect((await app.request('/api/ops/inbound-archive')).status).toBe(401);
      const listed = await app.request('/api/ops/inbound-archive?status=error', auth);
      expect(listed.status).toBe(200);
      const listedText = await listed.text();
      expect(listedText).toContain('"error":1');
      expect(listedText).toContain(row.id);
      expect(listedText).not.toContain('rawBody');
      const requeued = await app.request(`/api/ops/inbound-archive/${row.id}/requeue`, { method: 'POST', ...auth });
      expect(requeued.status).toBe(200);
      expect(await requeued.json()).toMatchObject({ outcome: 'processed', row: { status: 'processed' } });
      const status = await app.request('/api/status', auth);
      expect(await status.json()).toMatchObject({ inboundArchive: { processed: 1 } });
      expect((await app.request('/api/ops/inbound-archive/nope/requeue', { method: 'POST', ...auth })).status).toBe(404);
      expect((await app.request('/api/ops/inbound-jobs/nope%3Anope/requeue', { method: 'POST', ...auth })).status).toBe(404);
      const jobs = await app.request('/api/ops/inbound-jobs', auth);
      expect(jobs.status).toBe(200);
      expect(await jobs.json()).toMatchObject({ failed: 0 });
    } finally {
      store.close();
    }
  });
});


describe('inbound job classified ladder (#450)', () => {
  test('transient failures climb 30s/2m/10m/30m to max 5, permanent fails at once, requeue resurrects', async () => {
    const { SqliteStore } = await import('../src/domain/db');
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const message = {
        id: 'job-msg-1', chatId: '201112223333@s.whatsapp.net', sender: '201112223333@s.whatsapp.net',
        text: 'hello', timestamp: fixedNow, isFromMe: false, type: 'text' as const,
      };
      const saved = store.saveInboundMessageWithJob(message, { createJob: true });
      const job = must(saved.job, 'saved job');
      const ledger = store.getInboundJobLedger();
      let now = fixedNow;
      const expectedDelays = [30_000, 120_000, 600_000, 1_800_000];
      for (let attempt = 1; attempt <= 5; attempt++) {
        ledger.claim(job.id, 'worker', now);
        const failed = ledger.failAttempt(job.id, 'database is locked', now);
        if (attempt < 5) {
          expect(failed?.state).toBe('pending');
          expect(failed?.nextAttemptAt).toBe(now + must(expectedDelays[attempt - 1], 'ladder step'));
          now = must(failed, 'failed job').nextAttemptAt;
        } else {
          expect(failed?.state).toBe('failed');
        }
      }
      expect(ledger.failedCount()).toBe(1);
      const requeued = ledger.requeue(job.id, now);
      expect(requeued?.state).toBe('pending');
      expect(requeued?.attemptCount).toBe(0);
      expect(ledger.failedCount()).toBe(0);

      ledger.claim(job.id, 'worker', now);
      const permanent = ledger.failAttempt(job.id, 'Invalid webhook envelope', now);
      expect(permanent?.state).toBe('failed');
      expect(ledger.getEvents(job.id).map(event => event.reason)).toContain('permanent_failure');
    } finally {
      store.close();
    }
  });
});
