import { rejects } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { MetaCloudApi, MetaCloudMediaError, MetaCloudNotSentError, MetaCloudTransportError, type MetaCloudApiConfig, type MetaCloudWebhookEvent } from '../src/transport/meta-cloud-api';
import { metaRetryDecision } from '../src/transport/meta-error';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';

const phoneNumberId = '12345098765';
const recipient = '201112223333';
const chatId = `${recipient}@s.whatsapp.net`;
const nativeId = 'wamid.HBgSMTIzNDU2Nzg5';
const config: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId,
  businessAccountId: 'waba-123',
  accessToken: ['test', 'cloud', 'access'].join('-'),
  appSecret: ['test', 'webhook', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'verify', 'code'].join('-')
};
const fixedNow = 1_785_000_000_000;

function fakeFetch(
  reply: (url: string, init: RequestInit) => Response | Promise<Response> = () =>
    Response.json({ messaging_product: 'whatsapp', messages: [{ id: nativeId }] }, { status: 200 })
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = { url: url instanceof Request ? url.url : String(url), init: init ?? {} };
    calls.push(call);
    return reply(call.url, call.init);
  };
  return { fetcher: Object.assign(fetcher, { preconnect: () => { throw new Error('Unexpected preconnect'); } }), calls };
}

function client(options: {
  fetcher?: typeof fetch;
  onEvent?: (event: MetaCloudWebhookEvent) => void | Promise<void>;
  credentials?: MetaCloudApiConfig;
} = {}) {
  return new MetaCloudApi({
    config: options.credentials ?? config,
    fetch: options.fetcher,
    now: () => fixedNow,
    onEvent: options.onEvent
  });
}

// #331: read receipts and the typing indicator are best-effort control calls: they never throw into the
// reply path, and each is one POST to the same messages endpoint with its own body.
/** The JSON body a captured call sent, or undefined when it sent none. */
function bodyOf(call: { init: RequestInit } | undefined): unknown {
  const body = call?.init.body;
  return typeof body === 'string' ? JSON.parse(body) : undefined;
}

describe('pacing control calls (#331)', () => {
  test('marks the customer message read with the status payload', async () => {
    const { fetcher, calls } = fakeFetch(() => Response.json({ success: true }, { status: 200 }));
    const api = client({ fetcher });
    expect(await api.markRead(nativeId)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(bodyOf(calls[0])).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: nativeId });
  });

  test('marks the inbound message read and displays typing in one Meta request', async () => {
    const { fetcher, calls } = fakeFetch(() => Response.json({ success: true }, { status: 200 }));
    const api = client({ fetcher });
    expect(await api.sendTypingIndicator(nativeId)).toBe(true);
    expect(bodyOf(calls[0])).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: nativeId, typing_indicator: { type: 'text' } });
  });

  test('reports a refused control call instead of throwing, and never calls the provider for an empty id', async () => {
    const { fetcher, calls } = fakeFetch(() => Response.json({ error: 'nope' }, { status: 400 }));
    const api = client({ fetcher });
    expect(await api.markRead(nativeId)).toBe(false);
    expect(await api.sendTypingIndicator(nativeId)).toBe(false);
    expect(await api.markRead('   ')).toBe(false);
    expect(await api.sendTypingIndicator(recipient)).toBe(false);
    expect(await api.sendTypingIndicator('   ')).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test('the durable send service prepares each new bubble against its original inbound id, never replaying an accepted bubble', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    try {
      memoryStore.setChatMode(chatId, 'autopilot');
      const events: string[] = [];
      const service = new SendIntentService({
        memoryStore,
        prepareText: async (intent, inboundId) => { events.push(`typing:${inboundId}:${intent.text}`); },
        sendText: async (_chatId, text) => { events.push(`send:${text}`); return { messageId: `wamid.send-${text}` }; }
      });
      const batch = await service.createTextBatch(['first', 'second'].map((text, i) => ({
        sourceKind: 'autopilot' as const, sourceId: `pacing:part-${i + 1}-of-2`, sourceRevision: 1,
        actionKind: 'text' as const, chatId, text, policyRevision: 1, simulatedDelayMs: 10,
        replyToMessageId: i === 0 ? nativeId : undefined
      })));
      for (const part of batch) await service.dispatch(part.intent.id);
      for (const part of batch) await service.dispatch(part.intent.id);
      expect(events).toEqual([`typing:${nativeId}:first`, 'send:first', `typing:${nativeId}:second`, 'send:second']);
    } finally {
      memoryStore.close();
    }
  });

  test('the retry scanner cannot overtake a live paced batch, but resumes its remaining queued bubbles after release', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    try {
      memoryStore.setChatMode(chatId, 'autopilot');
      const sends: string[] = [];
      const service = new SendIntentService({ memoryStore, sendText: async (_chatId, text) => {
        sends.push(text); return { messageId: `wamid.live-${text}` };
      } });
      const batch = await service.createTextBatch(['first', 'second'].map((text, i) => ({
        sourceKind: 'autopilot' as const, sourceId: `live:part-${i + 1}-of-2`, sourceRevision: 1,
        actionKind: 'text' as const, chatId, text, policyRevision: 1
      })));
      const first = batch[0];
      if (!first) throw new Error('Expected first bubble');
      await service.withLiveBatch(batch, async () => {
        await service.dispatchDue(Date.now() + 1000);
        expect(sends).toEqual([]);
        await service.dispatch(first.intent.id);
        await service.dispatchDue(Date.now() + 1000);
        expect(sends).toEqual(['first']);
      });
      await service.dispatchDue(Date.now() + 1000);
      expect(sends).toEqual(['first', 'second']);
    } finally {
      memoryStore.close();
    }
  });

  test('reports a network failure instead of throwing', async () => {
    const { fetcher } = fakeFetch(() => { throw new Error('offline'); });
    const api = client({ fetcher });
    expect(await api.markRead(nativeId)).toBe(false);
  });
});

