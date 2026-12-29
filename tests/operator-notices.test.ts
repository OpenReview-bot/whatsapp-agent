import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import {
  NoticeStore,
  containsPhoneLikeSequence,
  noticeKey,
  raiseWebhookNotice,
  resolveWebhookNotice,
} from '../src/observability/notices';
import { registerNoticeRoutes } from '../src/server/notice-routes';
import { noticeTools } from '../src/mcp/tools/notices';
import type { McpToolContext, McpToolDefinition } from '../src/mcp/tool-registry';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { isRecord } from '../src/domain/sqlite-values';

function unreadOf(payload: unknown): number {
  if (!isRecord(payload) || typeof payload.unreadCount !== 'number') throw new Error('no unreadCount');
  return payload.unreadCount;
}

function toolNamed(name: string): McpToolDefinition {
  const tool = noticeTools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const DAY = 86_400_000;

function makeStore(): NoticeStore {
  return new NoticeStore(new Database(':memory:'));
}

function raiseDraft(store: NoticeStore, overrides: Record<string, unknown> = {}) {
  return store.raise({
    key: noticeKey('held-drafts-aging', 'count-3', '2026-12-27'),
    kind: 'held-drafts-aging',
    severity: 'warning',
    title: '3 held drafts are aging',
    body: 'Oldest held draft is over 4 hours old.',
    responsible: 'owner',
    subscribers: ['ops-lead'],
    now: T0,
    ...overrides,
  });
}

describe('#925 operator notice center', () => {
  test('same condition+date is born once; changed condition is a new notice', () => {
    const store = makeStore();
    const first = raiseDraft(store);
    const again = raiseDraft(store, { now: T0 + 60_000 });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.notice.id).toBe(first.notice.id);
    expect(store.listForPerson('owner', { now: T0 })).toHaveLength(1);

    const changed = raiseDraft(store, {
      key: noticeKey('held-drafts-aging', 'count-5', '2026-12-27'),
      title: '5 held drafts are aging',
    });
    expect(changed.created).toBe(true);
    expect(store.listForPerson('owner', { now: T0 })).toHaveLength(2);

    const nextDay = raiseDraft(store, {
      key: noticeKey('held-drafts-aging', 'count-3', '2026-12-28'),
      now: T0 + DAY,
    });
    expect(nextDay.created).toBe(true);
  });

  test('read state is per person and re-raise never resets it', () => {
    const store = makeStore();
    const { notice } = raiseDraft(store);
    expect(store.unreadCount('owner', T0)).toBe(1);
    expect(store.unreadCount('ops-lead', T0)).toBe(1);
    expect(store.markRead('owner', notice.id, T0 + 1)).toBe(true);
    expect(store.unreadCount('owner', T0)).toBe(0);
    expect(store.unreadCount('ops-lead', T0)).toBe(1);
    // Idempotent, and a stranger cannot mark someone else's notice read.
    expect(store.markRead('owner', notice.id, T0 + 2)).toBe(true);
    expect(store.markRead('stranger', notice.id, T0 + 2)).toBe(false);
    raiseDraft(store, { now: T0 + 3 });
    expect(store.unreadCount('owner', T0)).toBe(0);
    const mine = store.listForPerson('owner', { now: T0 });
    expect(mine[0]?.readAt).toBe(T0 + 1);
    expect(store.listForPerson('stranger', { now: T0 })).toHaveLength(0);
  });

  test('routing dedupes responsible+subscribers and defaults to owner', () => {
    const store = makeStore();
    const { notice } = store.raise({
      key: 'budget:incident:2026-12-27', kind: 'budget', title: 'Budget incident',
      responsible: 'owner', subscribers: ['owner', 'ops-lead', 'ops-lead'], now: T0,
    });
    expect(notice.recipients).toEqual([
      { personId: 'owner', role: 'responsible', readAt: null },
      { personId: 'ops-lead', role: 'subscriber', readAt: null },
    ]);
    const fallback = store.raise({ key: 'sla:x:2026-12-27', kind: 'sla', title: 'SLA breach', now: T0 });
    expect(fallback.notice.recipients).toEqual([{ personId: 'owner', role: 'responsible', readAt: null }]);
    // A later raise of the same key can widen routing without duplicating.
    const widened = store.raise({
      key: 'sla:x:2026-12-27', kind: 'sla', title: 'SLA breach', subscribers: ['night-shift'], now: T0 + 1,
    });
    expect(widened.created).toBe(false);
    expect(store.unreadCount('night-shift', T0)).toBe(1);
  });

  test('notices refuse phone-like text and oversized fields', () => {
    const store = makeStore();
    expect(containsPhoneLikeSequence('call +20 100 123 4567 now')).toBe(true);
    expect(containsPhoneLikeSequence('on 2026-12-27, 3 drafts, 1,000 EGP')).toBe(false);
    expect(() => raiseDraft(store, { body: 'Customer 01001234567 is waiting' })).toThrow(/phone/i);
    expect(() => raiseDraft(store, { title: 'x'.repeat(161) })).toThrow(/title/i);
    expect(() => raiseDraft(store, { responsible: 'bad person!' })).toThrow(/person/i);
    expect(() => raiseDraft(store, { key: '' })).toThrow(/key/i);
    expect(store.listForPerson('owner', { now: T0 })).toHaveLength(0);
  });

  test('resolve and expiry remove notices from the inbox; sweep prunes old rows', () => {
    const store = makeStore();
    const { notice } = raiseDraft(store, { expiresAt: T0 + DAY });
    expect(store.resolveByKey(notice.key, T0 + 10)).toBe(true);
    expect(store.resolveByKey(notice.key, T0 + 11)).toBe(false);
    expect(store.listForPerson('owner', { now: T0 + 12 })).toHaveLength(0);
    // Born-once survives resolution: same key never re-notifies.
    expect(raiseDraft(store, { now: T0 + 13 }).created).toBe(false);
    expect(store.listForPerson('owner', { now: T0 + 13 })).toHaveLength(0);

    const expiring = store.raise({
      key: 'budget:y:2026-12-27', kind: 'budget', title: 'Soon gone', expiresAt: T0 + 100, now: T0,
    });
    expect(expiring.created).toBe(true);
    expect(store.unreadCount('owner', T0 + 101)).toBe(0);
    const swept = store.sweep(T0 + 40 * DAY);
    expect(swept.pruned).toBe(2);
    expect(store.summary(T0 + 40 * DAY).active).toBe(0);
  });

  test('sweep is throttled', () => {
    const store = makeStore();
    expect(store.sweepIfDue(T0)).not.toBeNull();
    expect(store.sweepIfDue(T0 + 60_000)).toBeNull();
    expect(store.sweepIfDue(T0 + 10 * 60_000)).not.toBeNull();
  });

  test('mark-all-read only touches the caller', () => {
    const store = makeStore();
    raiseDraft(store);
    store.raise({ key: 'sla:z:2026-12-27', kind: 'sla', title: 'SLA', responsible: 'owner', subscribers: ['ops-lead'], now: T0 });
    expect(store.markAllRead('owner', T0 + 1)).toBe(2);
    expect(store.unreadCount('owner', T0)).toBe(0);
    expect(store.unreadCount('ops-lead', T0)).toBe(2);
  });

  test('webhook producer raises a metadata-only notice and resolves it', () => {
    const store = makeStore();
    const alert = { id: 'a1', endpointId: 'ep-1', kind: 'dead-letter', message: 'POST https://x failed', createdAt: T0 };
    expect(raiseWebhookNotice(store, alert).created).toBe(true);
    expect(raiseWebhookNotice(store, alert).created).toBe(false);
    const listed = store.listForPerson('owner', { now: T0 });
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('https://x');
    expect(resolveWebhookNotice(store, alert, T0 + 5)).toBe(true);
    expect(store.unreadCount('owner', T0 + 6)).toBe(0);
  });
});

