import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { compileSafeRegex, evaluateAutomations, interpolateTemplate } from '../../src/crm/automation-engine';
import { exportContactsToCsv, parseContactsCsv } from '../../src/crm/csv';
import { runInboundAutomations } from '../../src/crm/inbound-automations';
import { checkWebhookUrl, signWebhookPayload } from '../../src/crm/webhook-dispatcher';
import { MemoryStore } from '../../src/domain/memory-store';
import { createWhatsAppMcpServer } from '../../src/mcp/server';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

function createTestStore(): MemoryStore {
  return new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
}

function createTestModerator(store: MemoryStore): ModeratorAgent {
  return new ModeratorAgent(
    llmProviderFromGeminiStub({
      generateContent: async () => {
        throw new Error('Unexpected Gemini call in CRM test');
      },
    }),
    store,
  );
}

function createTestApp(store: MemoryStore, dashboardToken?: string) {
  return createApiServer({
    memoryStore: store,
    moderatorAgent: createTestModerator(store),
    sse: new SSEBroadcaster(),
    dashboardToken,
  });
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

describe('CRM Engine & Routes (wacrm-inspired)', () => {
  test('Quick replies CRUD, template interpolation, and usage tracking', async () => {
    const store = createTestStore();
    store.saveDossier({
      chatId: '201001112233@s.whatsapp.net',
      name: 'Salma',
      phone: '+201001112233',
      stage: 'qualified',
      facts: [],
      commitments: [],
      updatedAt: Date.now(),
    });

    const app = createTestApp(store);

    const createRes = await app.request('/api/crm/quick-replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Pricing Intro',
        shortcut: '/price',
        contentText: 'Hi {{name}}, your stage is {{stage}} ({{phone}}).',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await readJsonObject(createRes);
    const qr = created.quickReply;
    if (typeof qr !== 'object' || qr === null || !('id' in qr) || typeof qr.id !== 'string') {
      throw new Error('Expected quickReply.id');
    }

    const renderRes = await app.request(`/api/crm/quick-replies/${qr.id}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: '201001112233@s.whatsapp.net' }),
    });
    expect(renderRes.status).toBe(200);
    const rendered = await readJsonObject(renderRes);
    expect(rendered.rendered).toBe('Hi Salma, your stage is qualified (+201001112233).');

    const listRes = await app.request('/api/crm/quick-replies');
    const listed = await readJsonObject(listRes);
    expect(Array.isArray(listed.quickReplies)).toBe(true);
    const first = Array.isArray(listed.quickReplies) ? listed.quickReplies[0] : undefined;
    expect(first).toMatchObject({ usageCount: 1 });
  });

  test('contact import rejects a body larger than its documented budget', async () => {
    const store = createTestStore();
    try {
      const response = await createTestApp(store).request('/api/crm/contacts/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csv: 'phone,name\n', padding: ' '.repeat(4 * 1024 * 1024) })
      });
      expect(response.status).toBe(413);
      expect(store.listDossiers()).toEqual([]);
    } finally { store.close(); }
  });

  test('Contact tagging, stage filtering, and formula-safe CSV import/export', async () => {
    const store = createTestStore();
    const app = createTestApp(store);

    const importRes = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csv: 'phone,name,stage,tags\n+201009998877,Nadia,negotiation,vip;cairo\n+201001112222,=HYPERLINK("http://bad"),lead,cold',
      }),
    });
    expect(importRes.status).toBe(200);
    const imported = await readJsonObject(importRes);
    expect(imported).toMatchObject({ imported: 2, skipped: 0 });

    const filteredRes = await app.request('/api/crm/contacts?tag=vip&stage=negotiation');
    const filtered = await readJsonObject(filteredRes);
    expect(Array.isArray(filtered.contacts)).toBe(true);
    const contacts = Array.isArray(filtered.contacts) ? filtered.contacts : [];
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ name: 'Nadia', tags: ['cairo', 'vip'] });

    const csvOut = exportContactsToCsv(store.listDossiers(), store.getCrmStore().listAllContactTagNames());
    expect(csvOut).toContain("'=HYPERLINK");
    const parsed = parseContactsCsv(csvOut);
    expect(parsed.rows).toHaveLength(2);
  });

  test('Deterministic automation engine rejects ReDoS and executes inbound actions', async () => {
    expect(compileSafeRegex('(a+)+')).toBeNull();
    expect(compileSafeRegex('price|cost', 'i')).not.toBeNull();

    const store = createTestStore();
    const crm = store.getCrmStore();
    const chatId = '201223334455@s.whatsapp.net';
    store.saveDossier({
      chatId,
      name: 'Omar',
      phone: '+201223334455',
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now(),
    });

    const rule = crm.createAutomation({
      name: 'Pricing Intent',
      trigger: { type: 'keyword_contains', keywords: ['price', 'سعر'] },
      actions: [
        { type: 'add_tag', tagName: 'pricing-inquiry' },
        { type: 'set_stage', stage: 'qualified' },
        { type: 'send_text', text: 'Hello {{name}}, here is our price list.' },
      ],
    });

    const sent: string[] = [];
    const exec = await runInboundAutomations({
      crmStore: crm,
      memoryStore: store,
      chatId,
      text: 'Can you share the price?',
      sendText: async (_cid, msg) => {
        sent.push(msg);
      },
    });

    expect(exec.matchedRuleIds).toEqual([rule.id]);
    expect(exec.appliedTags).toEqual(['pricing-inquiry']);
    expect(exec.updatedStage).toBe('qualified');
    expect(sent).toEqual(['Hello Omar, here is our price list.']);
    expect(store.getDossier(chatId)?.stage).toBe('qualified');
    expect(crm.getAutomation(rule.id)?.runCount).toBe(1);

    const noMatch = evaluateAutomations([rule], { event: 'inbound_message', text: 'good morning' });
    expect(noMatch).toHaveLength(0);
    expect(interpolateTemplate('Hi {{name}}', null)).toBe('Hi there');
  });

  test('CRM import skips a legacy alias and reports the actual dossier on each repeated row', async () => {
    const store = createTestStore();
    const legacy = '00201001234567@c.us';
    const canonical = '201001234567@s.whatsapp.net';
    try {
      store.saveDossier({ chatId: legacy, name: 'Existing', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
      const app = createTestApp(store);
      const response = await app.request('/api/crm/contacts/import', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csv: 'phone,name\n+201001234567,First\n٠٠٢٠١٠٠١٢٣٤٥٦٧,Second\n201001234567@lid,Separate' })
      });
      expect(response.status).toBe(200);
      const duplicate = { requestedChatId: canonical, existingChatIds: [legacy] };
      expect(await response.json()).toMatchObject({ imported: 1, skipped: 0, duplicates: [duplicate] });
      expect(store.getDossier(canonical)).toBeUndefined();
      expect(store.getDossier(legacy)?.name).toBe('Existing');
      expect(store.getDossier('201001234567@lid')?.phone).toBeUndefined();
    } finally { store.close(); }
  });

  test('an authorized CRM upsert reports canonical and legacy records without modifying either', async () => {
    const store = createTestStore();
    const legacy = '201001234567@c.us';
    const canonical = '201001234567@s.whatsapp.net';
    try {
      for (const chatId of [canonical, legacy]) {
        store.saveDossier({ chatId, name: chatId, stage: 'qualified', facts: [], commitments: [], updatedAt: Date.now() });
      }
      const app = createTestApp(store, 'owner-secret-token');
      const minted = await app.request('/api/crm/api-keys', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer owner-secret-token' },
        body: JSON.stringify({ name: 'Fixture contacts', scopes: ['contacts:write'] })
      });
      expect(minted.status).toBe(201);
      const key = (await readJsonObject(minted)).plaintextKey;
      if (typeof key !== 'string') throw new Error('expected a fixture key');
      const response = await app.request('/api/v1/contacts', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ phone: '+201001234567', name: 'Update' })
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'contact_identity_conflict', existingChatIds: [canonical, legacy] } });
      expect(store.getDossier(canonical)?.name).toBe(canonical);
      expect(store.getDossier(legacy)?.name).toBe(legacy);
    } finally { store.close(); }
  });

  test('Scoped /api/v1 API keys enforce scopes and revocation', async () => {
    const store = createTestStore();
    const app = createTestApp(store, 'owner-secret-token');

    const mintRes = await app.request('/api/crm/api-keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-secret-token',
      },
      body: JSON.stringify({ name: 'ReadOnlySync', scopes: ['contacts:read'] }),
    });
    expect(mintRes.status).toBe(201);
    const minted = await readJsonObject(mintRes);
    const plaintextKey = typeof minted.plaintextKey === 'string' ? minted.plaintextKey : '';
    const apiKey = minted.apiKey;
    const keyId = typeof apiKey === 'object' && apiKey !== null && 'id' in apiKey && typeof apiKey.id === 'string'
      ? apiKey.id
      : '';
    expect(plaintextKey.startsWith('wa_live_')).toBe(true);

    const readRes = await app.request('/api/v1/contacts', {
      headers: { Authorization: `Bearer ${plaintextKey}` },
    });
    expect(readRes.status).toBe(200);

    const writeRes = await app.request('/api/v1/contacts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({ phone: '+201001234567', name: 'Test' }),
    });
    expect(writeRes.status).toBe(403);

    const revokeRes = await app.request(`/api/crm/api-keys/${keyId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer owner-secret-token' },
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await app.request('/api/v1/contacts', {
      headers: { Authorization: `Bearer ${plaintextKey}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  test('Webhook SSRF protection and HMAC-SHA256 signature verification', async () => {
    expect(checkWebhookUrl('http://127.0.0.1:8080/hook', { allowPrivate: false }).ok).toBe(false);
    expect(checkWebhookUrl('https://10.0.0.1/hook', { allowPrivate: false }).ok).toBe(false);
    expect(checkWebhookUrl('https://hooks.example.com/wa', { allowPrivate: false }).ok).toBe(true);

    const store = createTestStore();
    const crm = store.getCrmStore();
    const { endpoint, secret } = crm.createWebhook('https://hooks.example.com/wa', ['contact.stage_changed']);

    let capturedSig = '';
    let capturedTs = '';
    let capturedBody = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      capturedSig = headers.get('X-WA-Signature-256') ?? '';
      capturedTs = headers.get('X-WA-Timestamp') ?? '';
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      return new Response('ok', { status: 200 });
    };

    const logs = await crm.dispatchWebhookEvent(
      'contact.stage_changed',
      { chatId: '123@s.whatsapp.net', stage: 'vip' },
      {
        endpointId: endpoint.id,
        fetchImpl: mockFetch,
      },
    );

    expect(logs).toHaveLength(1);
    expect(logs[0]?.ok).toBe(true);
    const expectedSig = signWebhookPayload(secret, Number(capturedTs), capturedBody);
    const manualHmac = `sha256=${createHmac('sha256', secret).update(`${capturedTs}.${capturedBody}`).digest('hex')}`;
    expect(capturedSig).toBe(expectedSig);
    expect(capturedSig).toBe(manualHmac);
  });

  test('CRM MCP tools respect readOnly mode and execute cleanly', async () => {
    const store = createTestStore();
    const whatsappClient = new WhatsAppSocketClient();
    const moderatorAgent = createTestModerator(store);

    const roServer = createWhatsAppMcpServer({
      memoryStore: store,
      whatsappClient,
      moderatorAgent,
      readOnly: true,
    });
    const [roClientTransport, roServerTransport] = InMemoryTransport.createLinkedPair();
    const roClient = new Client({ name: 'crm-ro-test', version: '1.0.0' });
    try {
      await roServer.connect(roServerTransport);
      await roClient.connect(roClientTransport);
      const listed = await roClient.listTools();
      const roNames = listed.tools.map((t) => t.name);
      expect(roNames).toContain('whatsapp_get_crm_overview');
      expect(roNames).toContain('whatsapp_list_quick_replies');
      expect(roNames).not.toContain('whatsapp_create_quick_reply');
    } finally {
      await roClient.close();
      await roServer.close();
    }

    const rwServer = createWhatsAppMcpServer({
      memoryStore: store,
      whatsappClient,
      moderatorAgent,
      readOnly: false,
    });
    const [rwClientTransport, rwServerTransport] = InMemoryTransport.createLinkedPair();
    const rwClient = new Client({ name: 'crm-rw-test', version: '1.0.0' });
    try {
      await rwServer.connect(rwServerTransport);
      await rwClient.connect(rwClientTransport);
      const created = await rwClient.callTool({
        name: 'whatsapp_create_quick_reply',
        arguments: { title: 'Greeting', contentText: 'Hello {{name}}!' },
      });
      const firstContent = Array.isArray(created.content) ? created.content[0] : undefined;
      const text = typeof firstContent === 'object' && firstContent !== null && 'text' in firstContent && typeof firstContent.text === 'string'
        ? firstContent.text
        : '';
      expect(text).toContain('Greeting');
    } finally {
      await rwClient.close();
      await rwServer.close();
    }
  });
});