function signedWebhook(value: unknown, secret = config.appSecret, signature?: string) {
  const body = JSON.stringify(value);
  const computed = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return new Request('https://local.example/api/meta/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': signature ?? computed
    },
    body
  });
}

function envelope(value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba-123',
      changes: [{
        field: 'messages',
        value: { metadata: { phone_number_id: phoneNumberId }, ...value }
      }]
    }]
  };
}

describe('Meta Cloud API outbound transport', () => {
  test('sends an ordinary text only inside a proven customer service window, using native message ID', async () => {
    const { fetcher, calls } = fakeFetch();
    const transport = client({ fetcher });
    const sent = await transport.sendText({
      to: chatId,
      text: 'Can I help with your order?',
      lastInboundAtMs: fixedNow - 30_000
    });
    expect(sent).toEqual({ messageId: nativeId });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://graph.facebook.com/v24.0/${phoneNumberId}/messages`);
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe(`Bearer ${config.accessToken}`);
    const requestBody = calls[0]?.init.body;
    if (typeof requestBody !== 'string') throw new Error('Expected a JSON request body');
    const json: unknown = JSON.parse(requestBody);
    expect(json).toEqual({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'text',
      text: { body: 'Can I help with your order?', preview_url: false }
    });
  });

  test('rejects text outside the customer service window and rejects group/LID recipients before HTTP', async () => {
    const { fetcher, calls } = fakeFetch();
    const transport = client({ fetcher });
    await rejects(transport.sendText({
      to: chatId, text: 'late reply', lastInboundAtMs: fixedNow - 24 * 60 * 60 * 1000
    }));
    await rejects(transport.sendText({
      to: '5511999@g.us', text: 'group text', lastInboundAtMs: fixedNow - 1_000
    }));
    await rejects(transport.sendText({
      to: '849201@lid', text: 'lid alias', lastInboundAtMs: fixedNow - 1_000
    }));
    expect(calls).toHaveLength(0);
  });

  test('sends an approved consented template with text parameters through the same Meta endpoint', async () => {
    const { fetcher, calls } = fakeFetch();
    const transport = client({ fetcher });
    const accepted = await transport.sendTemplate({
      to: recipient,
      template: {
        name: 'order_update', languageCode: 'ar',
        components: [{ type: 'body', parameters: [{ type: 'text', text: '441' }] }]
      },
      eligibility: { optedInAtMs: fixedNow - 1_000, approvedTemplate: true }
    });
    expect(accepted).toEqual({ messageId: nativeId });
    const requestBody = calls[0]?.init.body;
    if (typeof requestBody !== 'string') throw new Error('Expected a JSON request body');
    const body: unknown = JSON.parse(requestBody);
    expect(body).toEqual({
      messaging_product: 'whatsapp', to: recipient, type: 'template',
      template: {
        name: 'order_update', language: { code: 'ar' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: '441' }] }]
      }
    });
  });

  test('requires real opt-in evidence and approved template, and does not make HTTP requests on invalid input', async () => {
    const { fetcher, calls } = fakeFetch();
    const transport = client({ fetcher });
    const base = { to: recipient, template: { name: 'order_update', languageCode: 'en_US' } };
    await rejects(transport.sendTemplate({
      ...base, eligibility: { optedInAtMs: 0, approvedTemplate: true }
    }));
    await rejects(transport.sendTemplate({
      ...base, eligibility: { optedInAtMs: fixedNow + 30_000, approvedTemplate: true }
    }));
    await rejects(transport.sendTemplate({
      ...base, eligibility: { optedInAtMs: fixedNow - 1_000, approvedTemplate: false }
    }));
    await rejects(transport.sendTemplate({
      ...base, template: { name: 'not valid!', languageCode: 'en_US' },
      eligibility: { optedInAtMs: fixedNow - 1_000, approvedTemplate: true }
    }));
    expect(calls).toHaveLength(0);
  });
});

