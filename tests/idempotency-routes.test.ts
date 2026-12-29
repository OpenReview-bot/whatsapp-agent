import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { SendIntentService } from '../src/domain/send-intent-service';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { MetaCloudNotSentError } from '../src/transport/meta-cloud-api';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/**
 * #454: route-level idempotency receipts. Same key + same body replays the
 * stored response without re-executing (no duplicate sends, no duplicate
 * webhook events, no second API key); same key + different body is a 409
 * conflict; a concurrent duplicate gets 409 in_progress.
 */

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise: ((value: void) => void) | undefined;
  const promise = new Promise<void>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: () => resolvePromise?.() };
}

class TestDelivery {
  readonly textCalls: Array<{ chatId: string; text: string }> = [];
  readonly voiceCalls: string[] = [];
  stickerCalls = 0;
  reactionCalls = 0;
  gate: Promise<void> | null = null;
  failNextText = false;
  readonly entered = deferred();
  readonly service: SendIntentService;

  constructor(store: MemoryStore) {
    this.service = new SendIntentService({
      memoryStore: store,
      maxAttempts: 1,
      retryBaseMs: 1,
      // Pacing/duplicate windows have their own suites; zero them so these
      // tests measure receipt behavior only.
      outboundLimits: { maxPerChatPerMinute: 120, automatedDuplicateWindowMs: 0, manualDuplicateWindowMs: 0 },
      sendText: async (chatId, text) => {
        this.textCalls.push({ chatId, text });
        this.entered.resolve();
        if (this.failNextText) {
          this.failNextText = false;
          // A definitive not-sent failure: the ledger marks the intent
          // failed (not uncertain), so a fresh key can retry the send.
          throw new MetaCloudNotSentError('transport exploded before send');
        }
        if (this.gate) await this.gate;
        return { messageId: `m-${this.textCalls.length}` };
      },
      prepareVoice: async (text) => {
        this.voiceCalls.push(text);
        return Buffer.from('OggS-fixture');
      },
      sendVoice: async () => ({ messageId: 'voice-1' }),
      sendSticker: async () => {
        this.stickerCalls += 1;
        return { messageId: 'sticker-1' };
      },
      sendReaction: async () => {
        this.reactionCalls += 1;
        return { messageId: 'reaction-1' };
      },
    });
  }
}

function testDelivery(store: MemoryStore): TestDelivery {
  return new TestDelivery(store);
}

function createTestApp(store: MemoryStore, delivery?: SendIntentService, withTransports = false) {
  return createApiServer({
    memoryStore: store,
    moderatorAgent: new ModeratorAgent(
      llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('Unexpected Gemini call in idempotency test'); } }),
      store,
    ),
    sse: new SSEBroadcaster(),
    sendIntents: delivery,
    whatsappClient: withTransports ? new WhatsAppSocketClient() : undefined,
    voiceSynthesizer: withTransports
      ? new VoiceSynthesizer({ provider: 'api_key', apiKey: 'unused' })
      : undefined,
  });
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected JSON object');
  return Object.fromEntries(Object.entries(value));
}

function errorCode(body: Record<string, unknown>): string | undefined {
  const err = body.error;
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') return err.code;
  return typeof body.code === 'string' ? body.code : undefined;
}

