import { describe, expect, it } from 'bun:test';
import { normalizePhoneToChatId, parseContactsCsv } from '../../src/crm/csv';
import { configuredCallingCode, findDuplicateContact, normalizePhone, phoneVariants } from '../../src/crm/phone-normalization';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { ModeratorAgent } from '../../src/ai/moderator-agent';

function createTestStore(): MemoryStore {
  return new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
}

function createTestApp(store: MemoryStore, dashboardToken?: string) {
  return createApiServer({
    memoryStore: store,
    moderatorAgent: new ModeratorAgent({ generateContent: async () => { throw new Error('Unexpected Gemini call'); } }, store),
    sse: new SSEBroadcaster(),
    dashboardToken
  });
}

async function mintWriteKey(app: ReturnType<typeof createTestApp>): Promise<string> {
  const mintRes = await app.request('/api/crm/api-keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret-token' },
    body: JSON.stringify({ name: 'CrmSync', scopes: ['contacts:read', 'contacts:write'] })
  });
  const minted = await readJsonObject(mintRes);
  return typeof minted.plaintextKey === 'string' ? minted.plaintextKey : '';
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

// #414: one number, one contact. The same person written as 010…, +2010…, 002010… and 2010… must
// land on the same reachable JID, and a JID the transport already addressed must not be rewritten.

describe('one number, one JID (#414)', () => {
  it('gives an Egyptian local number its country code instead of messaging 010…', () => {
    const normalized = normalizePhone('01012345678');
    expect(normalized?.digits).toBe('201012345678');
    expect(normalized?.chatId).toBe('201012345678@s.whatsapp.net');
    expect(normalized?.phone).toBe('+201012345678');
  });

  it('treats the international and 00 forms as the same number', () => {
    const forms = ['+201012345678', '00201012345678', '201012345678', '01012345678', '+20 101 234 5678'];
    const chatIds = forms.map((form) => normalizePhone(form)?.chatId);
    expect(new Set(chatIds).size).toBe(1);
    expect(chatIds[0]).toBe('201012345678@s.whatsapp.net');
  });

  it('leaves a Gulf number with its own country code alone', () => {
    expect(normalizePhone('+966501234567')?.chatId).toBe('966501234567@s.whatsapp.net');
    expect(normalizePhone('00966501234567')?.chatId).toBe('966501234567@s.whatsapp.net');
  });

  it('uses the deployment calling code for a trunk number elsewhere', () => {
    expect(normalizePhone('0501234567', { defaultCallingCode: '966' })?.chatId).toBe('966501234567@s.whatsapp.net');
  });

  it('passes a JID through untouched, including a lid', () => {
    expect(normalizePhone('201012345678@s.whatsapp.net')).toMatchObject({
      chatId: '201012345678@s.whatsapp.net',
      phone: '+201012345678'
    });
    expect(normalizePhone('88481234567890@lid')?.chatId).toBe('88481234567890@lid');
  });

  it('rejects numbers outside the E.164 range and empty input', () => {
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('1234567890123456')).toBeNull();
    expect(normalizePhone('   ')).toBeNull();
    expect(normalizePhone(null)).toBeNull();
  });

  it('lists the other spellings of one number, without repeating it', () => {
    expect(phoneVariants('201012345678')).toEqual(['201012345678', '00201012345678', '01012345678']);
    expect(phoneVariants('966501234567', '966')).toEqual(['966501234567', '00966501234567', '0501234567']);
  });

  it('reads the calling code from the environment, defaulting to Egypt', () => {
    expect(configuredCallingCode({})).toBe('20');
    expect(configuredCallingCode({ WHATSAPP_DEFAULT_CALLING_CODE: '+966' })).toBe('966');
  });
});

describe('CSV import files both spellings under one contact (#414)', () => {
  it('maps a trunk-0 import row to the same JID as the international form', () => {
    const csv = 'phone,name\n01012345678,Sara\n+201012345678,Sara again\n00201012345678,Sara third\n';
    const { rows, skipped } = parseContactsCsv(csv);
    expect(skipped).toBe(0);
    expect(rows.map((row) => row.chatId)).toEqual([
      '201012345678@s.whatsapp.net',
      '201012345678@s.whatsapp.net',
      '201012345678@s.whatsapp.net'
    ]);
    expect(rows.map((row) => row.phone)).toEqual(['+201012345678', '+201012345678', '+201012345678']);
  });

  it('still skips a row that is not a number', () => {
    expect(normalizePhoneToChatId('not a number')).toBeNull();
  });
});