describe('Meta Cloud API native identifiers', () => {
  test('retains genuine padded Base64 wamid values from send responses and signed receipts', async () => {
    const paddedId = 'wamid.HBgLMTgwOTEyMzQ1NjcVAgASGBQzRUIwMEY2QjBCNDY2N0YwMzAzMAA=';
    const { fetcher } = fakeFetch(() => Response.json({ messages: [{ id: paddedId }] }));
    const accepted = await client({ fetcher }).sendText({
      to: recipient, text: 'hello', lastInboundAtMs: fixedNow - 1_000
    });
    expect(accepted.messageId).toBe(paddedId);
    const events: MetaCloudWebhookEvent[] = [];
    const inbound = client({ onEvent: event => { events.push(event); } });
    const payload = envelope({ statuses: [{ id: paddedId, status: 'read', recipient_id: recipient }] });
    expect((await inbound.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toEqual([{ kind: 'receipt', chatId, nativeMessageId: paddedId, status: 'read' }]);
  });
});

describe('Meta Cloud API authenticated webhooks', () => {
  test('verifies GET subscription challenge and rejects wrong token or mode', () => {
    const transport = client();
    const good = new URL('https://local.example/api/meta/webhook');
    good.searchParams.set('hub.mode', 'subscribe');
    good.searchParams.set('hub.verify_token', config.webhookVerifyToken);
    good.searchParams.set('hub.challenge', '0123456789');
    const ok = transport.handleWebhookGet(new Request(good));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Content-Type')).toContain('text/plain');
    return Promise.all([
      ok.text().then(text => expect(text).toBe('0123456789')),
      (async () => {
        good.searchParams.set('hub.verify_token', 'wrong-verification');
        expect(transport.handleWebhookGet(new Request(good)).status).toBe(403);
        good.searchParams.set('hub.verify_token', config.webhookVerifyToken);
        good.searchParams.set('hub.mode', 'different');
        expect(transport.handleWebhookGet(new Request(good)).status).toBe(403);
      })()
    ]);
  });

  test('accepts exact-byte signed inbox messages and native receipts, with duplicate suppression', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); } });
    const payload = envelope({
      messages: [{
        id: 'wamid.HBgSINBOUND1', from: recipient, type: 'text',
        text: { body: 'مرحبا 👋' }, timestamp: '1785000000'
      }],
      statuses: [
        { id: nativeId, status: 'sent', recipient_id: recipient, timestamp: '1785000001' },
        { id: nativeId, status: 'delivered', recipient_id: recipient, timestamp: '1785000002' }
      ]
    });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toEqual([
      { kind: 'inbound_text', chatId, nativeMessageId: 'wamid.HBgSINBOUND1', text: 'مرحبا 👋', timestampMs: 1_785_000_000_000 },
      { kind: 'receipt', chatId, nativeMessageId: nativeId, status: 'sent' },
      { kind: 'receipt', chatId, nativeMessageId: nativeId, status: 'delivered' }
    ]);
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(3);
  });

  test('does not acknowledge a meaningful event without a durable sink or bound WABA', async () => {
    const payload = envelope({ statuses: [{ id: nativeId, status: 'sent', recipient_id: recipient }] });
    expect((await client().handleWebhookPost(signedWebhook(payload))).status).toBe(503);
    const unbound = client({
      credentials: { ...config, businessAccountId: undefined }, onEvent: () => {}
    });
    expect((await unbound.handleWebhookPost(signedWebhook(payload))).status).toBe(503);
  });

  test('serializes concurrent signed webhook retries to suppress duplicate callback delivery', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: async event => {
      await Promise.resolve();
      events.push(event);
    } });
    const payload = envelope({ statuses: [{ id: nativeId, status: 'sent', recipient_id: recipient }] });
    const [first, second] = await Promise.all([
      transport.handleWebhookPost(signedWebhook(payload)),
      transport.handleWebhookPost(signedWebhook(payload))
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(events).toHaveLength(1);
  });

  test('ignores malformed inbound timestamps instead of promoting invalid customer-service evidence', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); } });
    const payload = envelope({ messages: [
      { id: 'wamid.MSG1', from: recipient, type: 'text', text: { body: 'hi' }, timestamp: '9007199254741' },
      { id: 'wamid.MSG2', from: recipient, type: 'text', text: { body: 'hi' }, timestamp: 'NaN' },
      { id: 'wamid.MSG3', from: recipient, type: 'text', text: { body: 'hi' }, timestamp: '-10' }
    ] });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(0);
  });

  test('rejects tampered bytes, absent signature and malformed signature before callbacks', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); } });
    const payload = envelope({ statuses: [
      { id: nativeId, status: 'read', recipient_id: recipient, timestamp: '1785000003' }
    ] });
    expect((await transport.handleWebhookPost(signedWebhook(payload, 'different-signing-secret'))).status).toBe(401);
    expect((await transport.handleWebhookPost(signedWebhook(payload, config.appSecret, 'sha256=bad'))).status).toBe(401);
    expect((await transport.handleWebhookPost(new Request('https://local.example/api/meta/webhook', {
      method: 'POST', body: JSON.stringify(payload)
    }))).status).toBe(401);
    expect(events).toHaveLength(0);
  });

  test('does not route a signed webhook for a different Meta business number or WABA', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); }, credentials: {
      ...config, businessAccountId: 'waba-123'
    } });
    const wrongPhone = envelope({
      metadata: { phone_number_id: '99999000000' },
      statuses: [{ id: nativeId, status: 'read', recipient_id: recipient }]
    });
    const wrongWaba = {
      ...envelope({ statuses: [{ id: nativeId, status: 'read', recipient_id: recipient }] }),
      entry: [{
        id: 'waba-999',
        changes: [{ field: 'messages', value: {
          metadata: { phone_number_id: phoneNumberId },
          statuses: [{ id: nativeId, status: 'read', recipient_id: recipient }]
        } }]
      }]
    };
    expect((await transport.handleWebhookPost(signedWebhook(wrongPhone))).status).toBe(403);
    expect((await transport.handleWebhookPost(signedWebhook(wrongWaba))).status).toBe(403);
    expect(events).toHaveLength(0);
  });

  test('retries a failed processing callback without marking the event as handled', async () => {
    let attempts = 0;
    const transport = client({
      onEvent: () => { attempts++; if (attempts === 1) throw new Error('internal callback detail'); }
    });
    const payload = envelope({ statuses: [
      { id: nativeId, status: 'read', recipient_id: recipient, timestamp: '1785000003' }
    ] });
    const failed = await transport.handleWebhookPost(signedWebhook(payload));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('internal callback detail');
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(attempts).toBe(2);
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(attempts).toBe(2);
  });

  test('maps verified delivered/read receipts through S01 native-id correlation and monotonic states', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    try {
      const service = new SendIntentService({
        memoryStore,
        sendText: async () => ({ messageId: nativeId })
      });
      const sent = await service.sendText({
        sourceKind: 'ui', sourceId: 'meta-transport-s01-test', sourceRevision: 1,
        actionKind: 'text', chatId, text: 'Order update', policyRevision: 1
      });
      expect(sent.intent.state).toBe('accepted');
      const transport = client({ onEvent: event => {
        if (event.kind === 'receipt') service.receipt(event.chatId, event.nativeMessageId, event.status);
      } });
      const read = envelope({ statuses: [
        { id: nativeId, status: 'read', recipient_id: recipient, timestamp: '1785000003' },
        { id: nativeId, status: 'delivered', recipient_id: recipient, timestamp: '1785000002' }
      ] });
      expect((await transport.handleWebhookPost(signedWebhook(read))).status).toBe(200);
      expect(memoryStore.getSendLedger().getIntent(sent.intent.id)?.state).toBe('read');
      const wrongChat = envelope({ statuses: [
        { id: nativeId, status: 'sent', recipient_id: '441234567890', timestamp: '1785000001' }
      ] });
      expect((await transport.handleWebhookPost(signedWebhook(wrongChat))).status).toBe(200);
      expect(memoryStore.getSendLedger().getIntent(sent.intent.id)?.state).toBe('read');
    } finally {
      memoryStore.close();
    }
  });

  test('reports failed delivery separately and safely ignores unknown statuses', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); } });
    const payload = envelope({ statuses: [
      { id: nativeId, status: 'failed', recipient_id: recipient, errors: [{ code: 131026, title: 'private detail' }] },
      { id: nativeId, status: 'clicked', recipient_id: recipient }
    ] });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'delivery_failed', chatId, nativeMessageId: nativeId });
    expect(events[0]?.kind === 'delivery_failed' ? events[0].metaError?.code : undefined).toBe(131026);
    expect(JSON.stringify(events)).not.toContain('private detail');
  });

  test('rejects validly signed oversized and malformed JSON payloads before routing', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); } });
    const invalidJson = '{not-json';
    const invalidSignature = 'sha256=' + createHmac('sha256', config.appSecret).update(invalidJson).digest('hex');
    const malformed = await transport.handleWebhookPost(new Request('https://local.example/api/meta/webhook', {
      method: 'POST', headers: { 'X-Hub-Signature-256': invalidSignature }, body: invalidJson
    }));
    expect(malformed.status).toBe(400);
    const huge = JSON.stringify({ filler: 'x'.repeat(1_100_000) });
    const hugeSignature = 'sha256=' + createHmac('sha256', config.appSecret).update(huge).digest('hex');
    const oversized = await transport.handleWebhookPost(new Request('https://local.example/api/meta/webhook', {
      method: 'POST', headers: { 'X-Hub-Signature-256': hugeSignature }, body: huge
    }));
    expect(oversized.status).toBe(413);
    expect(events).toHaveLength(0);
  });

  test('cancels a streaming request as soon as it exceeds the body limit without Content-Length', async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(700_000)); },
      cancel() { canceled = true; }
    });
    const request = new Request('https://local.example/api/meta/webhook', {
      method: 'POST',
      headers: { 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) },
      body: stream
    });
    expect(request.headers.get('Content-Length')).toBeNull();
    const result = await client().handleWebhookPost(request);
    expect(result.status).toBe(413);
    expect(canceled).toBe(true);
  });
});