async function waitForDeliveries(store: MemoryStore, endpointId: string, atLeast: number): Promise<number> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const count = store.getCrmStore().listWebhookDeliveries(endpointId).length;
    if (count >= atLeast || Date.now() > deadline) return count;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('idempotency receipts on POST /api/v1/messages (#454)', () => {
  test('replay is byte-identical, marked, sends once, and fires message.sent once', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service);
    const crm = store.getCrmStore();
    const key = crm.createApiKey('ops', ['messages:send']);
    const hook = crm.createWebhook('https://127.0.0.1:9/hook', ['message.sent']);
    const send = () => app.request('/api/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.plaintextKey}`,
        'Idempotency-Key': 'order-123',
      },
      body: JSON.stringify({ to: '+201001112233', text: 'Your order shipped' }),
    });
    try {
      const first = await send();
      expect(first.status).toBe(200);
      expect(first.headers.get('Idempotency-Replayed')).toBeNull();
      const firstBody = await first.text();

      const second = await send();
      expect(second.status).toBe(200);
      expect(second.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await second.text()).toBe(firstBody);

      expect(delivery.textCalls).toHaveLength(1);
      expect(await waitForDeliveries(store, hook.endpoint.id, 1)).toBe(1);
      // Give any erroneous second dispatch a chance to land, then re-count.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(crm.listWebhookDeliveries(hook.endpoint.id)).toHaveLength(1);
    } finally { store.close(); }
  });

  test('same key with a different body is a 409 idempotency_conflict, not a silent success', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service);
    const key = store.getCrmStore().createApiKey('ops', ['messages:send']);
    const send = (text: string) => app.request('/api/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.plaintextKey}`,
        'Idempotency-Key': 'order-124',
      },
      body: JSON.stringify({ to: '+201001112233', text }),
    });
    try {
      expect((await send('first text')).status).toBe(200);
      const conflict = await send('second text');
      expect(conflict.status).toBe(409);
      expect(errorCode(await readJson(conflict))).toBe('idempotency_conflict');
      expect(delivery.textCalls).toHaveLength(1);
      expect(delivery.textCalls[0]?.text).toBe('first text');
    } finally { store.close(); }
  });

  test('concurrent same-key requests: one executes, the other gets 409 in_progress with Retry-After', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const gate = deferred();
    delivery.gate = gate.promise;
    const app = createTestApp(store, delivery.service);
    const key = store.getCrmStore().createApiKey('ops', ['messages:send']);
    const send = () => app.request('/api/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.plaintextKey}`,
        'Idempotency-Key': 'order-125',
      },
      body: JSON.stringify({ to: '+201001112233', text: 'concurrent hello' }),
    });
    try {
      const firstPromise = send();
      await delivery.entered.promise;
      const second = await send();
      expect(second.status).toBe(409);
      expect(errorCode(await readJson(second))).toBe('idempotency_in_progress');
      expect(second.headers.get('Retry-After')).not.toBeNull();
      gate.resolve();
      const first = await firstPromise;
      expect(first.status).toBe(200);
      expect(delivery.textCalls).toHaveLength(1);
      const third = await send();
      expect(third.status).toBe(200);
      expect(third.headers.get('Idempotency-Replayed')).toBe('true');
      expect(delivery.textCalls).toHaveLength(1);
    } finally { store.close(); }
  });

  test('the same key under two API keys is independent', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service);
    const crm = store.getCrmStore();
    const keyA = crm.createApiKey('a', ['messages:send']);
    const keyB = crm.createApiKey('b', ['messages:send']);
    const send = (plaintext: string) => app.request('/api/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintext}`,
        'Idempotency-Key': 'shared-key',
      },
      body: JSON.stringify({ to: '+201001112233', text: 'hello from both' }),
    });
    try {
      const a = await send(keyA.plaintextKey);
      const b = await send(keyB.plaintextKey);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(b.headers.get('Idempotency-Replayed')).toBeNull();
      // Two transport sends: neither the receipt scope nor the SendLedger
      // source id collides across API keys.
      expect(delivery.textCalls).toHaveLength(2);
    } finally { store.close(); }
  });

  test('without an Idempotency-Key the route behaves as before (every call executes)', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service);
    const key = store.getCrmStore().createApiKey('ops', ['messages:send']);
    const send = () => app.request('/api/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.plaintextKey}` },
      body: JSON.stringify({ to: '+201001112233', text: 'no key here' }),
    });
    try {
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
      expect(delivery.textCalls).toHaveLength(2);
    } finally { store.close(); }
  });

  test('an oversized Idempotency-Key is rejected before any effect', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service);
    const key = store.getCrmStore().createApiKey('ops', ['messages:send']);
    try {
      const res = await app.request('/api/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key.plaintextKey}`,
          'Idempotency-Key': 'k'.repeat(300),
        },
        body: JSON.stringify({ to: '+201001112233', text: 'too long' }),
      });
      expect(res.status).toBe(400);
      expect(errorCode(await readJson(res))).toBe('idempotency_key_invalid');
      expect(delivery.textCalls).toHaveLength(0);
    } finally { store.close(); }
  });

  test('a failed send replays its failure under the same key; a new key retries', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    delivery.failNextText = true;
    const app = createTestApp(store, delivery.service);
    const key = store.getCrmStore().createApiKey('ops', ['messages:send']);
    const send = (idempotencyKey: string) => app.request('/api/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.plaintextKey}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ to: '+201001112233', text: 'retry me' }),
    });
    try {
      const first = await send('order-126');
      expect(first.status).toBe(200);
      const firstBody = await readJson(first);
      const firstData = firstBody.data;
      const firstIntent = typeof firstData === 'object' && firstData !== null && 'intent' in firstData ? firstData.intent : undefined;
      const firstState = typeof firstIntent === 'object' && firstIntent !== null && 'state' in firstIntent ? firstIntent.state : undefined;
      expect(firstState).toBe('failed');
      // The ledger exhausted its attempt: the failure is the receipt, so
      // the same key replays it instead of silently re-sending.
      const replay = await send('order-126');
      expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
      expect(delivery.textCalls).toHaveLength(1);
      const retried = await send('order-126-retry');
      expect(retried.status).toBe(200);
      expect(retried.headers.get('Idempotency-Replayed')).toBeNull();
      expect(delivery.textCalls).toHaveLength(2);
    } finally { store.close(); }
  });

  test('an expired receipt is a new operation after the 24h window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-idempotency-'));
    const store = new MemoryStore({ dataDir: dir });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service);
    const key = store.getCrmStore().createApiKey('ops', ['messages:send']);
    const send = () => app.request('/api/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.plaintextKey}`,
        'Idempotency-Key': 'order-127',
      },
      body: JSON.stringify({ to: '+201001112233', text: 'window test' }),
    });
    try {
      expect((await send()).status).toBe(200);
      expect(delivery.textCalls).toHaveLength(1);
      const db = new Database(join(dir, 'fable_whatsapp.db'));
      try {
        db.run('UPDATE idempotency_receipts SET expires_at = ?, created_at = ?', [Date.now() - 1000, Date.now() - 25 * 60 * 60 * 1000]);
      } finally { db.close(); }
      const again = await send();
      expect(again.status).toBe(200);
      expect(again.headers.get('Idempotency-Replayed')).toBeNull();
      // The receipt expired, so the route executed again; the SendLedger
      // second line still dedupes the identical source id, so the
      // transport is not called twice for the same intent.
      expect(delivery.textCalls).toHaveLength(1);
      expect(store.getIdempotencyReceipts().counts()).toEqual({ reserved: 0, completed: 1 });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('idempotency receipts on creation writes (#454)', () => {
  test('POST /api/v1/contacts replays the stored 201 without re-writing', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const app = createTestApp(store);
    const key = store.getCrmStore().createApiKey('ops', ['contacts:write']);
    const create = () => app.request('/api/v1/contacts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key.plaintextKey}`,
        'Idempotency-Key': 'contact-1',
      },
      body: JSON.stringify({ phone: '+201009998877', name: 'Nadia', tags: ['vip'] }),
    });
    try {
      const first = await create();
      expect(first.status).toBe(201);
      const firstBody = await first.text();
      const second = await create();
      expect(second.status).toBe(201);
      expect(second.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await second.text()).toBe(firstBody);
      expect(store.listDossiers()).toHaveLength(1);
    } finally { store.close(); }
  });

  test('api-key creation retry neither reveals the one-time credential nor mints another one', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const app = createTestApp(store);
    const create = (name: string) => app.request('/api/crm/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mint-1' },
      body: JSON.stringify({ name, scopes: ['contacts:read'] }),
    });
    try {
      const first = await create('ops-cli');
      expect(first.status).toBe(201);
      const firstBody = await readJson(first);
      const second = await create('ops-cli');
      expect(typeof firstBody.plaintextKey).toBe('string');
      expect(second.status).toBe(409);
      expect(second.headers.get('Idempotency-Replayed')).toBe('true');
      const secondBody = await readJson(second);
      expect(secondBody.plaintextKey).toBeUndefined();
      expect(errorCode(secondBody)).toBe('idempotency_credential_already_issued');
      expect(store.getCrmStore().listApiKeys()).toHaveLength(1);

      const conflict = await create('other-name');
      expect(conflict.status).toBe(409);
      expect(errorCode(await readJson(conflict))).toBe('idempotency_conflict');
      expect(store.getCrmStore().listApiKeys()).toHaveLength(1);
    } finally { store.close(); }
  });

  test('quick-reply, automation, webhook and tag creations replay without duplicating', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const app = createTestApp(store);
    const post = (path: string, key: string, body: unknown) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
    try {
      const qrBody = { title: 'Pricing', contentText: 'Hi {{name}}' };
      const qr1 = await post('/api/crm/quick-replies', 'qr-1', qrBody);
      const qr2 = await post('/api/crm/quick-replies', 'qr-1', qrBody);
      expect(qr1.status).toBe(201);
      expect(qr2.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await qr2.text()).toBe(await qr1.text());
      expect(store.getCrmStore().listQuickReplies()).toHaveLength(1);

      const autoBody = {
        name: 'Welcome',
        trigger: { type: 'new_contact' },
        actions: [{ type: 'send_text', text: 'Welcome!' }],
      };
      const a1 = await post('/api/crm/automations', 'auto-1', autoBody);
      const a2 = await post('/api/crm/automations', 'auto-1', autoBody);
      expect(a1.status).toBe(201);
      expect(a2.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await a2.text()).toBe(await a1.text());
      expect(store.getCrmStore().listAutomations()).toHaveLength(1);

      const hookBody = { url: 'https://example.com/hook', events: ['message.sent'] };
      const w1 = await post('/api/crm/webhooks', 'hook-1', hookBody);
      const w2 = await post('/api/crm/webhooks', 'hook-1', hookBody);
      expect(w1.status).toBe(201);
      expect(w2.headers.get('Idempotency-Replayed')).toBe('true');
      expect(typeof (await readJson(w1)).secret).toBe('string');
      expect(w2.status).toBe(409);
      const replayedWebhook = await readJson(w2);
      expect(replayedWebhook.secret).toBeUndefined();
      expect(errorCode(replayedWebhook)).toBe('idempotency_credential_already_issued');
      expect(store.getCrmStore().listWebhooks()).toHaveLength(1);

      const tag1 = await post('/api/crm/tags', 'tag-1', { name: 'vip' });
      const tag2 = await post('/api/crm/tags', 'tag-1', { name: 'vip' });
      expect(tag1.status).toBe(201);
      expect(tag2.headers.get('Idempotency-Replayed')).toBe('true');
      expect(store.getCrmStore().listTags()).toHaveLength(1);

      const csv = 'phone,name,stage,tags\n+201009998877,Nadia,negotiation,vip';
      const i1 = await post('/api/crm/contacts/import', 'import-1', { csv });
      const i2 = await post('/api/crm/contacts/import', 'import-1', { csv });
      expect(i1.status).toBe(200);
      expect(i2.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await i2.text()).toBe(await i1.text());
      expect(store.listDossiers()).toHaveLength(1);
    } finally { store.close(); }
  });

  test('contact tagging fires contact.tagged once across a replay', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const app = createTestApp(store);
    const crm = store.getCrmStore();
    const hook = crm.createWebhook('https://127.0.0.1:9/hook', ['contact.tagged']);
    const chatId = '201001112233@s.whatsapp.net';
    const tag = () => app.request(`/api/crm/contacts/${encodeURIComponent(chatId)}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tag-contact-1' },
      body: JSON.stringify({ name: 'vip' }),
    });
    try {
      expect((await tag()).status).toBe(201);
      const replay = await tag();
      expect(replay.status).toBe(201);
      expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await waitForDeliveries(store, hook.endpoint.id, 1)).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(crm.listWebhookDeliveries(hook.endpoint.id)).toHaveLength(1);
    } finally { store.close(); }
  });
});

describe('idempotency receipts on dashboard sends (#454)', () => {
  const chatId = '201001112233@s.whatsapp.net';

  test('dashboard message send replays with the marker and conflicts on a different text', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service, true);
    const send = (text: string) => app.request(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, clientMutationId: 'dash-1' }),
    });
    try {
      const first = await send('hello dashboard');
      expect(first.status).toBe(200);
      const firstBody = await first.text();
      const second = await send('hello dashboard');
      expect(second.status).toBe(200);
      expect(second.headers.get('Idempotency-Replayed')).toBe('true');
      expect(await second.text()).toBe(firstBody);
      expect(delivery.textCalls).toHaveLength(1);

      const conflict = await send('different text');
      expect(conflict.status).toBe(409);
      expect(errorCode(await readJson(conflict))).toBe('idempotency_conflict');
      expect(delivery.textCalls).toHaveLength(1);
    } finally { store.close(); }
  });

  test('voice, sticker, and reaction sends replay without re-executing', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const delivery = testDelivery(store);
    const app = createTestApp(store, delivery.service, true);
    const post = (path: string, body: unknown) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      const voice = () => post(`/api/chats/${encodeURIComponent(chatId)}/voice`, {
        text: 'voice hello', clientMutationId: 'voice-1',
      });
      expect((await voice()).status).toBe(200);
      const voiceReplay = await voice();
      expect(voiceReplay.headers.get('Idempotency-Replayed')).toBe('true');
      expect(delivery.voiceCalls).toEqual(['voice hello']);

      const webp = 'UklGRlgAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAf1ZQOCAwAAAAEAIAnQEqAQABAAIANCWgAnS6AfgB+AADyAD+5mnf+1oDg1X+Z//774UR26/zFAAA';
      const sticker = () => post(`/api/chats/${encodeURIComponent(chatId)}/stickers`, {
        stickerBase64: webp, clientMutationId: 'sticker-1',
      });
      expect((await sticker()).status).toBe(200);
      const stickerReplay = await sticker();
      expect(stickerReplay.headers.get('Idempotency-Replayed')).toBe('true');
      expect(delivery.stickerCalls).toBe(1);

      // #962: a reaction must target a message the chat holds.
      store.addMessage({ id: 'msg-1', chatId, sender: chatId, text: 'hi', timestamp: 1, isFromMe: false, type: 'text' });
      const reaction = () => post(`/api/chats/${encodeURIComponent(chatId)}/reaction`, {
        messageId: 'msg-1', emoji: '👍', clientMutationId: 'reaction-1',
      });
      expect((await reaction()).status).toBe(200);
      const reactionReplay = await reaction();
      expect(reactionReplay.headers.get('Idempotency-Replayed')).toBe('true');
      expect(delivery.reactionCalls).toBe(1);
    } finally { store.close(); }
  });

  test('GET /api/db/idempotency reports receipt counts', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const app = createTestApp(store);
    try {
      const res = await app.request('/api/db/idempotency');
      expect(res.status).toBe(200);
      const body = await readJson(res);
      expect(body.receipts).toEqual({ reserved: 0, completed: 0 });
      expect(body.ttlMs).toBe(24 * 60 * 60 * 1000);
    } finally { store.close(); }
  });
});
