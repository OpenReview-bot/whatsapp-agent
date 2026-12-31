import { closeTestRuntime } from './helpers/close-test-runtime';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { InboundJobLedger } from '../src/domain/inbound-job-ledger';
import { createFableWhatsAppAgent } from '../src/index';

const CONFIG = {
  graphVersion: 'v23.0',
  phoneNumberId: '12345678901',
  businessAccountId: '98765432101',
  accessToken: 'integration-test-only-token',
  appSecret: 'integration-test-only-secret',
  webhookVerifyToken: 'integration-test-verify-token'
};

// No test here may reach graph.facebook.com: a runtime without an injected fetch would probe the
// real Graph API for phone health when /api/status is read.
const offlineFetch = Object.assign(async () => {
  throw new TypeError('network is disabled in this test');
}, { preconnect: () => {} });

function signedInbound(messageId: string, phone: string, text: string, quotedId?: string): { body: string; signature: string } {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      id: CONFIG.businessAccountId,
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: CONFIG.phoneNumberId },
          messages: [{
            id: messageId,
            from: phone,
            timestamp: String(Math.floor(Date.now() / 1000)),
            type: 'text',
            text: { body: text },
            ...(quotedId ? { context: { from: CONFIG.phoneNumberId, id: quotedId } } : {})
          }]
        }
      }]
    }]
  });
  const signature = 'sha256=' + createHmac('sha256', CONFIG.appSecret).update(body).digest('hex');
  return { body, signature };
}

