import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import {
  computeAuditDiff,
  emitAuditSafely,
  isAuditResourceType,
  type AuditEntry,
  type AuditRecorder,
} from '../src/observability/settings-audit';
import { SettingsAuditStore } from '../src/observability/settings-audit-store';
import { registerAuditRoutes } from '../src/server/audit-routes';
import { registerPersonaRoutes } from '../src/server/persona-routes';
import { registerCrmRoutes } from '../src/crm/crm-routes';
import { registerBroadcastRoutes } from '../src/server/broadcast-routes';
import { registerChatwootRoutes } from '../src/integrations/chatwoot/chatwoot-routes';
import { registerCeoExecutiveSettingsRoutes } from '../src/server/team-coordinator-executive-routes';
import { registerOwnerAttributionReport } from '../src/attribution/owner-report';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { CrmStore } from '../src/crm/crm-store';
import { IdempotencyReceiptStore } from '../src/domain/idempotency-receipts';
import { isRecord } from '../src/domain/sqlite-values';
import { ChatwootStore } from '../src/integrations/chatwoot/chatwoot-store';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { MemoryStore } from '../src/domain/memory-store';
import { BroadcastComposer } from '../src/agent/broadcast-composer';
import { BroadcastOrchestrator } from '../src/agent/broadcast-orchestrator';
import { RETENTION_TABLES, resolveRetentionPolicy } from '../src/persistence/retention-policy';
import { runRetentionSweep } from '../src/persistence/retention-sweep';
import { DEFAULT_ATTRIBUTION_SETTINGS, type AttributionSettings } from '../src/attribution/settings';
import { DEFAULT_MODERATOR_PERSONA, DEFAULT_POLICY_CONFIG } from '../src/ai/moderator-agent-support';
import type { DashboardAuth } from '../src/server/dashboard-auth';
import type { CampaignRevenueReport } from '../src/attribution/rollup';

const DAY_MS = 86_400_000;

function makeDb(): Database {
  return new Database(':memory:');
}

function makeFakeSecret(tag: string): string {
  return ['sk', 'live', tag, '0123456789abcdef'].join('-');
}

const isOwnerTrue = () => true;
function alwaysOwnerAuth(): DashboardAuth {
  return Object.assign(isOwnerTrue, { browserSessionEpoch: () => 1 });
}

function withTempDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'wa-audit-test-'));
  return Promise.resolve(run(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

async function readJsonRecord(res: Response): Promise<Record<string, unknown>> {
  const raw: unknown = await res.json();
  if (!isRecord(raw)) throw new Error('Expected JSON object response');
  return raw;
}

function readEntries(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = body.entries;
  if (!Array.isArray(raw)) throw new Error('Expected entries array');
  return raw.filter(isRecord);
}

function readNestedId(body: Record<string, unknown>, key: string): string {
  const nested = body[key];
  if (!isRecord(nested) || typeof nested.id !== 'string') {
    throw new Error(`Expected ${key}.id string`);
  }
  return nested.id;
}

describe('computeAuditDiff', () => {
  it('computes field diffs for create, update, and delete', () => {
    const created = computeAuditDiff('quick_reply', 'create', null, {
      id: 'qr_1',
      title: 'Greeting',
      shortcut: '/hi',
      contentText: 'Hello there!',
      usageCount: 0,
    });
    expect(created).toEqual([
      { field: 'title', from: null, to: 'Greeting' },
      { field: 'shortcut', from: null, to: '/hi' },
      { field: 'contentText', from: null, to: 'Hello there!' },
    ]);

    const updated = computeAuditDiff(
      'quick_reply',
      'update',
      { title: 'Greeting', shortcut: '/hi', category: 'sales', contentText: 'Hello there!' },
      { title: 'Warm Greeting', shortcut: '/hi', category: 'sales', contentText: 'Hello there!' },
    );
    expect(updated).toEqual([{ field: 'title', from: 'Greeting', to: 'Warm Greeting' }]);

    const deleted = computeAuditDiff(
      'quick_reply',
      'delete',
      { title: 'Warm Greeting', shortcut: '/hi' },
      null,
    );
    expect(deleted).toEqual([
      { field: 'title', from: 'Warm Greeting', to: null },
      { field: 'shortcut', from: '/hi', to: null },
    ]);
  });

  it('drops no-op updates including reordered object keys', () => {
    const before = {
      name: 'Welcome',
      enabled: true,
      priority: 10,
      trigger: { type: 'keyword_contains', keywords: ['hi'], caseSensitive: false },
      actions: [{ type: 'add_tag', tagName: 'lead' }],
    };
    const after = {
      priority: 10,
      actions: [{ tagName: 'lead', type: 'add_tag' }],
      trigger: { caseSensitive: false, keywords: ['hi'], type: 'keyword_contains' },
      enabled: true,
      name: 'Welcome',
    };
    expect(computeAuditDiff('automation', 'update', before, after)).toEqual([]);
  });

  it('enforces per-resource allowlist and redaction skip-list so secrets, customer text, and phones never appear', () => {
    const secret = makeFakeSecret('audit');
    const phone = '+201009998877';
    const customerText = 'Customer private complaint message';

    const diffs = computeAuditDiff(
      'settings',
      'update',
      { executionMode: 'approval', ceoPhone: '+201001112233', apiToken: 'old', customerText: 'old text' },
      {
        executionMode: 'direct',
        ceoPhone: phone,
        apiToken: secret,
        webhookSecret: secret,
        password: secret,
        customerText,
        messageText: customerText,
        phone,
        phoneNumber: phone,
        chatId: '201009998877@s.whatsapp.net',
        unknownField: 'should-drop',
      },
    );

    const serialized = JSON.stringify(diffs);
    expect(diffs).toEqual([{ field: 'executionMode', from: 'approval', to: 'direct' }]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(phone);
    expect(serialized).not.toContain(customerText);
    expect(serialized).not.toContain('ceoPhone');
    expect(serialized).not.toContain('apiToken');
    expect(serialized).not.toContain('webhookSecret');
    expect(serialized).not.toContain('customerText');
    expect(serialized).not.toContain('unknownField');
  });

  it('recursively strips forbidden nested keys and scrubs secrets/phones inside allowlisted values', () => {
    const secret = makeFakeSecret('nested');
    const phone = '+201005551234';
    const diffs = computeAuditDiff(
      'automation',
      'create',
      null,
      {
        name: 'Escalate',
        actions: [
          {
            type: 'send_contact',
            contact: { fullName: 'Support', phone, phoneNumber: phone, secret },
          },
          {
            type: 'send_text',
            text: `Reach us at ${phone} with token=${secret}`,
          },
        ],
      },
    );

    const serialized = JSON.stringify(diffs);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('201005551234');
    expect(serialized).not.toContain('"phone"');
    expect(serialized).not.toContain('"phoneNumber"');
    expect(serialized).not.toContain('"secret"');
  });

  it('rejects unknown resource types via isAuditResourceType', () => {
    expect(isAuditResourceType('persona')).toBe(true);
    expect(isAuditResourceType('customer_message')).toBe(false);
    expect(isAuditResourceType('__proto__')).toBe(false);
  });
});

describe('SettingsAuditStore (append-only & retention)', () => {
  it('drops no-op writes and enforces SQLite append-only UPDATE trigger', () => {
    const db = makeDb();
    let now = 1_700_000_000_000;
    const store = new SettingsAuditStore(db, () => now);

    const noop = store.record({
      actor: 'owner',
      resourceType: 'persona',
      resourceId: 'default',
      action: 'update',
      before: { name: 'A', temperature: 0.3 },
      after: { name: 'A', temperature: 0.3 },
    });
    expect(noop).toBeNull();
    expect(store.count()).toBe(0);

    const entry: AuditEntry | null = store.record({
      actor: '  Owner Admin  ',
      resourceType: 'persona',
      resourceId: 'default',
      action: 'update',
      before: { name: 'A', temperature: 0.3 },
      after: { name: 'B', temperature: 0.3 },
      summary: 'B',
    });
    expect(entry).not.toBeNull();
    expect(entry?.actor).toBe('Owner Admin');
    expect(entry?.diffs).toEqual([{ field: 'name', from: 'A', to: 'B' }]);
    expect(store.count()).toBe(1);

    expect(() => db.run("UPDATE settings_audit_log SET actor = 'tampered'")).toThrow('append-only');

    now += 1000;
    store.record({
      actor: 'owner',
      resourceType: 'quick_reply',
      resourceId: 'qr_1',
      action: 'create',
      before: null,
      after: { title: 'Thanks' },
      summary: 'Thanks',
    });

    const all = store.list({ limit: 1 });
    expect(all.entries.length).toBe(1);
    expect(all.entries[0]?.resourceType).toBe('quick_reply');
    expect(all.nextCursor).not.toBeNull();

    const page2 = store.list({
      limit: 10,
      beforeCreatedAt: all.nextCursor?.createdAt,
      beforeId: all.nextCursor?.id,
    });
    expect(page2.entries.length).toBe(1);
    expect(page2.entries[0]?.resourceType).toBe('persona');
    expect(page2.nextCursor).toBeNull();

    const filtered = store.list({ resourceType: 'persona', resourceId: 'default' });
    expect(filtered.entries.length).toBe(1);
    if (entry === null) throw new Error('Expected entry to be created');
    expect(filtered.entries[0]?.id).toBe(entry.id);
  });

  it('integrates with retention policy and sweep (#452)', () => {
    expect(RETENTION_TABLES).toContain('settings_audit_log');
    const policy = resolveRetentionPolicy({});
    expect(policy.tables.settings_audit_log.deleteAfterMs).toBe(180 * DAY_MS);
    expect(policy.tables.settings_audit_log.floorMs).toBe(30 * DAY_MS);

    const db = makeDb();
    const now = 1_800_000_000_000;
    const oldStore = new SettingsAuditStore(db, () => now - 200 * DAY_MS);
    oldStore.record({
      actor: 'owner',
      resourceType: 'settings',
      resourceId: 'chatwoot',
      action: 'update',
      before: { enabled: false },
      after: { enabled: true },
    });
    const freshStore = new SettingsAuditStore(db, () => now - 10 * DAY_MS);
    freshStore.record({
      actor: 'owner',
      resourceType: 'settings',
      resourceId: 'chatwoot',
      action: 'update',
      before: { enabled: true },
      after: { enabled: false },
    });

    const dryRun = runRetentionSweep(db, policy, { now, dryRun: true });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.tables.find((t) => t.table === 'settings_audit_log')?.deleted).toBe(1);
    expect(freshStore.count()).toBe(2);

    const report = runRetentionSweep(db, policy, { now });
    expect(report.ok).toBe(true);
    expect(report.tables.find((t) => t.table === 'settings_audit_log')?.deleted).toBe(1);
    expect(freshStore.count()).toBe(1);
  });
});

describe('audit HTTP routes (read-only & append-only surface)', () => {
  it('serves global and per-resource feeds and exposes no POST/PUT/PATCH/DELETE routes', async () => {
    const db = makeDb();
    const store = new SettingsAuditStore(db);
    store.record({
      actor: 'owner',
      resourceType: 'persona',
      resourceId: 'default',
      action: 'update',
      before: { tone: 'formal' },
      after: { tone: 'friendly' },
    });
    store.record({
      actor: 'owner',
      resourceType: 'automation',
      resourceId: 'auto_1',
      action: 'create',
      before: null,
      after: { name: 'VIP Tag' },
    });

    const app = new Hono();
    registerAuditRoutes(app, { auditStore: store });

    const globalRes = await app.request('/api/audit');
    expect(globalRes.status).toBe(200);
    expect(globalRes.headers.get('cache-control')).toBe('no-store');
    expect(readEntries(await readJsonRecord(globalRes)).length).toBe(2);

    const resourceRes = await app.request('/api/audit/resource/persona/default');
    expect(resourceRes.status).toBe(200);
    const resourceEntries = readEntries(await readJsonRecord(resourceRes));
    expect(resourceEntries.length).toBe(1);
    expect(resourceEntries[0]?.resourceType).toBe('persona');
    expect(resourceEntries[0]?.resourceId).toBe('default');

    expect((await app.request('/api/audit?resourceType=bogus')).status).toBe(400);
    expect((await app.request('/api/audit?limit=0')).status).toBe(400);
    expect((await app.request('/api/audit?action=wipe')).status).toBe(400);
    expect((await app.request('/api/audit/resource/bogus/1')).status).toBe(400);

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const rootRes = await app.request('/api/audit', { method });
      const itemRes = await app.request('/api/audit/abc', { method });
      expect([404, 405]).toContain(rootRes.status);
      expect([404, 405]).toContain(itemRes.status);
    }
  });

  it('requires verified owner session when dashboardToken is set in createApiServer', async () => {
    await withTempDir(async (dir) => {
      const memoryStore = new MemoryStore({ dbPath: ':memory:', dataDir: dir });
      try {
        memoryStore.getSettingsAuditStore().record({
          actor: 'owner',
          resourceType: 'persona',
          resourceId: 'default',
          action: 'update',
          before: { name: 'A' },
          after: { name: 'B' },
        });
        const app = createApiServer({
          dashboardToken: 'test-dashboard-token-with-enough-length',
          dataDir: dir,
          memoryStore,
          moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore),
          sse: new SSEBroadcaster(),
        });
        const unauth = await app.request('/api/audit');
        expect(unauth.status).toBe(401);

        const auth = await app.request('/api/audit', {
          headers: { Authorization: 'Bearer test-dashboard-token-with-enough-length' },
        });
        expect(auth.status).toBe(200);
        expect(readEntries(await readJsonRecord(auth)).length).toBe(1);
      } finally {
        memoryStore.close();
      }
    });
  });
});

