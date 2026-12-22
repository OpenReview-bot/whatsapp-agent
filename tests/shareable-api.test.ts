import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #622: the shareable-source API reads settings, materializes cards from CRM
// contacts with field selection, sends by id only, and audits every send.
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const auth = { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token' };

function setupApi() {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory, {
    persona: {
      businessLocations: [{
        id: 'cairo-main', label: 'Cairo branch', enabled: true,
        location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
      }],
      shareableContactCards: [{
        id: 'support-card', label: 'Support', enabled: true,
        card: { displayName: 'Shop Support', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
      }],
    },
  });
  const sentLocations: unknown[] = [];
  const sendIntents = new SendIntentService({
    memoryStore: memory,
    sendText: async () => ({ messageId: 'unused' }),
    sendLocation: async (_chatId, payload) => { sentLocations.push(payload); return { messageId: 'loc-api-1' }; },
    sendContact: async () => ({ messageId: 'card-api-1' }),
  });
  const app = createApiServer({
    memoryStore: memory,
    dashboardToken: 'test-owner-token',
    transportMode: 'baileys',
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent,
    sse: new SSEBroadcaster(),
    sendIntents,
  });
  memory.addMessage({
    id: 'seed-1', chatId, sender: chatId, senderName: 'Ahmed Samy', text: 'hi',
    timestamp: Date.now(), isFromMe: false, type: 'text',
  });
  return { app, memory, moderatorAgent, sentLocations };
}

async function jsonRecord(res: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await res.json();
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object body');
  }
  return Object.fromEntries(Object.entries(parsed));
}

function arrayField(body: Record<string, unknown>, field: string): unknown[] {
  const value = body[field];
  if (!Array.isArray(value)) throw new Error(`Expected ${field} to be an array`);
  return value;
}

describe('#622 shareable-source API', () => {
  it('lists configured sources with metadata only', async () => {
    const { app } = setupApi();
    const res = await app.request('/api/shareable-sources', { headers: auth });
    expect(res.status).toBe(200);
    const body = await jsonRecord(res);
    expect(arrayField(body, 'sources')).toHaveLength(2);
    expect(JSON.stringify(body.sources)).not.toContain('30.0444');
    expect(JSON.stringify(body.sources)).not.toContain('201001234567');
    const unauthenticated = await app.request('/api/shareable-sources');
    expect(unauthenticated.status).toBe(401);
  });

  it('sends a configured location by id and records the audit row', async () => {
    const { app, sentLocations } = setupApi();
    const res = await app.request('/api/shareable-sources/send', {
      method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'share-1' },
      body: JSON.stringify({ chatId, kind: 'location', sourceId: 'cairo-main' }),
    });
    expect(res.status).toBe(200);
    expect(sentLocations).toEqual([{ latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' }]);
    const audit = await app.request('/api/shareable-sources/audit', { headers: auth });
    const body = await jsonRecord(audit);
    expect(arrayField(body, 'sends')).toHaveLength(1);
    expect(arrayField(body, 'sends')[0]).toMatchObject({ kind: 'location', sourceId: 'cairo-main', state: 'accepted' });
  });

  it('refuses payload smuggling and unconfigured ids', async () => {
    const { app } = setupApi();
    const smuggled = await app.request('/api/shareable-sources/send', {
      method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'share-2' },
      body: JSON.stringify({ chatId, kind: 'location', sourceId: 'cairo-main', latitude: 1, longitude: 2 }),
    });
    expect(smuggled.status).toBe(400);
    const unknown = await app.request('/api/shareable-sources/send', {
      method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'share-3' },
      body: JSON.stringify({ chatId, kind: 'location', sourceId: 'invented' }),
    });
    expect(unknown.status).toBe(404);
  });

  it('materializes a card from a CRM contact with only the selected fields', async () => {
    const { app } = setupApi();
    const res = await app.request('/api/shareable-sources/cards/from-contact', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ contactId: chatId, fields: ['name', 'phone'], extras: { organization: 'ACME' } }),
    });
    expect(res.status).toBe(200);
    const body = await jsonRecord(res);
    const card = body.card;
    if (typeof card !== 'object' || card === null || Array.isArray(card)) throw new Error('Expected a card object');
    const cardFields = Object.fromEntries(Object.entries(card));
    expect(cardFields.displayName).toBe('Ahmed Samy');
    expect(cardFields.organization).toBeUndefined();
    expect(body.sharedFields).toEqual(['name', 'phone']);
    const missing = await app.request('/api/shareable-sources/cards/from-contact', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ contactId: '201999999999@s.whatsapp.net', fields: ['name', 'phone'] }),
    });
    expect(missing.status).toBe(404);
  });

  it('validates shareable sources at settings save', async () => {
    const { app, moderatorAgent } = setupApi();
    const bad = await app.request('/api/persona', {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({
        persona: {
          businessLocations: [{ id: 'bad', label: 'Bad', enabled: true, location: { latitude: 200, longitude: 0 } }],
        },
      }),
    });
    expect(bad.status).toBe(400);
    const ok = await app.request('/api/persona', {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({
        persona: {
          businessLocations: [{ id: 'giza', label: 'Giza', enabled: false, location: { latitude: 30.0131, longitude: 31.2089 } }],
        },
      }),
    });
    expect(ok.status).toBe(200);
    expect(moderatorAgent.getPersona().businessLocations?.[0]?.id).toBe('giza');
  });
});
