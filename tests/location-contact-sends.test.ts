import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { runInboundAutomations } from '../src/crm/inbound-automations';
import { Database } from 'bun:sqlite';
import { resolveRetentionPolicy } from '../src/persistence/retention-policy';
import { runRetentionSweep } from '../src/persistence/retention-sweep';
import {
  renderContactSummary,
  renderLocationSummary,
  validateContactCardPayload,
  validateLocationPayload,
  type ContactCardPayload,
  type LocationPayload,
} from '../src/domain/location-contact-message';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { SendLedger, type SendIntentInput } from '../src/domain/send-ledger';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { MetaCloudApi, MetaCloudNotSentError, type MetaCloudApiConfig } from '../src/transport/meta-cloud-api';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const location: LocationPayload = { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' };
const contact: ContactCardPayload = {
  displayName: 'Shop Support',
  phones: [{ phone: '+201001234567', waId: '201001234567' }],
};

const locationInput = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui', sourceId: 'loc-1', sourceRevision: 1, actionKind: 'location',
  chatId, text: renderLocationSummary(location), location, policyRevision: 1, ...overrides,
});
const contactInput = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui', sourceId: 'card-1', sourceRevision: 1, actionKind: 'contact',
  chatId, text: renderContactSummary(contact), contact, policyRevision: 1, ...overrides,
});

describe('#498 send ledger lifecycle', () => {
  it('dispatches a location through the ledger and records a typed message', async () => {
    const memory = makeStore();
    const sent: LocationPayload[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendLocation: async (_chatId, payload) => { sent.push(payload); return { messageId: 'loc-native-1' }; },
    });
    const result = await service.sendLocation(locationInput());
    expect(result.intent.state).toBe('accepted');
    expect(sent).toEqual([location]);
    expect(result.message?.type).toBe('location');
    expect(result.message?.location).toEqual(location);
    expect(memory.getSendLedger().getEvents(result.intent.id).map((e) => e.toState)).toEqual(['queued', 'attempting', 'accepted']);
  });

  it('dispatches a contact card and suppresses an immediate duplicate', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendContact: async () => ({ messageId: `card-native-${++calls}` }),
    });
    const first = await service.sendContact(contactInput());
    expect(first.intent.state).toBe('accepted');
    expect(first.message?.type).toBe('contact');
    const duplicate = await service.sendContact(contactInput({ sourceId: 'card-2' }));
    expect(duplicate.intent.state).toBe('failed');
    expect(calls).toBe(1);
  });

  it('rejects invalid payloads, team sources, and missing adapters before any send', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendLocation: async () => { calls++; return { messageId: 'x' }; },
    });
    expect(service.sendLocation(locationInput({
      location: { latitude: 91, longitude: 0 }, text: 'bad',
    }))).rejects.toThrow();
    expect(service.sendLocation(locationInput({ sourceKind: 'team', sourceId: 'team-1' }))).rejects.toThrow();
    expect(service.sendContact(contactInput())).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('keeps an ambiguous transport failure uncertain and retries it with the payload intact', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendLocation: async () => {
        calls++;
        if (calls === 1) throw new Error('socket dropped mid-send');
        return { messageId: 'loc-native-2' };
      },
    });
    const first = await service.sendLocation(locationInput());
    expect(first.intent.state).toBe('uncertain');
    const retried = await service.retryUncertain(first.intent.id, 'retry-1');
    expect(retried.intent.state).toBe('accepted');
    expect(retried.intent.location).toEqual(location);
  });

  it('retention empties location/contact payloads and the ledger reads them back redacted', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const now = 1_800_000_000_000;
      const locationIntent = ledger.createIntent(locationInput(), now - 100 * 86_400_000);
      const contactIntent = ledger.createIntent(contactInput(), now - 100 * 86_400_000);
      for (const intent of [locationIntent, contactIntent]) {
        db.prepare('UPDATE send_intents SET state = ?, updated_at = ? WHERE id = ?')
          .run('delivered', now - 100 * 86_400_000, intent.id);
      }
      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now });
      expect(report.ok).toBe(true);
      const redactedLocation = ledger.getIntent(locationIntent.id);
      const redactedContact = ledger.getIntent(contactIntent.id);
      expect(redactedLocation?.payloadRedactedAt).toBeGreaterThan(0);
      expect(redactedLocation?.location).toBeUndefined();
      expect(redactedContact?.payloadRedactedAt).toBeGreaterThan(0);
      expect(redactedContact?.contact).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('emits metadata-only catalog events on acceptance', async () => {
    const memory = makeStore();
    const crm = memory.getCrmStore();
    crm.createWebhook('https://example.com/hook', ['location.sent', 'contact.sent']);
    const seen: Array<{ event: string; data: Record<string, unknown> }> = [];
    crm.onCatalogEvent = (envelope) => seen.push({ event: envelope.event, data: envelope.data });
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendLocation: async () => ({ messageId: 'loc-native-4' }),
      sendContact: async () => ({ messageId: 'card-native-4' }),
    });
    await service.sendLocation(locationInput());
    await service.sendContact(contactInput());
    // onCatalogEvent is deferred to a microtask; let it flush.
    await Promise.resolve();
    const locationEvent = seen.find((e) => e.event === 'location.sent');
    const contactEvent = seen.find((e) => e.event === 'contact.sent');
    expect(locationEvent).toBeDefined();
    expect(contactEvent).toBeDefined();
    expect(JSON.stringify(locationEvent?.data)).not.toContain('30.0444');
    expect(JSON.stringify(contactEvent?.data)).not.toContain('201001234567');
    expect(locationEvent?.data.hasName).toBe(true);
    expect(contactEvent?.data.phoneCount).toBe(1);
  });
});

