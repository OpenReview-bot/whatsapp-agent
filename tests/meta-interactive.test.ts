import { rejects } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  MetaCloudApi, MetaCloudNotSentError,
  type MetaCloudApiConfig, type MetaCloudWebhookEvent
} from '../src/transport/meta-cloud-api';
import type { InteractivePayload } from '../src/domain/interactive-message';

const phoneNumberId = '12345098765';
const recipient = '201112223333';
const chatId = `${recipient}@s.whatsapp.net`;
const nativeId = 'wamid.HBgSINTERACTIVE1';
const config: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId,
  businessAccountId: 'waba-123',
  accessToken: ['test', 'cloud', 'access'].join('-'),
  appSecret: ['test', 'webhook', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'verify', 'code'].join('-')
};
const fixedNow = 1_785_000_000_000;

const buttons: InteractivePayload = {
  kind: 'buttons',
  body: 'Confirm your order?',
  buttons: [{ id: 'confirm', title: 'Confirm' }, { id: 'cancel', title: 'Cancel' }]
};

function fakeFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: url instanceof Request ? url.url : String(url), init: init ?? {} });
    return Response.json({ messaging_product: 'whatsapp', messages: [{ id: nativeId }] }, { status: 200 });
  };
  return { fetcher: Object.assign(fetcher, { preconnect: () => { throw new Error('Unexpected preconnect'); } }), calls };
}

function client(options: { fetcher?: typeof fetch; onEvent?: (event: MetaCloudWebhookEvent) => void | Promise<void> } = {}) {
  return new MetaCloudApi({ config, fetch: options.fetcher, now: () => fixedNow, onEvent: options.onEvent });
}

function signedWebhook(value: unknown) {
  const body = JSON.stringify(value);
  const computed = 'sha256=' + createHmac('sha256', config.appSecret).update(body).digest('hex');
  return new Request('https://local.example/api/meta/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': computed },
    body
  });
}

function envelope(messages: unknown[]) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba-123',
      changes: [{
        field: 'messages',
        value: { metadata: { phone_number_id: phoneNumberId }, messages }
      }]
    }]
  };
}

function requestBody(calls: Array<{ init: RequestInit }>): unknown {
  const body = calls[0]?.init.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON string request body');
  return JSON.parse(body) as unknown;
}

describe('#418 Meta Cloud interactive send', () => {
  test('sends reply buttons inside the service window with the exact Meta shape', async () => {
    const { fetcher, calls } = fakeFetch();
    const sent = await client({ fetcher }).sendInteractive({ to: chatId, payload: buttons, lastInboundAtMs: fixedNow - 60_000 });
    expect(sent.messageId).toBe(nativeId);
    expect(calls).toHaveLength(1);
    expect(requestBody(calls)).toEqual({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: 'Confirm your order?' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'confirm', title: 'Confirm' } },
            { type: 'reply', reply: { id: 'cancel', title: 'Cancel' } }
          ]
        }
      }
    });
  });

  test('sends lists inside the service window', async () => {
    const { fetcher, calls } = fakeFetch();
    await client({ fetcher }).sendInteractive({
      to: chatId, lastInboundAtMs: fixedNow - 60_000,
      payload: { kind: 'list', body: 'Pick', buttonLabel: 'Choose', sections: [{ title: 'Slots', rows: [{ id: 'a', title: 'A', description: 'First' }] }] }
    });
    expect(requestBody(calls)).toMatchObject({
      interactive: {
        type: 'list',
        action: { button: 'Choose', sections: [{ title: 'Slots', rows: [{ id: 'a', title: 'A', description: 'First' }] }] }
      }
    });
  });

  test('outside the 24-hour window interactive fails before any network call and points at templates', async () => {
    const { fetcher, calls } = fakeFetch();
    const error = await client({ fetcher }).sendInteractive({
      to: chatId, payload: buttons, lastInboundAtMs: fixedNow - 24 * 60 * 60 * 1000
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MetaCloudNotSentError);
    if (!(error instanceof MetaCloudNotSentError)) throw new Error('Expected MetaCloudNotSentError');
    expect(error.message).toMatch(/recent customer message/i);
    expect(calls).toHaveLength(0);
  });

  test('an invalid payload fails before any network call with actionable field errors', async () => {
    const { fetcher, calls } = fakeFetch();
    const error = await client({ fetcher }).sendInteractive({
      to: chatId, lastInboundAtMs: fixedNow - 60_000,
      payload: { kind: 'buttons', body: 'x', buttons: [{ id: 'a', title: 't'.repeat(21) }] }
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MetaCloudNotSentError);
    if (!(error instanceof MetaCloudNotSentError)) throw new Error('Expected MetaCloudNotSentError');
    expect(error.message).toMatch(/Invalid interactive prompt/);
    expect(calls).toHaveLength(0);
    await rejects(client({ fetcher }).sendInteractive({
      to: 'not-a-number', payload: buttons, lastInboundAtMs: fixedNow - 60_000
    }));
    expect(calls).toHaveLength(0);
  });
});

describe('#418 Meta Cloud interactive webhook taps', () => {
  test('a button_reply webhook becomes an interactive_tap event with its prompt context', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: (event) => { events.push(event); } });
    const response = await transport.handleWebhookPost(signedWebhook(envelope([{
      from: recipient, id: 'wamid.TAPBUTTON1', timestamp: '1785000000', type: 'interactive',
      context: { from: phoneNumberId, id: 'wamid.PROMPT1' },
      interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'Confirm' } }
    }])));
    expect(response.status).toBe(200);
    expect(events).toEqual([{
      kind: 'interactive_reply', chatId, nativeMessageId: 'wamid.TAPBUTTON1', timestampMs: 1_785_000_000_000,
      tap: { tapKind: 'button_reply', selectedId: 'confirm', selectedTitle: 'Confirm' },
      quotedMessageId: 'wamid.PROMPT1'
    }]);
  });

  test('a list_reply webhook carries the row description', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: (event) => { events.push(event); } });
    await transport.handleWebhookPost(signedWebhook(envelope([{
      from: recipient, id: 'wamid.TAPLIST1', timestamp: '1785000000', type: 'interactive',
      context: { from: phoneNumberId, id: 'wamid.PROMPT2' },
      interactive: { type: 'list_reply', list_reply: { id: 'slot_9', title: '09:00', description: 'First slot' } }
    }])));
    expect(events).toEqual([{
      kind: 'interactive_reply', chatId, nativeMessageId: 'wamid.TAPLIST1', timestampMs: 1_785_000_000_000,
      tap: { tapKind: 'list_reply', selectedId: 'slot_9', selectedTitle: '09:00', selectedDescription: 'First slot' },
      quotedMessageId: 'wamid.PROMPT2'
    }]);
  });

  test('a malformed interactive webhook surfaces as unsupported_content, never a faked tap', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: (event) => { events.push(event); } });
    await transport.handleWebhookPost(signedWebhook(envelope([{
      from: recipient, id: 'wamid.TAPBAD1', timestamp: '1785000000', type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { title: 'No id' } }
    }])));
    expect(events).toEqual([{ kind: 'unsupported_content', chatId, nativeMessageId: 'wamid.TAPBAD1', messageType: 'interactive' }]);
  });

  test('a redelivered tap webhook is handled once (provider message id idempotency)', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const transport = client({ onEvent: (event) => { events.push(event); } });
    const payload = envelope([{
      from: recipient, id: 'wamid.TAPDUP1', timestamp: '1785000000', type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'Confirm' } }
    }]);
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect((await transport.handleWebhookPost(signedWebhook(payload))).status).toBe(200);
    expect(events).toHaveLength(1);
  });
});