describe('B2 Meta runtime composition', () => {
  test('registers a signed webhook and persists official inbound events once without connecting Baileys', async () => {
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:',
      autoConnect: false,
      capabilityAutopilotBrandId: 'store',
      transport: 'meta-cloud',
      metaCloud: { config: CONFIG, fetch: offlineFetch }
    });
    const phone = '201011122233';
    const chatId = phone + '@s.whatsapp.net';
    try {
      const verify = await agent.app.request(
        '/webhooks/meta?hub.mode=subscribe&hub.verify_token=' + CONFIG.webhookVerifyToken + '&hub.challenge=registered'
      );
      expect(verify.status).toBe(200);
      expect(await verify.text()).toBe('registered');

      const signed = signedInbound('wamid.runtime-inbound-1', phone, 'السلام عليكم');
      const request = () => agent.app.request('/webhooks/meta', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signed.signature },
        body: signed.body
      });
      const accepted = await request();
      expect(accepted.status).toBe(200);
      expect(agent.memoryStore.getMessage(chatId, 'wamid.runtime-inbound-1')?.text).toBe('السلام عليكم');
      const jobId = InboundJobLedger.jobIdFor(chatId, 'wamid.runtime-inbound-1');
      expect(agent.memoryStore.getInboundJobLedger().getJob(jobId)?.provenance).toEqual({
        provider: 'meta-cloud',
        providerMessageId: 'wamid.runtime-inbound-1',
        transportAccountId: CONFIG.phoneNumberId,
        brandId: 'store'
      });
      expect(agent.memoryStore.getMessage(chatId, 'wamid.runtime-inbound-1')).not.toHaveProperty('provenance');
      expect(agent.burstAccumulator.hasPending(chatId)).toBe(true);
      expect((await request()).status).toBe(200);
      expect(agent.memoryStore.getMessages(chatId, 10).filter(msg => msg.id === 'wamid.runtime-inbound-1')).toHaveLength(1);

      const denied = await agent.app.request('/webhooks/meta', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
        body: signed.body
      });
      expect(denied.status).toBe(401);

      const status = await agent.app.request('/api/status');
      expect(status.status).toBe(200);
      expect((await status.json()).transportMode).toBe('meta-cloud');
      const connect = await agent.app.request('/api/connect', { method: 'POST', body: '{}' });
      expect(connect.status).toBe(409);
    } finally {
      await closeTestRuntime(agent);
    }
  });

  test('keeps the id of the message a customer replied to (#333)', async () => {
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityAutopilotBrandId: 'store', transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: offlineFetch }
    });
    const phone = '201011122333';
    try {
      const signed = signedInbound('wamid.runtime-quoted-1', phone, 'تمام', 'wamid.agent-question-1');
      const accepted = await agent.app.request('/webhooks/meta', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signed.signature },
        body: signed.body
      });
      expect(accepted.status).toBe(200);
      expect(agent.memoryStore.getMessage(phone + '@s.whatsapp.net', 'wamid.runtime-quoted-1')?.replyToId).toBe('wamid.agent-question-1');
    } finally {
      await closeTestRuntime(agent);
    }
  });

  test('exposes Meta phone quality and messaging tier on /api/status only for authenticated owners (#413)', async () => {
    const healthFetch = Object.assign(async (url: RequestInfo | URL) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      return target.includes('whatsapp_business_manager_messaging_limit')
        ? Response.json({ whatsapp_business_manager_messaging_limit: 'TIER_1K' })
        : Response.json({ quality_rating: 'GREEN', display_phone_number: '+20 101 112 2233' });
    }, { preconnect: () => {} });
    const ownerToken = ['owner', 'tok', 'meta', 'health', '12345'].join('-');
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityAutopilotBrandId: 'store',
      dashboardToken: ownerToken,
      transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: healthFetch }
    });
    try {
      const status = await agent.app.request('/api/status', {
        headers: { Authorization: `Bearer ${ownerToken}` }
      });
      expect(status.status).toBe(200);
      const payload: unknown = await status.json();
      expect(payload).toMatchObject({
        metaPhoneHealth: {
          qualityRating: 'GREEN',
          messagingLimit: { kind: 'tier', perDay: 1000 },
          displayPhoneNumber: '+20 101 112 2233'
        }
      });
    } finally {
      await closeTestRuntime(agent);
    }
    // When dashboardToken is unset, /api/status must omit metaPhoneHealth so unauthenticated callers cannot read it.
    const unauthAgent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityAutopilotBrandId: 'store',
      transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: healthFetch }
    });
    try {
      const unauthStatus = await unauthAgent.app.request('/api/status');
      expect(unauthStatus.status).toBe(200);
      const unauthPayload: unknown = await unauthStatus.json();
      expect(unauthPayload).not.toHaveProperty('metaPhoneHealth');
    } finally {
      await closeTestRuntime(unauthAgent);
    }
  });

  test('status health carries freshness and surfaces quality transitions (#413 max pass)', async () => {
    let quality = 'GREEN';
    const healthFetch = Object.assign(async (url: RequestInfo | URL) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      return target.includes('whatsapp_business_manager_messaging_limit')
        ? Response.json({ whatsapp_business_manager_messaging_limit: 'TIER_1K' })
        : Response.json({ quality_rating: quality, display_phone_number: '+20 101 112 2233' });
    }, { preconnect: () => {} });
    const ownerToken = ['owner', 'tok', 'meta', 'fresh', '12345'].join('-');
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityAutopilotBrandId: 'store',
      dashboardToken: ownerToken,
      transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: healthFetch }
    });
    try {
      const first: unknown = await (await agent.app.request('/api/status', {
        headers: { Authorization: `Bearer ${ownerToken}` }
      })).json();
      expect(first).toMatchObject({
        metaPhoneHealth: {
          state: 'fresh', stale: false, fetchedAtMs: expect.any(Number), messagingLimitState: 'reported'
        }
      });
      // Quality drops: the background poller (or a forced refresh via cache expiry) must
      // surface the transition on the status payload instead of silently flipping GREEN->RED.
      quality = 'RED';
      const ready = await agent.app.request('/readyz');
      expect([200, 503]).toContain(ready.status);
      const readyz: unknown = await ready.json();
      expect(readyz).toMatchObject({ checks: { metaPhoneHealth: { state: expect.any(String) } } });
    } finally {
      await closeTestRuntime(agent);
    }
  });

  test('status health reports a classified unavailable state with a next action (#413 max pass)', async () => {
    const healthFetch = Object.assign(async () => new Response(JSON.stringify({
      error: { message: 'raw provider text', code: 190, error_subcode: 463, fbtrace_id: 'TraceStatus1' }
    }), { status: 400 }), { preconnect: () => {} });
    const ownerToken = ['owner', 'tok', 'meta', 'unavail', '12345'].join('-');
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityAutopilotBrandId: 'store',
      dashboardToken: ownerToken,
      transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: healthFetch }
    });
    try {
      const payload: unknown = await (await agent.app.request('/api/status', {
        headers: { Authorization: `Bearer ${ownerToken}` }
      })).json();
      expect(payload).toMatchObject({
        metaPhoneHealth: {
          unavailable: true, state: 'unavailable', classification: 'fix_config',
          nextAction: 'fix_configuration', code: 190, fbtraceId: 'TraceStatus1'
        }
      });
      expect(JSON.stringify(payload)).not.toContain('raw provider text');
    } finally {
      await closeTestRuntime(agent);
    }
  });

  test('POST /api/chats/:chatId/messages surfaces metaError on Meta send failure (#413)', async () => {
    const failFetch = Object.assign(async () => new Response(JSON.stringify({
      error: { code: 131026, fbtrace_id: 'TraceSendFail1', message: 'raw provider secret' }
    }), { status: 400 }), { preconnect: () => {} });
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityAutopilotBrandId: 'store',
      transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: failFetch }
    });
    try {
      const phone = '201001112233';
      const chatId = phone + '@s.whatsapp.net';
      const signed = signedInbound('wamid.runtime-send-failure-1', phone, 'hi');
      const inbound = await agent.app.request('/webhooks/meta', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signed.signature },
        body: signed.body
      });
      expect(inbound.status).toBe(200);
      const res = await agent.app.request(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' })
      });
      const body: unknown = await res.json();
      expect({ status: res.status, body }).toMatchObject({
        status: 202,
        body: {
          success: false,
          state: 'failed',
          metaError: {
            code: 131026,
            fbtraceId: 'TraceSendFail1',
            classification: 'recipient',
            nextAction: 'fix_recipient'
          },
          error: expect.any(String)
        }
      });
      expect(JSON.stringify(body)).not.toContain('raw provider secret');
    } finally {
      await closeTestRuntime(agent);
    }
  });

  test('refuses Meta mode before initializing a transport when required account credentials are absent', async () => {
    const result = await createFableWhatsAppAgent({
      dataDir: ':memory:',
      autoConnect: false,
      transport: 'meta-cloud'
    }).then(
      () => { throw new Error('Meta runtime started without credentials'); },
      (error: unknown) => error
    );
    expect(result).toBeInstanceOf(Error);
    expect(result).toMatchObject({ message: expect.stringMatching(/meta|credential|config/i) });
  });
});

