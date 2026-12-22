import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #262: the CRM mutation routes were the least-covered code in the repo, and they are the ones an
// owner uses to change customer records. These are behavioural tests: each one asserts what the
// route promises, including the validation it refuses.

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function app() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster()
  });
  return { server, store: memoryStore };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Expected ${what} object`);
  return Object.fromEntries(Object.entries(value));
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${what} array`);
  return value;
}

function field(body: Record<string, unknown>, key: string): unknown {
  return body[key];
}

function nameOf(value: unknown): string {
  const name = asObject(value, 'contact').name;
  return typeof name === 'string' ? name : '';
}

/** The contacts list reports tag names; the tag routes report tag records. */
function tagNames(value: unknown): string[] {
  return asArray(value, 'tags').map((tag) => {
    if (typeof tag === 'string') return tag;
    const name = asObject(tag, 'tag').name;
    return typeof name === 'string' ? name : '';
  });
}

function dossier(store: MemoryStore, chatId: string, name: string, stage: 'lead' | 'customer' = 'lead') {
  store.saveDossier({ chatId, name, phone: `+${chatId.split('@')[0]}`, stage, facts: [], commitments: [], updatedAt: Date.now() });
}

describe('listing contacts (#262)', () => {
  test('filters by stage, tag and search, and reports each contact tags', async () => {
    const { server, store } = app();
    dossier(store, '201000000001@s.whatsapp.net', 'Sara', 'lead');
    dossier(store, '201000000002@s.whatsapp.net', 'Omar', 'customer');
    const tagRes = await server.request('/api/crm/contacts/201000000001@s.whatsapp.net/tags', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'vip' })
    });
    expect(tagRes.status).toBe(201);

    const byStage = await json(await server.request('/api/crm/contacts?stage=customer'));
    const customers = asArray(field(byStage, 'contacts'), 'contacts');
    expect(customers.length).toBe(1);
    expect(nameOf(customers[0])).toBe('Omar');

    const byTag = await json(await server.request('/api/crm/contacts?tag=vip'));
    const tagged = asArray(field(byTag, 'contacts'), 'contacts');
    expect(nameOf(tagged[0])).toBe('Sara');
    expect(tagNames(asObject(tagged[0], 'contact').tags)).toEqual(['vip']);

    const bySearch = await json(await server.request('/api/crm/contacts?search=oma'));
    expect(nameOf(asArray(field(bySearch, 'contacts'), 'contacts')[0])).toBe('Omar');

    const all = await json(await server.request('/api/crm/contacts?stage=all'));
    expect(asArray(field(all, 'contacts'), 'contacts').length).toBe(2);
  });
});

describe('changing a contact stage (#262)', () => {
  test('refuses a stage it does not know', async () => {
    const { server } = app();
    const res = await server.request('/api/crm/contacts/201000000003@s.whatsapp.net/stage', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'not-a-stage' })
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: 'Invalid stage' });
  });

  test('creates the contact when the chat has none, and updates it afterwards', async () => {
    const { server, store } = app();
    const first = await server.request('/api/crm/contacts/201000000004@s.whatsapp.net/stage', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'qualified' })
    });
    expect(first.status).toBe(200);
    const created = asObject(field(await json(first), 'contact'), 'contact');
    expect(created.chatId).toBe('201000000004@s.whatsapp.net');
    expect(created.stage).toBe('qualified');
    expect(asArray(created.tags, 'tags')).toEqual([]);

    const second = await server.request('/api/crm/contacts/201000000004@s.whatsapp.net/stage', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'customer' })
    });
    expect(asObject(field(await json(second), 'contact'), 'contact').stage).toBe('customer');
    expect(store.getDossier('201000000004@s.whatsapp.net')?.stage).toBe('customer');
  });
});