function transportFailure(error: unknown): MetaCloudTransportError {
  if (!(error instanceof MetaCloudTransportError)) throw new Error('Expected MetaCloudTransportError');
  return error;
}

describe('Meta Cloud API error explainer (#413)', () => {
  const input = { to: recipient, text: 'Hi', lastInboundAtMs: fixedNow - 1_000 };

  test('a 190 envelope surfaces code, subcode, trace and fix-config classification without echoing the raw message', async () => {
    const { fetcher } = fakeFetch(() => Response.json({
      error: {
        message: 'Error validating access token: session secret detail',
        type: 'OAuthException', code: 190, error_subcode: 463, fbtrace_id: 'trace-190'
      }
    }, { status: 400 }));
    const failure = await client({ fetcher }).sendText(input).then(
      () => { throw new Error('Expected send to fail'); },
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(MetaCloudTransportError);
    const transportError = transportFailure(failure);
    expect(transportError.code).toBe('WHATSAPP_ACCEPTANCE_AMBIGUOUS');
    expect(transportError.metaError).toMatchObject({
      code: 190, subcode: 463, fbtraceId: 'trace-190',
      classification: 'fix_config', retryable: false, field: 'access_token'
    });
    expect(transportError.message).toContain('expired');
    expect(transportError.message).toContain('trace-190');
    expect(String(failure)).not.toContain('session secret detail');
    expect(String(failure)).not.toContain(config.accessToken);
  });

  test('template-paused and rate-limit envelopes classify for the send path', async () => {
    const paused = client({ fetcher: fakeFetch(() => Response.json({
      error: { code: 132015, fbtrace_id: 'trace-paused' }
    }, { status: 400 })).fetcher });
    const pausedFailure = await paused.sendTemplate({
      to: recipient, template: { name: 'order_update', languageCode: 'en_US' },
      eligibility: { optedInAtMs: fixedNow - 1_000, approvedTemplate: true }
    }).then(() => { throw new Error('Expected send to fail'); }, (error: unknown) => error);
    expect(transportFailure(pausedFailure).metaError).toMatchObject({
      code: 132015, classification: 'fix_config', field: 'template'
    });

    const limited = client({ fetcher: fakeFetch(() => Response.json({
      error: { code: 131048 }
    }, { status: 400 })).fetcher });
    const limitedFailure = await limited.sendText(input).then(
      () => { throw new Error('Expected send to fail'); }, (error: unknown) => error
    );
    expect(transportFailure(limitedFailure).metaError).toMatchObject({
      code: 131048, classification: 'retryable', retryable: true
    });
  });

  test('malformed error bodies fall back to HTTP-status classification and scrubbed details ride along', async () => {
    const malformed = client({ fetcher: fakeFetch(() => new Response('{not json', { status: 502 })).fetcher });
    const malformedFailure = await malformed.sendText(input).then(
      () => { throw new Error('Expected send to fail'); }, (error: unknown) => error
    );
    expect(transportFailure(malformedFailure).metaError).toMatchObject({
      httpStatus: 502, classification: 'retryable'
    });

    const withDetails = client({ fetcher: fakeFetch(() => Response.json({
      error: {
        code: 131026, fbtrace_id: 'trace-26',
        error_data: { details: `Message undeliverable to ${recipient}` }
      }
    }, { status: 400 })).fetcher });
    const detailsFailure = await withDetails.sendText(input).then(
      () => { throw new Error('Expected send to fail'); }, (error: unknown) => error
    );
    const explained = transportFailure(detailsFailure).metaError;
    expect(explained).toMatchObject({ code: 131026, classification: 'recipient', fbtraceId: 'trace-26' });
    expect(explained?.details).toBeDefined();
    expect(explained?.details).not.toContain(recipient);
    expect(String(detailsFailure)).not.toContain(recipient);
  });
});

describe('Meta Cloud API phone health (#413)', () => {
  test('fetches quality rating and messaging tier for the configured number', async () => {
    const { fetcher, calls } = fakeFetch((url) => url.includes('whatsapp_business_manager_messaging_limit')
      ? Response.json({ whatsapp_business_manager_messaging_limit: 'TIER_10K' })
      : Response.json({ quality_rating: 'YELLOW', display_phone_number: '+20 111 222 3333' }));
    const health = await client({ fetcher }).fetchPhoneHealth();
    expect(health).toEqual({
      qualityRating: 'YELLOW',
      messagingLimit: { kind: 'tier', perDay: 10_000 },
      messagingLimitState: 'reported',
      displayPhoneNumber: '+20 111 222 3333'
    });
    expect(calls[0]?.url).toContain(`/${phoneNumberId}?fields=quality_rating,display_phone_number`);
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe(`Bearer ${config.accessToken}`);
  });

  test('a failing tier lookup does not fail the health check but is reported as unavailable', async () => {
    const { fetcher, calls } = fakeFetch((url) => url.includes('whatsapp_business_manager_messaging_limit')
      ? Response.json({ error: { code: 100 } }, { status: 400 })
      : Response.json({ quality_rating: 'GREEN' }));
    const health = await client({ fetcher }).fetchPhoneHealth();
    expect(calls.some((call) => call.url.includes('whatsapp_business_manager_messaging_limit'))).toBe(true);
    expect(health.qualityRating).toBe('GREEN');
    expect(health.messagingLimit).toBeNull();
    expect(health.messagingLimitState).toBe('unavailable');
    expect(health.messagingLimitUnavailable?.code).toBe(100);
  });

  test('oversized error bodies stop reading at the cap and fall back to HTTP status', async () => {
    let chunksRead = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead += 1;
        controller.enqueue(new Uint8Array(32_768).fill(65));
      }
    });
    const { fetcher } = fakeFetch(() => new Response(stream, { status: 502 }));
    const failure = await client({ fetcher }).fetchPhoneHealth().then(
      () => { throw new Error('Expected health lookup to fail'); }, (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(MetaCloudTransportError);
    expect(chunksRead).toBeLessThanOrEqual(4);
    expect(transportFailure(failure).metaError).toMatchObject({ httpStatus: 502, classification: 'retryable' });
  });

  test('a rejected health lookup throws the classified explanation', async () => {
    const { fetcher } = fakeFetch(() => Response.json({
      error: { code: 190, error_subcode: 467, fbtrace_id: 'trace-health' }
    }, { status: 400 }));
    const failure = await client({ fetcher }).fetchPhoneHealth().then(
      () => { throw new Error('Expected health lookup to fail'); }, (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(MetaCloudTransportError);
    expect(transportFailure(failure).metaError).toMatchObject({
      code: 190, subcode: 467, fbtraceId: 'trace-health', classification: 'fix_config', field: 'access_token'
    });
  });
});

describe('Meta Cloud API acceptance ambiguity', () => {
  test('never fabricates a native message ID after missing, failed or ambiguous provider responses', async () => {
    const noId = client({ fetcher: fakeFetch(() => Response.json({ messages: [{}] })).fetcher });
    const rejected = client({ fetcher: fakeFetch(() => Response.json({
      error: { message: 'provider message with sensitive data' }
    }, { status: 403 })).fetcher });
    const timedOut = client({ fetcher: fakeFetch(() => { throw new Error('internal credential detail'); }).fetcher });
    const input = { to: recipient, text: 'Hi', lastInboundAtMs: fixedNow - 1_000 };
    for (const transport of [noId, rejected, timedOut]) {
      try {
        await transport.sendText(input);
        throw new Error('Expected ambiguous delivery');
      } catch (error) {
        expect(error).toMatchObject({ code: 'WHATSAPP_ACCEPTANCE_AMBIGUOUS' });
        expect(String(error)).not.toContain('sensitive data');
        expect(String(error)).not.toContain('credential detail');
        expect(String(error)).not.toContain(config.accessToken);
      }
    }
  });
});


const graphErrorBody = (code: number, extra: Record<string, unknown> = {}) => JSON.stringify({
  error: { message: 'raw provider text with SECRETTOKENVALUE', code, fbtrace_id: 'TraceXYZ9', ...extra }
});

describe('Meta explainer coverage on every Graph surface (#413 max pass)', () => {

  test('media lookup failure carries the classified explanation, not a bare HTTP status', async () => {
    const transport = client({ fetcher: fakeFetch(() => new Response(graphErrorBody(190, { error_subcode: 463 }), { status: 400 })).fetcher });
    try {
      await transport.downloadMedia('123456789', 1024);
      throw new Error('expected media failure');
    } catch (error) {
      expect(error).toBeInstanceOf(MetaCloudMediaError);
      if (!(error instanceof MetaCloudMediaError)) throw new Error('expected MetaCloudMediaError', { cause: error });
      const mediaError = error;
      expect(mediaError.metaError?.classification).toBe('fix_config');
      expect(mediaError.metaError?.code).toBe(190);
      expect(mediaError.metaError?.nextAction).toBe('fix_configuration');
      expect(mediaError.message).toContain('Meta code 190/463');
      expect(mediaError.message).not.toContain('SECRETTOKENVALUE');
      expect(mediaError.metaError && metaRetryDecision(mediaError.metaError, 'read').action).toBe('fail_fast');
    }
  });

  test('media lookup network failure is a retryable read failure with an explanation', async () => {
    const transport = client({ fetcher: fakeFetch(() => { throw new Error('socket detail'); }).fetcher });
    try {
      await transport.downloadMedia('123456789', 1024);
      throw new Error('expected media failure');
    } catch (error) {
      if (!(error instanceof MetaCloudMediaError)) throw new Error('expected MetaCloudMediaError', { cause: error });
      const mediaError = error;
      expect(mediaError.metaError?.httpStatus).toBe(0);
      expect(mediaError.metaError && metaRetryDecision(mediaError.metaError, 'read').action).toBe('retry');
      expect(mediaError.message).not.toContain('socket detail');
    }
  });

  test('send network failure and unreadable acceptance stay ambiguous with an explanation attached', async () => {
    const network = client({ fetcher: fakeFetch(() => { throw new Error('socket detail'); }).fetcher });
    const unreadable = client({ fetcher: fakeFetch(() => new Response('not json', { status: 200 })).fetcher });
    for (const transport of [network, unreadable]) {
      try {
        await transport.sendText({ to: recipient, text: 'Hi', lastInboundAtMs: fixedNow - 1_000 });
        throw new Error('expected ambiguous failure');
      } catch (error) {
        if (!(error instanceof MetaCloudTransportError)) throw new Error('expected MetaCloudTransportError', { cause: error });
        const transportError = error;
        expect(transportError.code).toBe('WHATSAPP_ACCEPTANCE_AMBIGUOUS');
        expect(transportError.metaError?.acceptance).toBe('ambiguous');
        expect(transportError.metaError && metaRetryDecision(transportError.metaError, 'send').action).toBe('hold_uncertain');
        expect(transportError.message).not.toContain('socket detail');
      }
    }
  });

  test('voice upload rejection carries its explanation on the not-sent error', async () => {
    const transport = client({ fetcher: fakeFetch(() => new Response(graphErrorBody(190), { status: 400 })).fetcher });
    try {
      await transport.sendVoiceNote({ to: recipient, audio: Buffer.from('OggS'), lastInboundAtMs: fixedNow - 1_000 });
      throw new Error('expected upload failure');
    } catch (error) {
      expect(error).toBeInstanceOf(MetaCloudNotSentError);
      if (!(error instanceof MetaCloudNotSentError)) throw new Error('expected MetaCloudNotSentError', { cause: error });
      const notSent = error;
      expect(notSent.metaError?.classification).toBe('fix_config');
      expect(notSent.metaError && metaRetryDecision(notSent.metaError, 'pre_send').action).toBe('fail_fast');
      expect(notSent.message).not.toContain('SECRETTOKENVALUE');
    }
  });

  test('phone health reports a failed tier lookup explicitly while keeping quality', async () => {
    const transport = client({ fetcher: fakeFetch((url) => url.includes('whatsapp_business_manager_messaging_limit')
      ? new Response(graphErrorBody(10), { status: 403 })
      : Response.json({ quality_rating: 'GREEN', display_phone_number: '+20 111 222 3333' })).fetcher });
    const health = await transport.fetchPhoneHealth();
    expect(health.qualityRating).toBe('GREEN');
    expect(health.messagingLimit).toBeNull();
    expect(health.messagingLimitState).toBe('unavailable');
    expect(health.messagingLimitUnavailable?.classification).toBe('fix_config');
    expect(health.messagingLimitUnavailable?.fbtraceId).toBe('TraceXYZ9');
  });

  test('failed-delivery webhook carries the classified status error without raw text', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: event => { events.push(event); } });
    const payload = envelope({ statuses: [{
      id: nativeId, status: 'failed', recipient_id: recipient,
      errors: [{ code: 131047, title: 'Re-engagement message', message: 'raw text 201112223333 SECRETTOKENVALUE' }]
    }] });
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.kind === 'delivery_failed' ? event.metaError?.classification : undefined).toBe('recipient');
    expect(event?.kind === 'delivery_failed' ? event.metaError?.nextAction : undefined).toBe('fix_recipient');
    expect(JSON.stringify(events)).not.toContain('SECRETTOKENVALUE');
    expect(JSON.stringify(events)).not.toContain('raw text');
  });
});