describe('#498 Meta Cloud transport', () => {
  const config: MetaCloudApiConfig = {
    graphVersion: 'v24.0', phoneNumberId: '12345098765', businessAccountId: 'waba-123',
    accessToken: ['test', 'cloud', 'access'].join('-'),
    appSecret: ['test', 'webhook', 'secret'].join('-'),
    webhookVerifyToken: ['test', 'verify', 'code'].join('-'),
  };
  const fixedNow = 1_785_000_000_000;

  function fakeApi() {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calls.push({ url: url instanceof Request ? url.url : url instanceof URL ? url.href : url, init: init ?? {} });
      return Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.LOC1' }] }, { status: 200 });
    };
    const api = new MetaCloudApi({
      config,
      fetch: Object.assign(fetcher, { preconnect: () => { throw new Error('no'); } }),
      now: () => fixedNow,
    });
    return { api, calls };
  }

  it('sends location and contacts inside the service window', async () => {
    const { api, calls } = fakeApi();
    const sentLocation = await api.sendLocation({ to: '201111111111', payload: location, lastInboundAtMs: fixedNow - 1000 });
    expect(sentLocation.messageId).toBe('wamid.LOC1');
    const locationBody = bodyOf(calls[0]);
    expect(locationBody.type).toBe('location');
    expect(locationBody.location).toEqual({ latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' });

    await api.sendContacts({ to: '201111111111', payload: contact, lastInboundAtMs: fixedNow - 1000, replyToMessageId: 'wamid.PREV1' });
    const contactBody = bodyOf(calls[1]);
    expect(contactBody.type).toBe('contacts');
    expect(contactBody.context).toEqual({ message_id: 'wamid.PREV1' });
  });

  it('fails pre-send outside the window and on invalid payloads', () => {
    const { api, calls } = fakeApi();
    expect(api.sendLocation({ to: '201111111111', payload: location, lastInboundAtMs: fixedNow - 25 * 3600_000 }))
      .rejects.toBeInstanceOf(MetaCloudNotSentError);
    expect(api.sendContacts({
      to: '201111111111',
      payload: { displayName: 'X', phones: [{ phone: 'bad', waId: 'bad' }] },
      lastInboundAtMs: fixedNow - 1000,
    })).rejects.toBeInstanceOf(MetaCloudNotSentError);
    expect(calls).toHaveLength(0);
  });
});

describe('#498 Baileys transport', () => {
  it('sends location and contacts content with quote support', async () => {
    const client = new WhatsAppSocketClient();
    const sentContents: unknown[] = [];
    Reflect.set(client, 'sock', {
      sendMessage: async (_jid: string, content: unknown) => {
        sentContents.push(content);
        return { key: { id: `baileys-${sentContents.length}` }, message: {} };
      },
      sendPresenceUpdate: async () => undefined,
    });
    Reflect.set(client, 'socketGeneration', 1);
    const locationResult = await client.sendLocation(chatId, location);
    expect(locationResult.messageId).toBe('baileys-1');
    expect(sentContents[0]).toEqual({ location: { degreesLatitude: 30.0444, degreesLongitude: 31.2357, name: 'Shop', address: 'Cairo' } });
    const contactResult = await client.sendContact(chatId, contact);
    expect(contactResult.messageId).toBe('baileys-2');
    expect(sentContents[1]).toMatchObject({ contacts: { displayName: 'Shop Support' } });
    expect(JSON.stringify(sentContents[1])).toContain('waid=201001234567');
  });
});

describe('#498 automation actions', () => {
  it('sends location/contact actions with interpolation and skips invalid renders', async () => {
    const memory = makeStore();
    memory.saveDossier({ chatId, name: 'Sara', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
    const crm = memory.getCrmStore();
    crm.createAutomation({
      name: 'Where are you', enabled: true, priority: 1,
      trigger: { type: 'keyword_contains', keywords: ['location'] },
      actions: [{ type: 'send_location', location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop {{name}}' } }],
    });
    crm.createAutomation({
      name: 'Card', enabled: true, priority: 2,
      trigger: { type: 'keyword_contains', keywords: ['card'] },
      actions: [{ type: 'send_contact', contact: { displayName: 'Support {{name}}', phones: [{ phone: '+201001234567', waId: '201001234567' }] } }],
    });
    const sentLocations: LocationPayload[] = [];
    const sentContacts: ContactCardPayload[] = [];
    const result = await runInboundAutomations({
      crmStore: crm, memoryStore: memory, chatId, text: 'send location and card please',
      sendLocation: async (_chatId, payload) => { sentLocations.push(payload); },
      sendContact: async (_chatId, payload) => { sentContacts.push(payload); },
    });
    expect(result.matchedRuleIds).toHaveLength(2);
    expect(sentLocations[0]?.name).toBe('Shop Sara');
    expect(sentContacts[0]?.displayName).toBe('Support Sara');
    expect(sentContacts[0]?.phones[0]?.waId).toBe('201001234567');
    expect(result.sentLocationSummaries).toHaveLength(1);
    expect(result.sentContactSummaries).toHaveLength(1);
  });
});

function bodyOf(call: { init: RequestInit } | undefined): Record<string, unknown> {
  const body = call?.init.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON request body');
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Expected a JSON object body');
  return Object.fromEntries(Object.entries(parsed));
}

function setupApi() {
  const memory = makeStore();
  const sendIntents = new SendIntentService({
    memoryStore: memory,
    sendText: async () => ({ messageId: 'unused' }),
    sendLocation: async () => ({ messageId: 'loc-api-1' }),
    sendContact: async () => ({ messageId: 'card-api-1' }),
  });
  const app = createApiServer({
    memoryStore: memory,
    dashboardToken: 'test-owner-token',
    transportMode: 'baileys',
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
    sse: new SSEBroadcaster(),
    sendIntents,
  });
  return { app, memory };
}

describe('#498 owner API routes', () => {

  it('sends a location and rejects invalid coordinates with field errors', async () => {
    const { app } = setupApi();
    const ok = await app.request(`/api/chats/${encodeURIComponent(chatId)}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token', 'Idempotency-Key': 'api-loc-1' },
      body: JSON.stringify({ location }),
    });
    expect(ok.status).toBe(200);
    const bad = await app.request(`/api/chats/${encodeURIComponent(chatId)}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token', 'Idempotency-Key': 'api-loc-2' },
      body: JSON.stringify({ location: { latitude: 200, longitude: 0 } }),
    });
    expect(bad.status).toBe(400);
    const body: unknown = await bad.json();
    if (typeof body !== 'object' || body === null || !('fields' in body) || !Array.isArray(body.fields)) {
      throw new Error('Expected field errors in the response');
    }
    const fields = body.fields.filter((f): f is { field: string } =>
      typeof f === 'object' && f !== null && 'field' in f && typeof f.field === 'string');
    expect(fields.map((f) => f.field).join(' ')).toContain('latitude');
  });

  it('sends a contact card through the owner route and replays one mutation to one send', async () => {
    const { app, memory } = setupApi();
    const request = () => app.request(`/api/chats/${encodeURIComponent(chatId)}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token', 'Idempotency-Key': 'api-card-1' },
      body: JSON.stringify({ contact: { displayName: 'Shop', phones: [{ phone: '0100 123 4567' }] } }),
    });
    const res = await request();
    expect(res.status).toBe(200);
    await request();
    const messages = memory.getMessages(chatId, 10).filter((message) => message.type === 'contact');
    expect(messages).toHaveLength(1);
  });
});

async function connectMcp() {
  const memory = makeStore();
  const mockClient = new WhatsAppSocketClient();
  mockClient.sendMessage = async () => ({ messageId: 'baileys-text' });
  mockClient.sendLocation = async () => ({ messageId: 'baileys-location' });
  mockClient.sendContact = async () => ({ messageId: 'baileys-contact' });
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    whatsappClient: mockClient,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
  });
  const client = new Client({ name: 'mcp-test-498', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, memory };
}

describe('#498 MCP tools', () => {

  it('lists and executes whatsapp_send_location and whatsapp_send_contact', async () => {
    const { client } = await connectMcp();
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).toContain('whatsapp_send_location');
    expect(names).toContain('whatsapp_send_contact');

    const locationResponse = CallToolResultSchema.parse(await client.callTool({
      name: 'whatsapp_send_location',
      arguments: { chatId, latitude: 30.0444, longitude: 31.2357, name: 'Shop', mutationId: 'mcp-loc-1' },
    }));
    const locationItem = locationResponse.content[0];
    expect(locationItem?.type).toBe('text');
    if (locationItem?.type === 'text') expect(JSON.parse(locationItem.text).state).toBe('accepted');

    const failure: unknown = await client.callTool({
      name: 'whatsapp_send_contact',
      arguments: { chatId, displayName: 'Shop', phones: [{ phone: 'nope' }], mutationId: 'mcp-card-1' },
    }).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining('phones[0].phone') });

    const goodCard = CallToolResultSchema.parse(await client.callTool({
      name: 'whatsapp_send_contact',
      arguments: { chatId, displayName: 'Shop', phones: [{ phone: '0100 123 4567' }], mutationId: 'mcp-card-2' },
    }));
    const cardItem = goodCard.content[0];
    expect(cardItem?.type).toBe('text');
    if (cardItem?.type === 'text') expect(JSON.parse(cardItem.text).state).toBe('accepted');
  });

  it('is unavailable in read-only MCP mode', async () => {
    const memory = makeStore();
    const mockClient = new WhatsAppSocketClient();
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      whatsappClient: mockClient,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
      readOnly: true,
    });
    const client = new Client({ name: 'mcp-test-498-ro', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).not.toContain('whatsapp_send_location');
    expect(names).not.toContain('whatsapp_send_contact');
  });
});

describe('#498 validators feed every surface', () => {
  it('normalizes the same payload the ledger persists', () => {
    const validatedLocation = validateLocationPayload({ latitude: 30.0444, longitude: 31.2357, name: ' Shop ' });
    expect(validatedLocation.ok && validatedLocation.value.name).toBe('Shop');
    const validatedContact = validateContactCardPayload({ displayName: 'Shop', phones: [{ phone: '00201001234567' }] });
    expect(validatedContact.ok && validatedContact.value.phones[0]?.waId).toBe('201001234567');
  });
});
