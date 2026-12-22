import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFableWhatsAppAgent } from '../../src/index';
import { isRecord } from '../../src/domain/sqlite-values';

/** #260 slice 3: team enrollment and consent on a Meta Cloud host, from signed webhook messages. */
const CONFIG = {
  graphVersion: 'v23.0', phoneNumberId: '12345678901', businessAccountId: '98765432101',
  accessToken: 'integration-test-only-token', appSecret: 'integration-test-only-secret',
  webhookVerifyToken: 'integration-test-verify-token',
};

function signed(messageId: string, from: string, text: string) {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: CONFIG.businessAccountId, changes: [{
    field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: CONFIG.phoneNumberId },
      messages: [{ id: messageId, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] },
  }] }] });
  return { body, signature: 'sha256=' + createHmac('sha256', CONFIG.appSecret).update(body).digest('hex') };
}

async function field(response: Response, key: string): Promise<string> {
  const value: unknown = await response.json();
  if (!isRecord(value) || typeof value[key] !== 'string') throw new Error('Expected string field ' + key);
  return value[key];
}

test('a Meta Cloud host binds its number and records participant identity and consent from signed messages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-meta-auth-')), token = crypto.randomUUID();
  const participant = '12025550123';
  let sends = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if ((init?.method ?? 'GET') === 'GET' && url.includes('fields=quality_rating')) {
      return Response.json({ quality_rating: 'GREEN', display_phone_number: '+1 202-555-0100' });
    }
    if ((init?.method ?? 'GET') === 'GET') return Response.json({});
    sends++;
    return Response.json({ messages: [{ id: 'wamid.unexpected' }] });
  };
  const options = { dataDir: dir, autoConnect: false, runtimeProfile: 'CORE_MINIMAL' as const, dashboardToken: token,
    capabilityAutopilotBrandId: 'store', transport: 'meta-cloud' as const, metaCloud: { config: CONFIG, fetch } };
  let agent = await createFableWhatsAppAgent(options);
  const stop = async () => { agent.burstAccumulator.destroy(); try { await agent.shutdown(); } finally { agent.unregisterLifecycle(); } };
  const login = async () => {
    const res = await agent.app.request('/api/auth/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    const cookie = res.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Expected owner cookie');
    return { cookie };
  };
  const base = '/api/team-coordinator/v1';
  let headers = await login();
  const post = (path: string, body: unknown) => agent.app.request(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const get = (path: string) => agent.app.request(base + path, { headers });
  const inbound = async (id: string, from: string, text: string) => {
    const message = signed(id, from, text);
    const res = await agent.app.request('/webhooks/meta', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': message.signature }, body: message.body });
    expect(res.status).toBe(200);
  };
  try {
    expect((await post('/host/setup', { confirm: true })).status).toBe(201);
    await stop();
    agent = await createFableWhatsAppAgent(options);
    headers = await login();
    // The receiving number comes from the phone health lookup at start.
    for (let i = 0; i < 50 && (await post('/host/transport/bind', { confirm: true })).status !== 200; i++) await Bun.sleep(10);
    const project = { id: await field(await post('/host/projects', { name: 'Meta QA', requestId: crypto.randomUUID() }), 'id') };
    const pending = { enrollmentId: await field(await post('/enrollment-requests',
      { projectId: project.id, displayName: 'QA participant', phone: '+' + participant, role: 'QA', zone: 'UTC' }), 'enrollmentId') };
    const challengeInput = { projectId: project.id, enrollmentId: pending.enrollmentId };
    expect((await post('/host/consent/challenge', challengeInput)).status).toBe(409);

    await inbound('wamid.tc-id', participant, 'TC-ID');
    const issued = await post('/host/consent/challenge', challengeInput);
    expect(issued.status).toBe(201);
    const challenge = await field(issued, 'token');
    await inbound('wamid.wrong', '12025550124', `TC-CONSENT ${challenge} GRANT`);
    expect(await (await get('/enrollment-requests?projectId=' + project.id)).json()).toMatchObject({ items: [{ status: 'pending_consent' }] });
    await inbound('wamid.consent', participant, `TC-CONSENT ${challenge} GRANT`);
    expect(await (await get('/enrollment-requests?projectId=' + project.id)).json()).toMatchObject({ items: [{ status: 'enrolled' }] });

    // Reserved commands never enter the reply path or the chat history.
    expect(agent.memoryStore.getMessage(`${participant}@s.whatsapp.net`, 'wamid.consent')).toBeUndefined();
    expect(agent.burstAccumulator.hasPending(`${participant}@s.whatsapp.net`)).toBe(false);
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    try {
      const row = db.query<{ record_json: string }, []>('SELECT record_json FROM tc_enrollments').get();
      const record: unknown = row ? JSON.parse(row.record_json) : undefined;
      // Bindings use the send service's brand, so they revalidate at the send fence.
      expect(isRecord(record) && isRecord(record.binding) ? record.binding.brandId : undefined).toBe('store');
    } finally { db.close(); }
    expect(sends).toBe(0);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
