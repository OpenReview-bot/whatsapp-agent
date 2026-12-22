import { describe, expect, test } from 'bun:test';
import { parseContactsCsv } from '../../src/crm/csv';
import {
  canonicalizePhoneDigits,
  normalizePhoneToChatId,
  phoneVariantChatIds,
  resolveDefaultCallingCode,
} from '../../src/crm/phone';
import { configuredCallingCode, normalizeCrmAddress } from '../../src/crm/phone-normalization';
import { MemoryStore } from '../../src/domain/memory-store';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

function createTestStore(): MemoryStore {
  return new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
}

function createTestApp(store: MemoryStore) {
  const moderatorAgent = new ModeratorAgent(
    llmProviderFromGeminiStub({
      generateContent: async () => {
        throw new Error('Unexpected Gemini call in phone normalization test');
      },
    }),
    store,
  );
  return createApiServer({ memoryStore: store, moderatorAgent, sse: new SSEBroadcaster() });
}

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

describe('phone normalization (#414)', () => {
  test('EG local, international, and 00 forms canonicalize to one chat id', () => {
    const expected = { chatId: '201012345678@s.whatsapp.net', phone: '+201012345678' };
    expect(normalizePhoneToChatId('01012345678')).toEqual(expected);
    expect(normalizePhoneToChatId('+20 101 234 5678')).toEqual(expected);
    expect(normalizePhoneToChatId('00201012345678')).toEqual(expected);
    expect(normalizePhoneToChatId('201012345678')).toEqual(expected);
    expect(canonicalizePhoneDigits('01012345678')).toBe('201012345678');
  });

  test('Gulf international numbers pass through and trunk uses the configured calling code', () => {
    expect(normalizePhoneToChatId('+966512345678')?.chatId).toBe('966512345678@s.whatsapp.net');
    expect(normalizePhoneToChatId('00966512345678')?.chatId).toBe('966512345678@s.whatsapp.net');
    expect(normalizePhoneToChatId('+971501234567')?.chatId).toBe('971501234567@s.whatsapp.net');
    expect(
      normalizePhoneToChatId('0512345678', { defaultCallingCode: '966' })?.chatId,
    ).toBe('966512345678@s.whatsapp.net');
  });

  test('JID inputs pass through unchanged', () => {
    expect(normalizePhoneToChatId('201012345678@s.whatsapp.net')).toEqual({
      chatId: '201012345678@s.whatsapp.net',
      phone: '+201012345678',
    });
    expect(normalizePhoneToChatId('123456789012345@lid')?.chatId).toBe('123456789012345@lid');
    expect(canonicalizePhoneDigits('123456789012345@lid')).toBeNull();
  });

  test('too-short and implausible numbers are rejected', () => {
    expect(normalizePhoneToChatId('0123')).toBeNull();
    expect(normalizePhoneToChatId('12345')).toBeNull();
    expect(normalizePhoneToChatId('')).toBeNull();
    expect(normalizePhoneToChatId('1234567890123456')).toBeNull();
  });

  test('variant chat ids cover canonical, 00, and trunk stored forms', () => {
    const variants = phoneVariantChatIds('01012345678');
    expect(variants[0]).toBe('201012345678@s.whatsapp.net');
    expect(variants).toContain('00201012345678@s.whatsapp.net');
    expect(variants).toContain('01012345678@s.whatsapp.net');
    expect(phoneVariantChatIds('+201012345678')).toEqual(variants);
  });

  test('CSV parsing canonicalizes every format variant to the same chat id', () => {
    const parsed = parseContactsCsv(
      'phone,name\n01012345678,Local\n00201012345678,Intl\n+201012345678,Plus',
    );
    expect(parsed.rows.map((r) => r.chatId)).toEqual([
      '201012345678@s.whatsapp.net',
      '201012345678@s.whatsapp.net',
      '201012345678@s.whatsapp.net',
    ]);
  });

  test('CSV import dedupes variants within one file and reports possible duplicates', async () => {
    const store = createTestStore();
    const app = createTestApp(store);
    const res = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csv: 'phone,name,stage\n01012345678,Local,lead\n+201012345678,Plus,vip\n00201012345678,Intl,customer',
      }),
    });
    expect(res.status).toBe(200);
    const body = await readJsonObject(res);
    expect(body.imported).toBe(1);
    expect(Array.isArray(body.possibleDuplicates)).toBe(true);
    expect(Array.isArray(body.possibleDuplicates) ? body.possibleDuplicates : []).toHaveLength(2);
    expect(store.listDossiers()).toHaveLength(1);
    expect(store.getDossier('201012345678@s.whatsapp.net')?.name).toBe('Local');
  });

  test('CSV import matches a legacy trunk-form contact instead of creating a second dossier', async () => {
    const store = createTestStore();
    store.saveDossier({
      chatId: '01012345678@s.whatsapp.net',
      name: 'Legacy',
      phone: '+01012345678',
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now(),
    });
    const app = createTestApp(store);
    const res = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csv: 'phone,name\n+201012345678,Canonical' }),
    });
    expect(res.status).toBe(200);
    const body = await readJsonObject(res);
    expect(body.imported).toBe(0);
    const dupes = Array.isArray(body.possibleDuplicates) ? body.possibleDuplicates : [];
    expect(dupes).toHaveLength(1);
    expect(dupes[0]).toMatchObject({ existingChatId: '01012345678@s.whatsapp.net' });
    expect(store.listDossiers()).toHaveLength(1);
  });

  test('contact upsert canonicalizes and reports variant-only matches as possible duplicates', async () => {
    const store = createTestStore();
    store.saveDossier({
      chatId: '01012345678@s.whatsapp.net',
      name: 'Legacy',
      phone: '+01012345678',
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now(),
    });
    const app = createTestApp(store);
    const keyRes = await app.request('/api/crm/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Sync', scopes: ['contacts:write'] }),
    });
    expect(keyRes.status).toBe(201);
    const keyBody = await readJsonObject(keyRes);
    const plaintextKey = typeof keyBody.plaintextKey === 'string' ? keyBody.plaintextKey : '';
    expect(plaintextKey.startsWith('wa_live_')).toBe(true);

    const dupeRes = await app.request('/api/v1/contacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ phone: '+201012345678', name: 'Canonical' }),
    });
    expect(dupeRes.status).toBe(200);
    const dupeBody = await readJsonObject(dupeRes);
    expect(dupeBody.possibleDuplicate).toBe(true);
    expect(store.listDossiers()).toHaveLength(1);

    const createRes = await app.request('/api/v1/contacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plaintextKey}` },
      body: JSON.stringify({ phone: '01098765432', name: 'New Local' }),
    });
    expect(createRes.status).toBe(201);
    expect(store.getDossier('201098765432@s.whatsapp.net')?.name).toBe('New Local');
    expect(store.listDossiers()).toHaveLength(2);
  });

  test('phoneVariantChatIds includes @c.us variants and resolveDefaultCallingCode rejects >3 digits', () => {
    const variants = phoneVariantChatIds('01012345678');
    expect(variants).toContain('201012345678@c.us');
    expect(variants).toContain('01012345678@c.us');
    expect(resolveDefaultCallingCode({ defaultCallingCode: '1234' })).toBe('20');
    expect(resolveDefaultCallingCode({ defaultCallingCode: '44' })).toBe('44');
  });

  test('CSV import resolves repeated legacy-variant rows to the existing legacy chatId and surfaces coexisting variants', async () => {
    const store = createTestStore();
    store.saveDossier({
      chatId: '201012345678@c.us',
      name: 'Legacy C.US',
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: 1,
    });
    const app = createTestApp(store);
    const res = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csv: 'phone,name\n01012345678,First\n+201012345678,Second',
      }),
    });
    expect(res.status).toBe(200);
    const body = await readJsonObject(res);
    expect(body.imported).toBe(0);
    expect(body.possibleDuplicates).toEqual([
      { chatId: '201012345678@s.whatsapp.net', phone: '+201012345678', existingChatId: '201012345678@c.us', reason: 'variant_chat_id' },
      { chatId: '201012345678@s.whatsapp.net', phone: '+201012345678', existingChatId: '201012345678@c.us', reason: 'in_file' },
    ]);
  });
});