describe('interactive reply transport boundary', () => {
  const payload = { kind: 'buttons', body: 'Pick one', buttons: [{id: 'one', title: 'One'}] } as const;
  test('sends one validated native prompt and refuses invalid input before network', async () => {
    const { fetcher, calls } = fakeFetch();
    const api = client({ fetcher });
    expect(await api.sendInteractive({ to: recipient, payload, lastInboundAtMs: fixedNow - 1000 })).toEqual({ messageId: nativeId });
    expect(bodyOf(calls[0])).toMatchObject({to: recipient, type: 'interactive', interactive: {type: 'button', action: {buttons: [{type: 'reply', reply: {id: 'one', title: 'One'}}]}}});
    await rejects(api.sendInteractive({ to: recipient, payload: { ...payload, buttons: [] }, lastInboundAtMs: fixedNow - 1000 }), MetaCloudNotSentError);
    await rejects(api.sendInteractive({ to: recipient, payload, lastInboundAtMs: fixedNow - 86_400_000 }), MetaCloudNotSentError);
    expect(calls).toHaveLength(1);
  });

  test('only delivers a typed native selection when the signed payload names the originating prompt', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const api = client({ onEvent: (event) => { events.push(event); } });
    const message = {id: nativeId, from: recipient, timestamp: String(fixedNow / 1000), type: 'interactive',
      interactive: {type: 'button_reply', button_reply: {id: 'one', title: 'One'}}};
    const quoted = {...message, context: {id: 'wamid.prompt'}};
    const rejected = await api.handleWebhookPost(signedWebhook(envelope({ messages: [quoted] }), 'invalid-secret'));
    expect(rejected.status).toBe(401);
    expect(events).toHaveLength(0);
    await api.handleWebhookPost(signedWebhook(envelope({ messages: [message, { ...quoted, id: 'wamid.quoted' }, { ...quoted, id: 'wamid.other', interactive: { type: 'button_reply', button_reply: { id: ' one', title: 'One' } } }] })));
    expect(events.map(e => e.kind)).toEqual(['unsupported_content', 'interactive_reply', 'unsupported_content']);
    expect(events[1]).toMatchObject({chatId, nativeMessageId: 'wamid.quoted', quotedMessageId: 'wamid.prompt',
      tap: {tapKind: 'button_reply', selectedId: 'one', selectedTitle: 'One'}});
  });
});