function makeApp() {
  const store = makeStore();
  const app = new Hono();
  registerNoticeRoutes(app, { notices: store });
  return { app, store };
}

describe('#925 notice routes', () => {

  test('list, mark read and read-all round-trip per person', async () => {
    const { app, store } = makeApp();
    const { notice } = raiseDraft(store, { now: Date.now() });
    const list = await app.request('/api/notices?personId=owner');
    expect(list.status).toBe(200);
    const payload: unknown = await list.json();
    expect(unreadOf(payload)).toBe(1);
    if (!isRecord(payload) || !Array.isArray(payload.notices)) throw new Error('no notices');
    const first: unknown = payload.notices[0];
    expect(isRecord(first) ? first.id : undefined).toBe(notice.id);

    const read = await app.request(`/api/notices/${notice.id}/read`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personId: 'owner' }),
    });
    expect(read.status).toBe(200);
    expect(unreadOf(await (await app.request('/api/notices?personId=owner')).json())).toBe(0);
    expect(unreadOf(await (await app.request('/api/notices?personId=ops-lead')).json())).toBe(1);

    const all = await app.request('/api/notices/read-all', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personId: 'ops-lead' }),
    });
    expect(all.status).toBe(200);
    expect(unreadOf(await (await app.request('/api/notices?personId=ops-lead')).json())).toBe(0);
  });

  test('raise route validates and rejects phone-like bodies', async () => {
    const { app } = makeApp();
    const ok = await app.request('/api/notices', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sla:a:2026-12-27', kind: 'sla', title: 'SLA breach', responsible: 'owner' }),
    });
    expect(ok.status).toBe(201);
    const dupe = await app.request('/api/notices', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sla:a:2026-12-27', kind: 'sla', title: 'SLA breach', responsible: 'owner' }),
    });
    expect(dupe.status).toBe(200);
    const bad = await app.request('/api/notices', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sla:b:2026-12-27', kind: 'sla', title: 'Call 01001234567' }),
    });
    expect(bad.status).toBe(400);
    const missing = await app.request('/api/notices/nope/read', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(missing.status).toBe(404);
  });
});