describe('mutating routes emit unified audit diffs', () => {
  it('emits persona and policy diffs on PUT /api/persona and drops no-op saves', async () => {
    await withTempDir(async (dir) => {
      const memoryStore = new MemoryStore({ dbPath: ':memory:', dataDir: dir });
      try {
        const auditStore = memoryStore.getSettingsAuditStore();
        const agent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient()), memoryStore);
        agent.updateSettings({
          persona: { ...DEFAULT_MODERATOR_PERSONA, name: 'Nova', tone: 'formal' },
          policy: { ...DEFAULT_POLICY_CONFIG, minConfidence: 0.6 },
        });
        const app = new Hono();
        registerPersonaRoutes(app, { moderatorAgent: agent, settingsAudit: auditStore }, alwaysOwnerAuth());

        const first = await app.request('/api/persona', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ persona: { tone: 'friendly' }, policy: { minConfidence: 0.8 } }),
        });
        expect(first.status).toBe(200);
        const entries = auditStore.list().entries;
        expect(entries.some((e) => e.resourceType === 'persona' && e.diffs.some((d) => d.field === 'tone' && d.from === 'formal' && d.to === 'friendly'))).toBe(true);
        expect(entries.some((e) => e.resourceType === 'policy' && e.diffs.some((d) => d.field === 'minConfidence' && d.from === 0.6 && d.to === 0.8))).toBe(true);

        const countBefore = auditStore.count();
        const noop = await app.request('/api/persona', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ persona: { tone: 'friendly' }, policy: { minConfidence: 0.8 } }),
        });
        expect(noop.status).toBe(200);
        expect(auditStore.count()).toBe(countBefore);
      } finally {
        memoryStore.close();
      }
    });
  });

  it('emits create/update/delete diffs for automations and quick replies, dropping no-ops', async () => {
    const db = makeDb();
    const auditStore = new SettingsAuditStore(db);
    const crmStore = new CrmStore(db);
    const idempotency = new IdempotencyReceiptStore(db);
    const memoryStore = new MemoryStore({ dbPath: ':memory:' });
    try {
      const app = new Hono();
      registerCrmRoutes(app, {
        crmStore,
        memoryStore,
        idempotency,
        ownerScope: () => 'owner',
        settingsAudit: auditStore,
      });

      const qrCreate = await app.request('/api/crm/quick-replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Welcome', contentText: 'Hello!', shortcut: '/w' }),
      });
      expect(qrCreate.status).toBe(201);
      const qrId = readNestedId(await readJsonRecord(qrCreate), 'quickReply');

      const qrNoop = await app.request(`/api/crm/quick-replies/${qrId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Welcome' }),
      });
      expect(qrNoop.status).toBe(200);
      expect(auditStore.list({ resourceType: 'quick_reply', resourceId: qrId }).entries.length).toBe(1);

      const qrPatch = await app.request(`/api/crm/quick-replies/${qrId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Welcome Updated' }),
      });
      expect(qrPatch.status).toBe(200);
      expect((await app.request(`/api/crm/quick-replies/${qrId}`, { method: 'DELETE' })).status).toBe(200);

      const qrEntries = auditStore.list({ resourceType: 'quick_reply', resourceId: qrId }).entries;
      expect(qrEntries.map((e) => e.action)).toEqual(['delete', 'update', 'create']);
      expect(qrEntries[1]?.diffs).toEqual([{ field: 'title', from: 'Welcome', to: 'Welcome Updated' }]);

      const autoCreate = await app.request('/api/crm/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Tag VIP',
          enabled: true,
          priority: 10,
          trigger: { type: 'keyword_contains', keywords: ['vip'] },
          actions: [{ type: 'add_tag', tagName: 'vip' }],
        }),
      });
      expect(autoCreate.status).toBe(201);
      const autoId = readNestedId(await readJsonRecord(autoCreate), 'automation');

      const autoNoop = await app.request(`/api/crm/automations/${autoId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Tag VIP', enabled: true }),
      });
      expect(autoNoop.status).toBe(200);
      expect(auditStore.list({ resourceType: 'automation', resourceId: autoId }).entries.length).toBe(1);

      expect((await app.request(`/api/crm/automations/${autoId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })).status).toBe(200);
      expect((await app.request(`/api/crm/automations/${autoId}`, { method: 'DELETE' })).status).toBe(200);

      const autoEntries = auditStore.list({ resourceType: 'automation', resourceId: autoId }).entries;
      expect(autoEntries.map((e) => e.action)).toEqual(['delete', 'update', 'create']);
      expect(autoEntries[1]?.diffs).toEqual([{ field: 'enabled', from: true, to: false }]);
    } finally {
      memoryStore.close();
    }
  });

  it('emits template diffs on POST /api/broadcasts/templates/sync and drops unchanged syncs', async () => {
    await withTempDir(async (dir) => {
      const memoryStore = new MemoryStore({ dbPath: ':memory:', dataDir: dir });
      try {
        const auditStore = memoryStore.getSettingsAuditStore();
        let phase = 0;
        const orchestrator = new BroadcastOrchestrator({
          store: memoryStore.getBroadcastStore(),
          memoryStore,
          composer: new BroadcastComposer({ brandName: 'AuditTest' }),
          templateStore: memoryStore.getMetaTemplateStore(),
          metaClient: {
            sendText: async () => ({ messageId: 'unused' }),
            sendRichMedia: async () => ({ messageId: 'unused' }),
            sendTemplate: async () => ({ messageId: 'unused' }),
            listTemplates: async () => {
              phase += 1;
              return {
                templates: [{
                  name: 'order_update',
                  language: 'en_US',
                  providerStatus: phase === 1 ? 'PENDING' : 'APPROVED',
                  category: 'UTILITY',
                }],
              };
            },
          },
          defaultTransport: 'meta-cloud',
          sleep: async () => {},
        });

        const app = new Hono();
        registerBroadcastRoutes(app, {
          store: memoryStore.getBroadcastStore(),
          orchestrator,
          settingsAudit: auditStore,
        });

        expect((await app.request('/api/broadcasts/templates/sync', { method: 'POST' })).status).toBe(200);
        expect((await app.request('/api/broadcasts/templates/sync', { method: 'POST' })).status).toBe(200);
        expect((await app.request('/api/broadcasts/templates/sync', { method: 'POST' })).status).toBe(200);

        const entries = auditStore.list({ resourceType: 'template', resourceId: 'order_update:en_US' }).entries;
        expect(entries.length).toBe(2);
        expect(entries[0]?.action).toBe('update');
        expect(entries[0]?.diffs).toEqual([
          { field: 'status', from: 'pending', to: 'approved' },
          { field: 'providerStatus', from: 'PENDING', to: 'APPROVED' },
        ]);
        expect(entries[1]?.action).toBe('create');
      } finally {
        memoryStore.close();
      }
    });
  });

  it('emits settings diffs for chatwoot, ceo-settings (excluding ceoPhone), attribution, and sales pipeline', async () => {
    await withTempDir(async (dir) => {
      const db = makeDb();
      const auditStore = new SettingsAuditStore(db);
      const memoryStore = new MemoryStore({ dbPath: ':memory:', dataDir: dir });

      try {
        // Chatwoot settings
        const chatwootStore = new ChatwootStore(db);
        const bridge = new ChatwootBridge({
          store: chatwootStore,
          apiToken: ['cw', 'token', 'test'].join('-'),
          webhookSecret: ['cw', 'secret', 'test'].join('-'),
          fetchImpl: async () => new Response('{}', { status: 200 }),
          lookupImpl: async () => ['93.184.216.34'],
          contactName: () => 'Customer',
          getDelivery: () => undefined,
          setChatMode: () => {},
          expireHeldDrafts: () => [],
          getContactTags: () => [],
          setContactTags: () => {},
          assignConversation: () => ({ ok: true }),
          setConversationStatus: () => ({ ok: true }),
        });
        const chatwootApp = new Hono();
        registerChatwootRoutes(chatwootApp, {
          store: chatwootStore,
          bridge,
          isOwner: () => true,
          settingsAudit: auditStore,
        });
        const cwRes = await chatwootApp.request('/api/integrations/chatwoot/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: true,
            baseUrl: 'https://chatwoot.example.com',
            accountId: 1,
            inboxId: 2,
          }),
        });
        expect(cwRes.status).toBe(200);
        const cwEntries = auditStore.list({ resourceType: 'settings', resourceId: 'chatwoot' }).entries;
        expect(cwEntries.length).toBe(1);
        expect(cwEntries[0]?.diffs.some((d) => d.field === 'enabled' && d.to === true)).toBe(true);

        // CEO settings (ceoPhone must NEVER enter the diff)
        const ceoStore = new CeoExecutiveSettingsStore(dir);
        try {
          const ceoApp = new Hono();
          registerCeoExecutiveSettingsRoutes(ceoApp, () => true, ceoStore, undefined, undefined, auditStore);
          const ceoRes = await ceoApp.request('/api/team-coordinator/v1/executive/ceo-settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ceoPhone: '+201009998877', executionMode: 'direct' }),
          });
          expect(ceoRes.status).toBe(200);
          const ceoEntries = auditStore.list({ resourceType: 'settings', resourceId: 'ceo-settings' }).entries;
          expect(ceoEntries.length).toBe(1);
          expect(JSON.stringify(ceoEntries[0]?.diffs)).not.toContain('201009998877');
          expect(JSON.stringify(ceoEntries[0]?.diffs)).not.toContain('ceoPhone');
          expect(ceoEntries[0]?.diffs).toEqual([{ field: 'executionMode', from: 'approval', to: 'direct' }]);
        } finally {
          ceoStore.close();
        }

        // Attribution settings
        let attrSettings: AttributionSettings = { ...DEFAULT_ATTRIBUTION_SETTINGS };
        const emptyReport: CampaignRevenueReport = {
          campaigns: [],
          unattributed: { conversations: 0, wonConversations: 0 },
          zeroQualifiedCampaigns: [],
        };
        const attrApp = new Hono();
        registerOwnerAttributionReport(attrApp, {
          brandId: 'default',
          read: () => emptyReport,
          settings: {
            read: () => attrSettings,
            save: (next) => { attrSettings = next; return attrSettings; },
            configured: () => ({ meta: false, google: false }),
            pendingByPlatform: () => ({ meta: 0, google: 0 }),
          },
          settingsAudit: auditStore,
        }, () => true);
        const attrRes = await attrApp.request('/api/sales/attribution/default/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentOriginEnabled: true }),
        });
        expect(attrRes.status).toBe(200);
        expect(auditStore.list({ resourceType: 'settings', resourceId: 'attribution:default' }).entries.length).toBe(1);

        // Sales pipeline settings
        const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
        const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
        try {
          const salesApp = new Hono();
          registerSalesRoutes(salesApp, { catalog, pipeline, settingsAudit: auditStore });
          const salesRes = await salesApp.request('/api/brands/default/sales/pipeline/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quoteValidityDays: 14 }),
          });
          expect(salesRes.status).toBe(200);
          const salesEntries = auditStore.list({ resourceType: 'settings', resourceId: 'sales-pipeline:default' }).entries;
          expect(salesEntries.length).toBe(1);
          expect(salesEntries[0]?.diffs.some((d) => d.field === 'quoteValidityDays' && d.to === 14)).toBe(true);
        } finally {
          pipeline.close();
          catalog.close();
        }
      } finally {
        memoryStore.close();
      }
    });
  });

  it('logs and does not throw when emitAuditSafely catches a store error', () => {
    const warnings: string[] = [];
    const brokenStore: AuditRecorder = {
      record: () => { throw new Error('disk full'); },
    };
    const origWarn = console.warn;
    console.warn = (line: string) => warnings.push(line);
    try {
      emitAuditSafely(brokenStore, {
        actor: 'owner',
        resourceType: 'persona',
        resourceId: 'default',
        action: 'update',
        before: { name: 'A' },
        after: { name: 'B' },
      });
    } finally {
      console.warn = origWarn;
    }
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('settings_audit_emit_failed');
  });
});