describe('CRM phone identity', () => {
  test('normalizes international prefixes and equivalent phone JIDs to one contact', () => {
    const expected = { chatId: '201001234567@s.whatsapp.net', phone: '+201001234567' };
    for (const input of ['+20 100 123 4567', '00201001234567', '201001234567@c.us', '00201001234567@s.whatsapp.net']) {
      expect(normalizePhoneToChatId(input)).toEqual(expected);
    }
  });

  test('local trunk numbers follow a validated configured calling code', () => {
    expect(configuredCallingCode({})).toBe('20');
    expect(configuredCallingCode({ WHATSAPP_DEFAULT_CALLING_CODE: '0044' })).toBeNull();
    expect(normalizeCrmAddress('07123456789', '0044')).toBeNull();
    expect(normalizeCrmAddress('00447123456789', '0044')).toEqual({ chatId: '447123456789@s.whatsapp.net', phone: '+447123456789' });
    expect(normalizeCrmAddress('07123456789', '44')).toEqual({ chatId: '447123456789@s.whatsapp.net', phone: '+447123456789' });
  });

  test('Arabic and full-width digits are accepted only for user-entered phone numbers', () => {
    const expected = { chatId: '201001234567@s.whatsapp.net', phone: '+201001234567' };
    for (const raw of ['٠١٠٠ ١٢٣ ٤٥٦٧', '۰۰۲۰۱۰۰۱۲۳۴۵۶۷', '+２０ １００ １２３ ４５６７']) {
      expect(normalizeCrmAddress(raw, '20')).toEqual(expected);
    }
    expect(normalizeCrmAddress('٢٠١٠٠١٢٣٤٥٦٧@lid', '20')).toBeNull();
    expect(normalizeCrmAddress('+٢٠١٠٠١٢٣٤٥٦٧ تحويلة ٢', '20')).toBeNull();
  });

  test('rejects international optional-trunk notation instead of adding a digit to a recipient', () => {
    expect(normalizeCrmAddress('+20 (0)100 123 4567', '20')).toBeNull();
    expect(normalizeCrmAddress('0039 (0)6 6982', '20')).toBeNull();
    expect(normalizeCrmAddress('+39 06 6982', '20')).toEqual({ chatId: '39066982@s.whatsapp.net', phone: '+39066982' });
  });

  test('opaque WhatsApp identities keep their exact address without a phone number', () => {
    for (const chatId of ['201001234567@lid', '201001234567-42@g.us']) {
      expect(normalizePhoneToChatId(chatId)).toEqual({ chatId });
    }
  });

  test('invalid text or unsupported addresses are not assigned to a contact', () => {
    for (const input of ['not a number +201001234567', '+0201001234567', '201001234567@other.invalid']) {
      expect(normalizePhoneToChatId(input)).toBeNull();
    }
  });

  test('CSV retains opaque addresses separately from phone contacts', () => {
    const csv = 'chat_id,name\n201001234567@lid,Linked identity\n00201001234567,Phone identity\n';
    expect(parseContactsCsv(csv).rows.map(row => [row.chatId, row.phone])).toEqual([
      ['201001234567@lid', undefined], ['201001234567@s.whatsapp.net', '+201001234567']
    ]);
  });
});