describe('per-chat webhook dispatch (#448 L7)', () => {
  test('a slow handler on one chat does not delay another chat', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const seen: string[] = [];
    const transport = client({ onEvent: async (event) => {
      if (!('chatId' in event)) return;
      if (event.chatId.startsWith('201000000001')) await blocked;
      seen.push(event.chatId);
    } });
    const slowPayload = envelope({ messages: [
      { id: 'wamid.SLOW', from: '201000000001', type: 'text', text: { body: 'hi' }, timestamp: String(Math.floor(fixedNow / 1000)) },
    ] });
    const fastPayload = envelope({ messages: [
      { id: 'wamid.FAST', from: '201000000002', type: 'text', text: { body: 'hi' }, timestamp: String(Math.floor(fixedNow / 1000)) },
    ] });
    const slow = transport.handleWebhookPost(signedWebhook(slowPayload));
    expect((await transport.handleWebhookPost(signedWebhook(fastPayload))).status).toBe(200);
    expect(seen).toEqual(['201000000002@s.whatsapp.net']);
    release();
    expect((await slow).status).toBe(200);
    expect(seen).toEqual(['201000000002@s.whatsapp.net', '201000000001@s.whatsapp.net']);
  });

  test('keeps same-chat order and still processes a duplicate once', async () => {
    const seen: string[] = [];
    const transport = client({ onEvent: async (event) => {
      await Promise.resolve();
      if ('nativeMessageId' in event) seen.push(event.nativeMessageId);
    } });
    const ts = String(Math.floor(fixedNow / 1000));
    const payload = envelope({ messages: [
      { id: 'wamid.ONE', from: '201000000003', type: 'text', text: { body: '1' }, timestamp: ts },
      { id: 'wamid.TWO', from: '201000000003', type: 'text', text: { body: '2' }, timestamp: ts },
    ] });
    await Promise.all([
      transport.handleWebhookPost(signedWebhook(payload)),
      transport.handleWebhookPost(signedWebhook(payload)),
    ]);
    expect(seen).toEqual(['wamid.ONE', 'wamid.TWO']);
  });
});
