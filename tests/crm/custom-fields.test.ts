import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CustomFieldError, validateCustomFieldValue } from '../../src/crm/custom-fields';
import { CrmStore } from '../../src/crm/crm-store';
import { MemoryStore } from '../../src/domain/memory-store';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CHAT = '201001112233@s.whatsapp.net';

function freshStore(): CrmStore {
  return new CrmStore(new Database(':memory:'));
}

describe('#924 custom fields: definition validation and caps', () => {
  test('creates typed fields with help text, required flag and ordering', () => {
    const crm = freshStore();
    const plate = crm.createCustomField({ key: 'vehicle_plate', label: 'Vehicle plate', type: 'text', helpText: 'As printed', required: true });
    const tier = crm.createCustomField({ key: 'plan_tier', label: 'Plan tier', type: 'option', options: ['basic', 'pro'] });
    expect(plate.position).toBeLessThan(tier.position);
    expect(crm.listCustomFields().map((f) => f.key)).toEqual(['vehicle_plate', 'plan_tier']);
    expect(plate.archivedAt).toBeUndefined();
  });

  test('rejects bad keys, duplicate keys, option misuse and oversized definitions', () => {
    const crm = freshStore();
    expect(() => crm.createCustomField({ key: 'Bad Key', label: 'X', type: 'text' })).toThrow(CustomFieldError);
    crm.createCustomField({ key: 'tier', label: 'Tier', type: 'option', options: ['a'] });
    expect(() => crm.createCustomField({ key: 'tier', label: 'Tier 2', type: 'text' })).toThrow(/already exists/);
    expect(() => crm.createCustomField({ key: 'opt_none', label: 'X', type: 'option', options: [] })).toThrow(CustomFieldError);
    expect(() => crm.createCustomField({ key: 'txt_opts', label: 'X', type: 'text', options: ['a'] })).toThrow(CustomFieldError);
    expect(() => crm.createCustomField({ key: 'dup_opts', label: 'X', type: 'option', options: ['a', 'a'] })).toThrow(CustomFieldError);
    expect(() => crm.createCustomField({
      key: 'many_opts', label: 'X', type: 'option',
      options: Array.from({ length: 41 }, (_, i) => `opt${i}`),
    })).toThrow(/40/);
    expect(() => crm.createCustomField({ key: 'no_label', label: '  ', type: 'text' })).toThrow(CustomFieldError);
  });

  test('caps active fields at 60; archiving frees a slot', () => {
    const crm = freshStore();
    for (let i = 0; i < 60; i += 1) crm.createCustomField({ key: `field_${i}`, label: `F${i}`, type: 'text' });
    expect(() => crm.createCustomField({ key: 'field_60', label: 'F60', type: 'text' })).toThrow(/60/);
    const first = crm.listCustomFields()[0];
    if (!first) throw new Error('expected a field');
    crm.archiveCustomField(first.id);
    expect(crm.createCustomField({ key: 'field_60', label: 'F60', type: 'text' }).key).toBe('field_60');
  });
});

describe('#924 custom fields: typed value validation', () => {
  test('accepts and normalizes valid values per type', () => {
    const base = { id: 'f', key: 'k', label: 'K', helpText: undefined, required: false, options: [] as string[], position: 0, createdAt: 0, updatedAt: 0 };
    expect(validateCustomFieldValue({ ...base, type: 'text' }, '  ABC-123 ')).toBe('ABC-123');
    expect(validateCustomFieldValue({ ...base, type: 'number' }, '42.5')).toBe(42.5);
    expect(validateCustomFieldValue({ ...base, type: 'date' }, '2026-02-28')).toBe('2026-02-28');
    expect(validateCustomFieldValue({ ...base, type: 'option', options: ['basic', 'pro'] }, 'pro')).toBe('pro');
    expect(validateCustomFieldValue({ ...base, type: 'boolean' }, true)).toBe(true);
    expect(validateCustomFieldValue({ ...base, type: 'text' }, '')).toBeNull();
    expect(validateCustomFieldValue({ ...base, type: 'text' }, null)).toBeNull();
  });

  test('rejects type mismatches, impossible dates and unknown options', () => {
    const base = { id: 'f', key: 'k', label: 'K', helpText: undefined, required: false, options: [] as string[], position: 0, createdAt: 0, updatedAt: 0 };
    expect(() => validateCustomFieldValue({ ...base, type: 'number' }, 'abc')).toThrow(CustomFieldError);
    expect(() => validateCustomFieldValue({ ...base, type: 'number' }, Number.NaN)).toThrow(CustomFieldError);
    expect(() => validateCustomFieldValue({ ...base, type: 'date' }, '2026-02-30')).toThrow(CustomFieldError);
    expect(() => validateCustomFieldValue({ ...base, type: 'date' }, '28/02/2026')).toThrow(CustomFieldError);
    expect(() => validateCustomFieldValue({ ...base, type: 'option', options: ['basic'] }, 'enterprise')).toThrow(CustomFieldError);
    expect(() => validateCustomFieldValue({ ...base, type: 'boolean' }, 'yes')).toThrow(CustomFieldError);
    expect(() => validateCustomFieldValue({ ...base, type: 'text' }, 'x'.repeat(501))).toThrow(CustomFieldError);
  });
});

