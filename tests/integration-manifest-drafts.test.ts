import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { INTEGRATION_MANIFEST_VERSION, importIntegrationSpec, type ManifestDraft } from '../src/integrations/manifest';
import { IntegrationDraftStore } from '../src/integrations/manifest-drafts';
import { registerIntegrationDraftRoutes } from '../src/integrations/routes';
import { integrationTools } from '../src/mcp/tools/integrations';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #221 slice 2: drafts as rows with supersede, the owner import route and MCP read parity. */

const FAKE_API_KEY = ['sk', 'live', 'Q1w2E3r4T5y6U7i8O9p0AsDfGhJk'].join('-');

const spec = (over: Record<string, unknown> = {}) => ({
  manifestVersion: INTEGRATION_MANIFEST_VERSION,
  id: 'acme-crm',
  name: 'Acme CRM',
  capabilities: ['capability:knowledge'],
  secrets: ['secret:ACME_API_KEY'],
  endpoints: [{ ref: 'endpoint:https://api.acme.example/v1' }],
  tools: [{ name: 'find_contact', effect: 'read', endpoint: 'endpoint:https://api.acme.example/v1', secret: 'secret:ACME_API_KEY' }],
  ...over,
});

function idOf(body: unknown): string {
  if (typeof body !== 'object' || body === null || !('draft' in body)) throw new Error('no draft');
  const draft: unknown = body.draft;
  if (typeof draft !== 'object' || draft === null || !('id' in draft) || typeof draft.id !== 'string') throw new Error('no id');
  return draft.id;
}

function draftOf(value: unknown): ManifestDraft {
  const result = importIntegrationSpec(value);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.draft;
}

describe('integration draft store', () => {
  it('stores the first import as revision 1 and supersedes it on a changed import', () => {
    const store = new IntegrationDraftStore(new Database(':memory:'));
    const first = store.save(draftOf(spec()), 'owner', 1_000);
    expect(first.created).toBe(true);
    expect(first.draft.revision).toBe(1);
    expect(first.draft.state).toBe('current');

    const second = store.save(draftOf(spec({ name: 'Acme CRM v2' })), 'owner', 2_000);
    expect(second.created).toBe(true);
    expect(second.draft.revision).toBe(2);
    expect(second.supersededId).toBe(first.draft.id);
    expect(store.get(first.draft.id)?.state).toBe('superseded');
    expect(store.get(first.draft.id)?.supersededAt).toBe(2_000);
    expect(store.current('acme-crm')?.id).toBe(second.draft.id);
  });

  it('returns the current draft unchanged when the manifest digest matches', () => {
    const store = new IntegrationDraftStore(new Database(':memory:'));
    const first = store.save(draftOf(spec()), 'owner', 1_000);
    const again = store.save(draftOf(JSON.stringify(spec())), 'mcp', 5_000);
    expect(again.created).toBe(false);
    expect(again.draft.id).toBe(first.draft.id);
    expect(store.history('acme-crm')).toHaveLength(1);
  });

  it('lists current drafts newest first and keeps superseded ones in history', () => {
    const store = new IntegrationDraftStore(new Database(':memory:'));
    store.save(draftOf(spec()), 'owner', 1_000);
    store.save(draftOf(spec({ name: 'Acme CRM v2' })), 'owner', 2_000);
    store.save(draftOf(spec({ id: 'beta-desk', name: 'Beta Desk' })), 'owner', 3_000);
    const page = store.list();
    expect(page.total).toBe(2);
    expect(page.items.map(item => item.integrationId)).toEqual(['beta-desk', 'acme-crm']);
    expect(store.list({ includeSuperseded: true }).total).toBe(3);
    expect(store.history('acme-crm').map(item => item.revision)).toEqual([2, 1]);
  });

  it('keeps a blocked draft and counts its findings', () => {
    const store = new IntegrationDraftStore(new Database(':memory:'));
    const blocked = draftOf(spec({ endpoints: [{ ref: 'endpoint:https://db.internal/x' }], tools: [] }));
    expect(blocked.blocked).toBe(true);
    const saved = store.save(blocked, 'owner', 1_000);
    const summary = store.list().items[0];
    expect(saved.draft.blocked).toBe(true);
    expect(summary?.riskCounts.blocking).toBeGreaterThan(0);
  });

  it('rejects an unknown importer label', () => {
    const store = new IntegrationDraftStore(new Database(':memory:'));
    expect(() => store.save(draftOf(spec()), 'Bad Importer', 1)).toThrow('invalid_importer');
  });
});

