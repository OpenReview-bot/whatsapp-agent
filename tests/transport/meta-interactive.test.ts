import { rejects } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  MetaCloudApi,
  type MetaCloudApiConfig,
  type MetaCloudWebhookEvent,
} from '../../src/transport/meta-cloud-api';
import {
  buildInteractiveMessage,
  validateInteractive,
  INTERACTIVE_LIMITS,
} from '../../src/transport/meta-interactive';
import { supportsFeature, transportCapabilities } from '../../src/transport/capabilities';

/**
 * #418: tap-to-answer choices. The payload shape is validated once, before the
 * network call, and an inbound tap comes back as a stable id the moderator can
 * read as a deterministic intent instead of guessing from free text.
 */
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
  webhookVerifyToken: ['test', 'verify', 'code'].join('-'),
};
const fixedNow = 1_785_000_000_000;

function fakeFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: url instanceof Request ? url.url : String(url), init: init ?? {} });
    return Response.json({ messaging_product: 'whatsapp', messages: [{ id: nativeId }] }, { status: 200 });
  };
  return { fetcher: Object.assign(fetcher, { preconnect: () => { throw new Error('Unexpected preconnect'); } }), calls };
}

function client(options: { fetcher?: typeof fetch; onEvent?: (event: MetaCloudWebhookEvent) => void | Promise<void> } = {}) {
  return new MetaCloudApi({
    config,
    ...(options.fetcher ? { fetch: options.fetcher } : {}),
    now: () => fixedNow,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });
}

function signedWebhook(value: unknown) {
  const body = JSON.stringify(value);
  return new Request('https://local.example/api/meta/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', config.appSecret).update(body).digest('hex'),
    },
    body,
  });
}

function envelope(value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba-123',
      changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, ...value } }],
    }],
  };
}

function inboundMessage(message: Record<string, unknown>) {
  return envelope({
    messages: [{
      id: nativeId,
      from: recipient,
      timestamp: String(Math.floor(fixedNow / 1000)),
      ...message,
    }],
  });
}