describe('#924 custom fields: values, required, archive, timeline', () => {
  test('set/get round-trip; empty stays empty; unknown keys reject', () => {
    const crm = freshStore();
    crm.createCustomField({ key: 'plate', label: 'Plate', type: 'text' });
    crm.createCustomField({ key: 'renewal', label: 'Renewal', type: 'date' });
    const view = crm.setContactCustomFields(CHAT, { plate: 'ABC-1' }, 'owner');
    expect(view.find((v) => v.field.key === 'plate')?.value).toBe('ABC-1');
    expect(view.find((v) => v.field.key === 'renewal')?.value).toBeNull();
    expect(() => crm.setContactCustomFields(CHAT, { nope: 'x' }, 'owner')).toThrow(/Unknown custom field/);
  });

  test('required is enforced on edit, including clearing and partial edits', () => {
    const crm = freshStore();
    crm.createCustomField({ key: 'plate', label: 'Plate', type: 'text', required: true });
    crm.createCustomField({ key: 'note', label: 'Note', type: 'text' });
    expect(() => crm.setContactCustomFields(CHAT, { note: 'hi' }, 'owner')).toThrow(/plate/);
    crm.setContactCustomFields(CHAT, { plate: 'ABC-1' }, 'owner');
    expect(() => crm.setContactCustomFields(CHAT, { plate: '' }, 'owner')).toThrow(/plate/);
    expect(crm.getContactCustomFields(CHAT).find((v) => v.field.key === 'plate')?.value).toBe('ABC-1');
  });

  test('every value change records a before/after timeline event; no-op records none', () => {
    const crm = freshStore();
    crm.createCustomField({ key: 'tier', label: 'Tier', type: 'option', options: ['basic', 'pro'] });
    crm.setContactCustomFields(CHAT, { tier: 'basic' }, 'owner');
    crm.setContactCustomFields(CHAT, { tier: 'basic' }, 'owner');
    crm.setContactCustomFields(CHAT, { tier: 'pro' }, 'owner');
    crm.setContactCustomFields(CHAT, { tier: null }, 'owner');
    const events = crm.listCustomFieldEvents(CHAT);
    expect(events.map((e) => [e.before, e.after])).toEqual([[null, 'basic'], ['basic', 'pro'], ['pro', null]]);
    expect(events.every((e) => e.fieldKey === 'tier' && e.actor === 'owner')).toBe(true);
  });

  test('archived fields keep historical values readable, refuse edits, restore cleanly', () => {
    const crm = freshStore();
    const field = crm.createCustomField({ key: 'plate', label: 'Plate', type: 'text', required: true });
    crm.setContactCustomFields(CHAT, { plate: 'ABC-1' }, 'owner');
    crm.archiveCustomField(field.id);
    const view = crm.getContactCustomFields(CHAT);
    expect(view.find((v) => v.field.key === 'plate')?.value).toBe('ABC-1');
    expect(view.find((v) => v.field.key === 'plate')?.field.archivedAt).toBeGreaterThan(0);
    expect(() => crm.setContactCustomFields(CHAT, { plate: 'XYZ-9' }, 'owner')).toThrow(/archived/);
    // Archived required field no longer blocks edits of other fields.
    crm.createCustomField({ key: 'note', label: 'Note', type: 'text' });
    expect(crm.setContactCustomFields(CHAT, { note: 'ok' }, 'owner')).toBeDefined();
    crm.restoreCustomField(field.id);
    expect(crm.getCustomField(field.id)?.archivedAt).toBeUndefined();
    // Key stays reserved while archived: history must stay unambiguous.
    crm.archiveCustomField(field.id);
    expect(() => crm.createCustomField({ key: 'plate', label: 'Plate 2', type: 'text' })).toThrow(/already exists/);
  });

  test('type is immutable; removing an in-use option is refused', () => {
    const crm = freshStore();
    const field = crm.createCustomField({ key: 'tier', label: 'Tier', type: 'option', options: ['basic', 'pro'] });
    crm.setContactCustomFields(CHAT, { tier: 'pro' }, 'owner');
    expect(() => crm.updateCustomField(field.id, { options: ['basic'] })).toThrow(/in use/);
    const updated = crm.updateCustomField(field.id, { label: 'Plan tier', options: ['basic', 'pro', 'team'] });
    expect(updated.label).toBe('Plan tier');
    expect(updated.type).toBe('option');
  });

  test('a failed multi-field edit writes nothing (atomic)', () => {
    const crm = freshStore();
    crm.createCustomField({ key: 'plate', label: 'Plate', type: 'text' });
    crm.createCustomField({ key: 'seats', label: 'Seats', type: 'number' });
    expect(() => crm.setContactCustomFields(CHAT, { plate: 'ABC-1', seats: 'many' }, 'owner')).toThrow(CustomFieldError);
    expect(crm.getContactCustomFields(CHAT).every((v) => v.value === null)).toBe(true);
    expect(crm.listCustomFieldEvents(CHAT)).toEqual([]);
  });
});

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected ${what} object`);
  }
  return Object.fromEntries(Object.entries(value));
}

async function jsonObject(res: Response): Promise<Record<string, unknown>> {
  return asObject(await res.json(), 'response');
}

function createTestApp() {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  const moderator = new ModeratorAgent(
    llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('no llm'); } }),
    store,
  );
  return { store, app: createApiServer({ memoryStore: store, moderatorAgent: moderator, sse: new SSEBroadcaster() }) };
}

describe('#924 custom fields: routes', () => {
  test('owner CRUD + contact values + events over HTTP; no delete route', async () => {
    const { app } = createTestApp();
    const create = await app.request('/api/crm/custom-fields', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'plate', label: 'Plate', type: 'text', required: true }),
    });
    expect(create.status).toBe(201);
    const field = asObject((await jsonObject(create)).field, 'field');
    const fieldId = String(field.id);

    const bad = await app.request('/api/crm/custom-fields', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'plate', label: 'Dup', type: 'text' }),
    });
    expect(bad.status).toBe(400);

    const put = await app.request(`/api/crm/contacts/${encodeURIComponent(CHAT)}/custom-fields`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { plate: 'ABC-1' } }),
    });
    expect(put.status).toBe(200);

    const get = await app.request(`/api/crm/contacts/${encodeURIComponent(CHAT)}/custom-fields`);
    const values = (await jsonObject(get)).values;
    if (!Array.isArray(values)) throw new Error('Expected values array');
    const plate = values.map((v) => asObject(v, 'value'))
      .find((v) => asObject(v.field, 'field').key === 'plate');
    expect(plate?.value).toBe('ABC-1');

    const events = await app.request(`/api/crm/contacts/${encodeURIComponent(CHAT)}/custom-fields/events`);
    const eventList = (await jsonObject(events)).events;
    if (!Array.isArray(eventList)) throw new Error('Expected events array');
    expect(eventList.map((e) => {
      const event = asObject(e, 'event');
      return [event.before, event.after];
    })).toEqual([[null, 'ABC-1']]);

    const del = await app.request(`/api/crm/custom-fields/${fieldId}`, { method: 'DELETE' });
    expect(del.status).toBe(404);

    const archive = await app.request(`/api/crm/custom-fields/${fieldId}/archive`, { method: 'POST' });
    expect(archive.status).toBe(200);
    const list = await app.request('/api/crm/custom-fields');
    const fields = (await jsonObject(list)).fields;
    if (!Array.isArray(fields)) throw new Error('Expected fields array');
    expect(Number(asObject(fields[0], 'field').archivedAt)).toBeGreaterThan(0);
  });
});