function app(owner = true) {
  const store = new IntegrationDraftStore(new Database(':memory:'));
  const hono = new Hono();
  registerIntegrationDraftRoutes(hono, { drafts: () => store, now: () => 7_000 }, () => owner);
  const post = (body: string, type = 'application/json') =>
    hono.request('/api/integrations/manifest-drafts', { method: 'POST', headers: { 'Content-Type': type }, body });
  return { hono, store, post };
}

describe('integration draft routes', () => {
  it('requires the dashboard owner', async () => {
    const { hono, post } = app(false);
    expect((await post(JSON.stringify(spec()))).status).toBe(401);
    expect((await hono.request('/api/integrations/manifest-drafts')).status).toBe(401);
  });

  it('imports a spec as a draft, then returns the same draft for the same spec', async () => {
    const { hono, post } = app();
    const created = await post(JSON.stringify(spec()));
    expect(created.status).toBe(201);
    const body: unknown = await created.json();
    expect(body).toMatchObject({ created: true, draft: { revision: 1, createdAt: 7_000 } });
    const id = idOf(body);
    expect((await post(JSON.stringify(spec()))).status).toBe(200);

    const list: unknown = await (await hono.request('/api/integrations/manifest-drafts')).json();
    expect(list).toMatchObject({ total: 1 });
    const one = await hono.request(`/api/integrations/manifest-drafts/${id}`);
    expect(one.status).toBe(200);
    const history: unknown = await (await hono.request('/api/integrations/manifest-drafts?integrationId=acme-crm')).json();
    expect(history).toMatchObject({ integrationId: 'acme-crm', items: [{ revision: 1 }] });
  });

  it('rejects a literal secret with a located error that never echoes the value', async () => {
    const { post, store } = app();
    const response = await post(JSON.stringify(spec({ name: FAKE_API_KEY })));
    expect(response.status).toBe(422);
    const text = await response.text();
    expect(text).toContain('literal_secret');
    expect(text).not.toContain(FAKE_API_KEY);
    expect(store.list().total).toBe(0);
  });

  it('refuses non-JSON, oversized and malformed queries', async () => {
    const { hono, post } = app();
    expect((await post('{}', 'text/plain')).status).toBe(415);
    expect((await post(JSON.stringify(spec({ description: 'x'.repeat(70 * 1024) })))).status).toBe(413);
    expect((await hono.request('/api/integrations/manifest-drafts?offset=-1')).status).toBe(400);
    expect((await hono.request('/api/integrations/manifest-drafts?other=1')).status).toBe(400);
    expect((await hono.request('/api/integrations/manifest-drafts/not-an-id')).status).toBe(400);
    expect((await hono.request('/api/integrations/manifest-drafts/30000000-0000-4000-8000-000000000001')).status).toBe(404);
  });
});

function tool(name: string) {
  const found = integrationTools.find(candidate => candidate.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

describe('integration draft MCP read tools', () => {
  it('lists and reads drafts, and both tools are read-only', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const saved = memoryStore.getIntegrationDraftStore().save(draftOf(spec()), 'owner', 1_000);
    const ctx: McpToolContext = {
      memoryStore,
      whatsappClient: { getState: () => ({ state: 'disconnected', updatedAt: 0 }) },
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('not used'); } }), memoryStore),
      getDelivery: () => { throw new Error('not used'); },
    };
    expect(integrationTools.every(candidate => candidate.readOnly)).toBe(true);
    const list: unknown = await tool('whatsapp_list_integration_drafts').handler({}, ctx);
    expect(list).toMatchObject({ total: 1 });
    const one: unknown = await tool('whatsapp_get_integration_draft').handler({ draftId: saved.draft.id }, ctx);
    expect(one).toMatchObject({ draft: { id: saved.draft.id } });
    const missing = await Promise.resolve().then(() => tool('whatsapp_get_integration_draft').handler({ draftId: 'missing' }, ctx))
      .then(() => 'resolved', (error: unknown) => (error instanceof Error ? error.message : 'other'));
    expect(missing).toBe('Integration draft not found');
  });
});