describe('tags (#262)', () => {
  test('creates a tag, attaches it to a contact, replaces the set, and removes one', async () => {
    const { server } = app();
    const created = await server.request('/api/crm/tags', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'cairo', color: '#123456' })
    });
    expect(created.status).toBe(201);
    const tag = asObject(field(await json(created), 'tag'), 'tag');
    const tagId = String(tag.id);
    expect(tag.name).toBe('cairo');

    expect((await server.request('/api/crm/tags', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '  ' }) })).status).toBe(400);

    const chatId = '201000000005@s.whatsapp.net';
    const replaced = await server.request(`/api/crm/contacts/${chatId}/tags`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tags: ['cairo', 'vip'] })
    });
    expect(tagNames(field(await json(replaced), 'tags')).toSorted()).toEqual(['cairo', 'vip']);

    expect((await server.request(`/api/crm/contacts/${chatId}/tags`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tags: 'cairo' })
    })).status).toBe(400);

    const listed = await json(await server.request(`/api/crm/contacts/${chatId}/tags`));
    expect(asArray(field(listed, 'tags'), 'tags').length).toBe(2);

    const removed = await server.request(`/api/crm/contacts/${chatId}/tags/${tagId}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    const afterRemoval = await json(await server.request(`/api/crm/contacts/${chatId}/tags`));
    expect(asArray(field(afterRemoval, 'tags'), 'tags').length).toBe(1);
    expect((await server.request(`/api/crm/contacts/${chatId}/tags/${tagId}`, { method: 'DELETE' })).status).toBe(404);

    expect((await server.request(`/api/crm/tags/${tagId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await server.request(`/api/crm/tags/${tagId}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('quick replies (#262)', () => {
  test('creates, edits, renders with the contact details and counts usage', async () => {
    const { server, store } = app();
    dossier(store, '201000000006@s.whatsapp.net', 'Nadia');
    const created = await server.request('/api/crm/quick-replies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Greeting', contentText: 'أهلاً {{name}}', shortcut: '/hi' })
    });
    expect(created.status).toBe(201);
    const quickReplyId = String(asObject(field(await json(created), 'quickReply'), 'quickReply').id);
    expect(quickReplyId).not.toBe('');

    expect((await server.request('/api/crm/quick-replies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Only a title' })
    })).status).toBe(400);

    const rendered = await server.request(`/api/crm/quick-replies/${quickReplyId}/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: '201000000006@s.whatsapp.net' })
    });
    expect(rendered.status).toBe(200);
    expect(String(field(await json(rendered), 'rendered'))).toContain('Nadia');

    const listed = await json(await server.request('/api/crm/quick-replies'));
    const stored = asArray(field(listed, 'quickReplies'), 'quickReplies')
      .map((item) => asObject(item, 'quickReply'))
      .find((item) => item.id === quickReplyId);
    expect(stored?.usageCount).toBe(1);

    const patched = await server.request(`/api/crm/quick-replies/${quickReplyId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Greeting v2' })
    });
    expect(asObject(field(await json(patched), 'quickReply'), 'quickReply').title).toBe('Greeting v2');
    expect((await server.request('/api/crm/quick-replies/missing', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404);

    expect((await server.request(`/api/crm/quick-replies/${quickReplyId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await server.request(`/api/crm/quick-replies/${quickReplyId}/render`, { method: 'POST' })).status).toBe(404);
  });
});

describe('automations (#262)', () => {
  const trigger = { type: 'keyword_contains', keywords: ['price'] };
  const actions = [{ type: 'send_text', text: 'Our price list is on the site' }];

  test('refuses a rule with no name, an unknown trigger or no usable action', async () => {
    const { server } = app();
    const post = (body: unknown) => server.request('/api/crm/automations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    expect((await post({ trigger, actions })).status).toBe(400);
    expect((await post({ name: 'Pricing', trigger: { type: 'nope' }, actions })).status).toBe(400);
    expect((await post({ name: 'Pricing', trigger, actions: [] })).status).toBe(400);
    expect((await post({ name: 'Pricing', trigger, actions: [{ type: 'set_stage', stage: 'nowhere' }] })).status).toBe(400);
  });

  test('creates a rule, toggles it, tests what it matches, and deletes it', async () => {
    const { server } = app();
    const created = await server.request('/api/crm/automations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Pricing', trigger, actions, priority: 5 })
    });
    expect(created.status).toBe(201);
    const rule = asObject(field(await json(created), 'automation'), 'automation');
    const ruleId = String(rule.id);
    expect(rule.enabled).toBe(true);

    const disabled = await server.request(`/api/crm/automations/${ruleId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    expect(asObject(field(await json(disabled), 'automation'), 'automation').enabled).toBe(false);
    expect((await server.request(`/api/crm/automations/${ruleId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trigger: { type: 'regex', pattern: '' } })
    })).status).toBe(400);
    expect((await server.request('/api/crm/automations/missing', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404);

    const matched = await json(await server.request(`/api/crm/automations/${ruleId}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'what is the price?' })
    }));
    expect(matched.matched).toBe(true);
    expect(asArray(matched.actions, 'actions')).toEqual(actions);
    const missed = await json(await server.request(`/api/crm/automations/${ruleId}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' })
    }));
    expect(missed.matched).toBe(false);

    const listed = await json(await server.request('/api/crm/automations'));
    expect(asArray(field(listed, 'automations'), 'automations').length).toBe(1);
    expect((await server.request(`/api/crm/automations/${ruleId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await server.request(`/api/crm/automations/${ruleId}`, { method: 'DELETE' })).status).toBe(404);
  });
});