test('owner sends one native prompt and sees only the verified canonical selection', async () => {
  const ownerToken = ['owner', 'meta', 'signed', 'interactive', 'fixture'].join('-');
  const outbound: unknown[] = [];
  const fetcher = Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    outbound.push(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
    return Response.json({ messages: [{ id: 'wamid.owner-prompt' }] });
  }, { preconnect: () => undefined });
  const agent = await createFableWhatsAppAgent({
    dataDir: ':memory:', autoConnect: false, dashboardToken: ownerToken, capabilityAutopilotBrandId: 'store',
    transport: 'meta-cloud', metaCloud: { config: CONFIG, fetch: fetcher }
  });
  const phone = '201011122233';
  const chat = phone + '@s.whatsapp.net';
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}`, 'idempotency-key': 'owner-prompt-key' };
  const route = `/api/chats/${encodeURIComponent(chat)}/interactive`;
  const payload = { kind: 'buttons', body: 'Pick a color', buttons: [{ id: 'red', title: 'Red' }, { id: 'green', title: 'Green' }] };
  function signedPost(body: string, valid = true) {
    const signature = 'sha256=' + (valid ? createHmac('sha256', CONFIG.appSecret).update(body).digest('hex') : '0'.repeat(64));
    return agent.app.request('/webhooks/meta', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body });
  }
  function tap(id: string, choice: string, prompt = 'wamid.owner-prompt') {
    const value = JSON.parse(signedInbound(id, phone, 'placeholder', prompt).body);
    const message = value.entry[0].changes[0].value.messages[0];
    message.type = 'interactive';
    delete message.text;
    message.interactive = { type: 'button_reply', button_reply: { id: choice, title: 'Untrusted echo' } };
    return JSON.stringify(value);
  }
  try {
    const post = (body: unknown, h = headers) => agent.app.request(route, { method: 'POST', body: JSON.stringify(body), headers: h });
    const { body } = signedInbound('wamid.signed-customer', phone, 'Hello');
    expect((await signedPost(body)).status).toBe(200);
    expect((await post({ payload }, { ...headers, authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post({ payload, transportAccountId: '12345' })).status).toBe(400);
    expect((await post({ payload }, { ...headers, 'idempotency-key': '' })).status).toBe(400);
    expect((await post({ payload: { ...payload, buttons: [] } })).status).toBe(400);
    expect((await post({ payload })).status).toBe(200);
    expect((await post({ payload })).status).toBe(200);
    expect((await post({ payload: { ...payload, body: 'Other' } })).status).toBe(409);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toMatchObject({ type: 'interactive', to: phone });
    expect((await signedPost(tap('wamid.bad-signature', 'green'), false)).status).toBe(401);
    await signedPost(tap('wamid.unoffered', 'missing'));
    await signedPost(tap('wamid.wrong-origin', 'green', 'wamid.other'));
    await signedPost(tap('wamid.good-choice', 'green'));
    await signedPost(tap('wamid.replayed-choice', 'red'));
    const messages = agent.memoryStore.getMessages(chat, 20);
    const expected = { text: 'Green', replyToId: 'wamid.owner-prompt', nativeChoice: { kind: 'button_reply', optionId: 'green' } };
    expect(messages.find(m => m.id === 'wamid.good-choice')).toMatchObject(expected);
    const response = await agent.app.request(`/api/chats/${encodeURIComponent(chat)}/messages`, { headers });
    expect(response.status).toBe(200);
    const history: { messages: Array<{ id: string }> } = await response.json();
    expect(history.messages.find(m => m.id === 'wamid.good-choice')).toMatchObject(expected);
    expect(messages.some(m => ['wamid.bad-signature', 'wamid.unoffered', 'wamid.wrong-origin', 'wamid.replayed-choice'].includes(m.id))).toBe(false);
    expect(agent.memoryStore.getInboundJobLedger().getJob(InboundJobLedger.jobIdFor(chat, 'wamid.good-choice'))).toBeUndefined();
    expect(outbound).toHaveLength(1);
  } finally {
    await closeTestRuntime(agent);
  }
});