describe('#418 interactive payload validation', () => {
  test('accepts three reply buttons and rejects a fourth', () => {
    const three = validateInteractive({
      kind: 'buttons',
      body: 'أكد طلبك؟',
      buttons: [
        { id: 'confirm', title: 'تأكيد' },
        { id: 'change', title: 'تعديل' },
        { id: 'cancel', title: 'إلغاء' },
      ],
    });
    expect(three.ok).toBe(true);

    const four = validateInteractive({
      kind: 'buttons',
      body: 'أكد طلبك؟',
      buttons: [
        { id: 'a', title: 'أ' },
        { id: 'b', title: 'ب' },
        { id: 'c', title: 'ج' },
        { id: 'd', title: 'د' },
      ],
    });
    expect(four.ok).toBe(false);
    if (!four.ok) expect(four.reason).toMatch(/at most 3 buttons/i);
  });

  test('rejects a button title past the Meta cap and a duplicate id', () => {
    const longTitle = validateInteractive({
      kind: 'buttons',
      body: 'x',
      buttons: [{ id: 'a', title: 'x'.repeat(INTERACTIVE_LIMITS.buttonTitle + 1) }],
    });
    expect(longTitle.ok).toBe(false);

    const duplicate = validateInteractive({
      kind: 'buttons',
      body: 'x',
      buttons: [{ id: 'same', title: 'a' }, { id: 'same', title: 'b' }],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.reason).toMatch(/duplicate/i);
  });

  test('rejects an empty body and a list past the row cap', () => {
    expect(validateInteractive({ kind: 'buttons', body: '   ', buttons: [{ id: 'a', title: 'a' }] }).ok).toBe(false);

    const rows = Array.from({ length: INTERACTIVE_LIMITS.totalRows + 1 }, (_, i) => ({ id: `row-${i}`, title: `r${i}` }));
    const tooManyRows = validateInteractive({
      kind: 'list',
      body: 'اختر موعد',
      buttonText: 'المواعيد',
      sections: [{ title: 'غداً', rows }],
    });
    expect(tooManyRows.ok).toBe(false);
  });

  test('accepts a list within the caps and builds the Meta shape', () => {
    const payload = validateInteractive({
      kind: 'list',
      body: 'اختر موعد الاستلام',
      header: 'الاستلام',
      buttonText: 'المواعيد',
      sections: [{ title: 'غداً', rows: [{ id: 'slot-1', title: '10:00', description: 'متاح' }] }],
    });
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;

    const message = buildInteractiveMessage(recipient, payload.payload);
    expect(message).toEqual({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'interactive',
      interactive: {
        type: 'list',
        header: { type: 'text', text: 'الاستلام' },
        body: { text: 'اختر موعد الاستلام' },
        action: {
          button: 'المواعيد',
          sections: [{ title: 'غداً', rows: [{ id: 'slot-1', title: '10:00', description: 'متاح' }] }],
        },
      },
    });
  });
});

describe('#418 interactive sends and taps', () => {
  test('sends reply buttons inside a proven service window', async () => {
    const { fetcher, calls } = fakeFetch();
    const api = client({ fetcher });
    const sent = await api.sendInteractive({
      to: chatId,
      lastInboundAtMs: fixedNow - 30_000,
      payload: {
        kind: 'buttons',
        body: 'أكد طلبك؟',
        buttons: [{ id: 'confirm', title: 'تأكيد' }, { id: 'cancel', title: 'إلغاء' }],
      },
    });
    expect(sent).toEqual({ messageId: nativeId });
    expect(calls).toHaveLength(1);
    const body = calls[0]?.init.body;
    if (typeof body !== 'string') throw new Error('Expected a JSON request body');
    expect(JSON.parse(body)).toEqual({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: 'أكد طلبك؟' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'confirm', title: 'تأكيد' } },
            { type: 'reply', reply: { id: 'cancel', title: 'إلغاء' } },
          ],
        },
      },
    });
  });

  test('refuses an invalid payload before any network call, and outside the service window', async () => {
    const { fetcher, calls } = fakeFetch();
    const api = client({ fetcher });
    await rejects(api.sendInteractive({
      to: chatId,
      lastInboundAtMs: fixedNow - 30_000,
      payload: { kind: 'buttons', body: 'x', buttons: [] },
    }));
    await rejects(api.sendInteractive({
      to: chatId,
      lastInboundAtMs: fixedNow - 25 * 60 * 60 * 1000,
      payload: { kind: 'buttons', body: 'x', buttons: [{ id: 'a', title: 'a' }] },
    }));
    expect(calls).toHaveLength(0);
  });

  test('parses a button tap and a list tap into stable ids', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const inbound = client({ onEvent: (event) => { events.push(event); } });

    expect((await inbound.handleWebhookPost(signedWebhook(inboundMessage({
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'تأكيد' } },
    })))).status).toBe(200);

    expect((await inbound.handleWebhookPost(signedWebhook(inboundMessage({
      id: 'wamid.HBgSMTIzNDU2Nzg6',
      type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { id: 'slot-1', title: '10:00', description: 'متاح' } },
    })))).status).toBe(200);

    expect(events).toEqual([
      { kind: 'interactive_reply', chatId, nativeMessageId: nativeId, timestampMs: fixedNow, replyKind: 'button', replyId: 'confirm', replyTitle: 'تأكيد' },
      { kind: 'interactive_reply', chatId, nativeMessageId: 'wamid.HBgSMTIzNDU2Nzg6', timestampMs: fixedNow, replyKind: 'list', replyId: 'slot-1', replyTitle: '10:00' },
    ]);
  });

  test('an interactive message without a usable reply id stays unsupported content', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const inbound = client({ onEvent: (event) => { events.push(event); } });
    expect((await inbound.handleWebhookPost(signedWebhook(inboundMessage({
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { title: 'no id' } },
    })))).status).toBe(200);
    expect(events).toEqual([{ kind: 'unsupported_content', chatId, nativeMessageId: nativeId, messageType: 'interactive' }]);
  });
});

describe('#418 capability contract', () => {
  test('declares interactive on Meta Cloud and text fallback on Baileys', () => {
    expect(supportsFeature(transportCapabilities('meta-cloud'), 'interactive')).toBe(true);
    expect(supportsFeature(transportCapabilities('baileys'), 'interactive')).toBe(false);
  });
});