describe('#925 notice MCP tools', () => {
  test('raise, list and mark-read tools share the store', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const ctx: McpToolContext = {
      memoryStore: memory,
      whatsappClient: { getState: () => ({ state: 'disconnected', updatedAt: 0 }) },
      moderatorAgent: new ModeratorAgent(
        llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('not used'); } }),
        memory,
      ),
      getDelivery: () => { throw new Error('not used'); },
    };
    const raise = toolNamed('whatsapp_raise_notice');
    const list = toolNamed('whatsapp_list_notices');
    const mark = toolNamed('whatsapp_mark_notice_read');
    const raised: unknown = await raise.handler(
      { key: 'sla:mcp:2026-12-27', kind: 'sla', title: 'SLA breach', responsible: 'owner' }, ctx,
    );
    if (!isRecord(raised) || !isRecord(raised.notice) || typeof raised.notice.id !== 'string') {
      throw new Error('raise did not return a notice');
    }
    expect(raised.created).toBe(true);
    expect(unreadOf(await list.handler({ personId: 'owner' }, ctx))).toBe(1);
    await mark.handler({ personId: 'owner', id: raised.notice.id }, ctx);
    expect(unreadOf(await list.handler({ personId: 'owner' }, ctx))).toBe(0);
    let refusal: unknown;
    try {
      await raise.handler({ key: 'sla:bad:2026-12-27', kind: 'sla', title: 'Call 01001234567' }, ctx);
    } catch (error) {
      refusal = error;
    }
    expect(refusal instanceof Error ? refusal.message : '').toMatch(/phone/i);
  });
});