describe('a second spelling of a known contact is reported, not filed again (#414)', () => {
  const existing = [
    { chatId: '201012345678@s.whatsapp.net', name: 'Sara' },
    { chatId: '201099998877@s.whatsapp.net', name: 'Omar' }
  ];

  it('matches the international form against the stored JID', () => {
    expect(findDuplicateContact('+201012345678', existing)?.name).toBe('Sara');
  });

  it('matches a legacy dossier filed under an unreachable local id', () => {
    expect(findDuplicateContact('01012345678', [{ chatId: '01012345678@s.whatsapp.net', name: 'Sara legacy' }])?.name).toBe('Sara legacy');
  });

  it('does not call a different number a duplicate', () => {
    expect(findDuplicateContact('010123456789', existing)).toBeNull();
    expect(findDuplicateContact('not a number', existing)).toBeNull();
  });

  it('reports the duplicate from the import route instead of creating a second contact', async () => {
    const store = createTestStore();
    // Filed before #414, under the unreachable local id the old importer produced.
    store.saveDossier({
      chatId: '01012345678@s.whatsapp.net',
      name: 'Sara',
      phone: '+01012345678',
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    });
    const app = createTestApp(store);
    const res = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csv: 'phone,name\n01012345678,Sara local\n+201099998877,Omar\n' })
    });
    expect(res.status).toBe(200);
    const body = await readJsonObject(res);
    expect(body.imported).toBe(1);
    expect(body.duplicates).toEqual([
      { chatId: '201012345678@s.whatsapp.net', existingChatId: '01012345678@s.whatsapp.net', existingName: 'Sara' }
    ]);
    expect(store.listDossiers()).toHaveLength(2);
  });
});

describe('the v1 contact upsert reuses the contact already on file (#414)', () => {
  it('updates the dossier filed under a legacy id instead of adding a second one', async () => {
    const store = createTestStore();
    store.saveDossier({
      chatId: '01012345678@s.whatsapp.net',
      name: 'Sara',
      phone: '+01012345678',
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    });
    const app = createTestApp(store, 'owner-secret-token');
    const key = await mintWriteKey(app);
    const res = await app.request('/api/v1/contacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ phone: '+201012345678', name: 'Sara Hassan', stage: 'customer' })
    });
    expect(res.status).toBe(201);
    const body = await readJsonObject(res);
    const data = body.data;
    if (typeof data !== 'object' || data === null) throw new Error('Expected contact object');
    const contact = Object.fromEntries(Object.entries(data));
    expect(contact.chatId).toBe('01012345678@s.whatsapp.net');
    expect(contact.name).toBe('Sara Hassan');
    expect(contact.stage).toBe('customer');
    expect(store.listDossiers()).toHaveLength(1);
  });
});

describe('a JID has to look like one (#448 L3)', () => {
  it('accepts the shapes WhatsApp addresses', () => {
    expect(normalizePhone('201012345678@s.whatsapp.net')?.chatId).toBe('201012345678@s.whatsapp.net');
    expect(normalizePhone('120363041234567890@g.us')?.chatId).toBe('120363041234567890@g.us');
    expect(normalizePhone('88481234567890@lid')?.chatId).toBe('88481234567890@lid');
  });

  it('refuses anything else that merely contains an @', () => {
    expect(normalizePhone('bob@evil.example')).toBeNull();
    expect(normalizePhone('not a number@s.whatsapp.net')).toBeNull();
    expect(normalizePhone('@s.whatsapp.net')).toBeNull();
    expect(normalizePhoneToChatId('x@y')).toBeNull();
  });

  it('drops such a row from an import instead of filing it', () => {
    const { rows, skipped } = parseContactsCsv('phone,name\nbob@evil.example,Bob\n+201012345678,Sara\n');
    expect(rows.map((row) => row.chatId)).toEqual(['201012345678@s.whatsapp.net']);
    expect(skipped).toBe(1);
  });
});
