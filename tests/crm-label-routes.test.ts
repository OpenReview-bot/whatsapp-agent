import { describe, expect, test } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { LabelSyncService } from '../src/crm/label-sync-service';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { BaileysLabelRegistry } from '../src/transport/label-events';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201001234567@s.whatsapp.net';

function createTestStore(): MemoryStore {
  return new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
}

function createTestModerator(store: MemoryStore): ModeratorAgent {
  return new ModeratorAgent(
    llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('Unexpected Gemini call in CRM test'); } }),
    store,
  );
}

function labelServiceFor(store: MemoryStore, hydrated = true) {
  const registry = new BaileysLabelRegistry();
  if (hydrated) registry.markHydrated();
  const writerCalls: string[] = [];
  const service = new LabelSyncService({
    registry,
    writer: {
      upsertLabel: async (label) => { writerCalls.push(`upsert:${label.id}:${label.name}`); },
      addChatLabel: async (chatId, labelId) => { writerCalls.push(`add:${chatId}:${labelId}`); },
      removeChatLabel: async (chatId, labelId) => { writerCalls.push(`remove:${chatId}:${labelId}`); },
    },
    crmStore: store.getCrmStore(),
    knownChats: () => new Set(store.listDossiers().map((dossier) => dossier.chatId)),
    emitCatalog: () => {},
    transport: 'baileys',
  });
  store.getCrmStore().onTagMutation = (mutation) => { void service.handleTagMutation(mutation); };
  return { service, registry, writerCalls };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected JSON object');
  return Object.fromEntries(Object.entries(value));
}

describe('#502 label routes', () => {
  test('PATCH /api/crm/tags/:id renames and propagates to the phone label', async () => {
    const store = createTestStore();
    const { service, writerCalls } = labelServiceFor(store);
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
      labelSync: service,
    });
    const tag = store.getCrmStore().findOrCreateTag('VIP');
    await Bun.sleep(0);
    await service.whenIdle();

    const res = await app.request(`/api/crm/tags/${tag.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Gold' }),
    });
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body).toMatchObject({ previousName: 'VIP', tag: { name: 'Gold' } });
    await Bun.sleep(0);
    await service.whenIdle();
    expect(writerCalls).toContain(`upsert:${tag.id}:Gold`);
  });

  test('PATCH rename maps conflict to 409, missing tag to 404, blank name to 400', async () => {
    const store = createTestStore();
    const { service } = labelServiceFor(store);
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
      labelSync: service,
    });
    const vip = store.getCrmStore().findOrCreateTag('VIP');
    store.getCrmStore().findOrCreateTag('Gold');
    const patch = (id: string, name: string) => app.request(`/api/crm/tags/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    expect((await patch(vip.id, 'gold')).status).toBe(409);
    expect((await patch('missing-id', 'Silver')).status).toBe(404);
    expect((await patch(vip.id, '  ')).status).toBe(400);
  });

  test('POST /api/crm/labels/reconcile runs two-way and reports both halves', async () => {
    const store = createTestStore();
    const { service, registry } = labelServiceFor(store);
    store.saveDossier({ chatId: CHAT, name: 'Customer', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
      labelSync: service,
    });
    const res = await app.request('/api/crm/labels/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body).toMatchObject({
      supported: true,
      dryRun: true,
      direction: 'two-way',
      pull: { tagsCreated: 1, associationsAdded: 1 },
      push: { labelsCreated: 0 },
    });
    // Dry run wrote nothing.
    expect(store.getCrmStore().listTags()).toEqual([]);
  });

  test('reconcile rejects an invalid direction and refuses before hydration', async () => {
    const store = createTestStore();
    const { service } = labelServiceFor(store, false);
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
      labelSync: service,
    });
    const bad = await app.request('/api/crm/labels/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ direction: 'sideways' }),
    });
    expect(bad.status).toBe(400);
    const early = await app.request('/api/crm/labels/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(early.status).toBe(503);
  });

  test('GET /api/crm/labels/status reports labels, links, and conflicts', async () => {
    const store = createTestStore();
    const { service, registry } = labelServiceFor(store);
    store.saveDossier({ chatId: CHAT, name: 'Customer', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    await service.reconcile({});
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
      labelSync: service,
    });
    const res = await app.request('/api/crm/labels/status');
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body).toMatchObject({ supported: true, transport: 'baileys', hydrated: true });
    const labels = body.labels;
    expect(Array.isArray(labels) && labels[0]).toMatchObject({ labelId: '7', name: 'VIP', tagName: 'VIP', memberCount: 1 });
  });

  test('without a label service the routes answer honestly unsupported (Meta mode)', async () => {
    const store = createTestStore();
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
    });
    const status = await app.request('/api/crm/labels/status');
    expect(status.status).toBe(200);
    expect(await readJson(status)).toMatchObject({ supported: false });
    const reconcile = await app.request('/api/crm/labels/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(reconcile.status).toBe(503);
    expect(await readJson(reconcile)).toMatchObject({ supported: false });
  });
});
