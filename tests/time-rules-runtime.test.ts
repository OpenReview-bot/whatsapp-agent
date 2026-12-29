import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { MemoryStore } from '../src/domain/memory-store';
import { timeRuleEffects, timeRuleSnapshots } from '../src/crm/time-rules-runtime';
import { registerTimeRulesRoutes } from '../src/crm/time-rules-routes';
import { TimeRulesStore } from '../src/crm/time-rules-store';
import { runTimeRulesSweep } from '../src/crm/time-rules-sweep';
import { isRecord } from '../src/mcp/records';
import { registerDashboardAuth } from '../src/server/dashboard-auth';

const A = '201000000001@s.whatsapp.net';
const B = '201000000002@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const DAY = 86_400_000;
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

function memory(): MemoryStore {
  const store = new MemoryStore({ dbPath: ':memory:' });
  closers.push(store);
  const say = (id: string, chatId: string, timestamp: number, isFromMe: boolean) =>
    store.addMessage({ id, chatId, sender: isFromMe ? 'me' : chatId, text: 'hi', timestamp, isFromMe, type: 'text' });
  say('a1', A, 1 * DAY, false);
  say('a2', A, 3 * DAY, true);
  say('b1', B, 2 * DAY, true);
  say('g1', GROUP, 2 * DAY, false);
  return store;
}

describe('time rules runtime (#926)', () => {
  it('reads first-seen and last customer message per one-to-one chat, and pages through all of them', () => {
    const store = memory();
    expect(store.listContactActivity()).toEqual([
      { chatId: A, firstSeenAt: 1 * DAY, lastCustomerMessageAt: 1 * DAY },
      { chatId: B, firstSeenAt: 2 * DAY },
    ]);
    expect(store.listContactActivity(A)).toEqual([{ chatId: B, firstSeenAt: 2 * DAY }]);
    const snapshots = [...timeRuleSnapshots({
      listContactActivity: (after, limit) => store.listContactActivity(after, limit),
      deal: (chatId) => (chatId === A ? { stage: 'closing', stageEnteredAt: 5 } : null),
      lastOrderAt: (chatId) => (chatId === B ? 9 : undefined),
    })];
    expect(snapshots).toEqual([
      { chatId: A, firstSeenAt: 1 * DAY, lastCustomerMessageAt: 1 * DAY, dealStage: 'closing', dealStageEnteredAt: 5 },
      { chatId: B, firstSeenAt: 2 * DAY, lastOrderAt: 9 },
    ]);
  });

  it('writes notices, tags and contact stages where the app keeps them', () => {
    const store = memory();
    const rules = new TimeRulesStore({ dbPath: ':memory:' });
    closers.push(rules);
    rules.save('default', { id: 'tr_quiet', name: 'Quiet', enabled: true, condition: { type: 'no_customer_message', days: 7 }, actions: [
      { type: 'notify_owner', title: 'Customer went quiet' }, { type: 'add_tag', tagName: 'quiet' }, { type: 'set_stage', stage: 'archived' },
    ] });
    const effects = timeRuleEffects({
      notices: store.getNoticeStore(),
      addTagToContact: (chatId, tag) => store.getCrmStore().addTagToContact(chatId, tag),
      getDossier: (chatId) => store.getDossier(chatId),
      saveDossier: (dossier) => store.saveDossier(dossier),
    });
    const summary = runTimeRulesSweep({ store: rules, brandId: 'default', effects, now: 10 * DAY,
      snapshots: timeRuleSnapshots({ listContactActivity: (after, limit) => store.listContactActivity(after, limit), deal: () => null, lastOrderAt: () => undefined }) });
    expect(summary).toMatchObject({ fired: 1, failedActions: 0 });
    expect(store.getDossier(A)?.stage).toBe('archived');
    expect(store.getCrmStore().getContactTags(A).map((tag) => tag.name)).toContain('quiet');
    expect(store.getNoticeStore().summary().active).toBe(1);
  });

  it('serves rule create, update, delete and a contact runs list to the owner only', async () => {
    const rules = new TimeRulesStore({ dbPath: ':memory:' });
    closers.push(rules);
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerTimeRulesRoutes(app, { store: rules, brandId: 'default' });
    expect((await app.request('/api/crm/time-rules')).status).toBeGreaterThanOrEqual(401);
    const body = { name: 'Stalled', condition: { type: 'deal_stage_age', stage: 'closing', hours: 48 }, actions: [{ type: 'notify_owner', title: 'Deal stalled' }] };
    const created = await app.request('/api/crm/time-rules', { method: 'POST', headers: owner, body: JSON.stringify(body) });
    expect(created.status).toBe(201);
    const json: unknown = await created.json();
    const rule = isRecord(json) && isRecord(json.rule) ? json.rule : {};
    expect(rule.enabled).toBe(false);
    const id = String(rule.id);
    expect((await app.request(`/api/crm/time-rules/${id}`, { method: 'PUT', headers: owner, body: JSON.stringify({ ...body, enabled: true }) })).status).toBe(200);
    expect(rules.list('default', { enabledOnly: true })).toHaveLength(1);
    expect((await app.request('/api/crm/time-rules', { method: 'POST', headers: owner, body: JSON.stringify({ ...body, actions: [{ type: 'send_text', text: 'hi' }] }) })).status).toBe(400);
    expect((await app.request(`/api/chats/${encodeURIComponent(A)}/time-rule-runs`, { headers: owner })).status).toBe(200);
    expect((await app.request(`/api/crm/time-rules/${id}`, { method: 'DELETE', headers: owner })).status).toBe(200);
    expect((await app.request(`/api/crm/time-rules/${id}`, { method: 'DELETE', headers: owner })).status).toBe(404);
  });
});
