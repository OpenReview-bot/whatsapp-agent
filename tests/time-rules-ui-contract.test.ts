import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { registerTimeRulesRoutes } from '../src/crm/time-rules-routes';
import { TimeRulesStore } from '../src/crm/time-rules-store';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { timeRulesApi } from '../ui/src/api/time-rules';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');

const originalFetch = globalThis.fetch;
const stores: TimeRulesStore[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const store of stores.splice(0)) store.close();
});
const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

describe('cockpit time rules client (#926)', () => {
  it('saves a rule off, turns it on, and deletes it through the real routes', async () => {
    const store = new TimeRulesStore({ dbPath: ':memory:' });
    stores.push(store);
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerTimeRulesRoutes(app, { store, brandId: 'default' });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${OWNER_TOKEN}`);
      return app.request(requestUrl(input), { ...init, headers });
    };

    const rule = await timeRulesApi.create({
      name: 'Quiet customers', enabled: false,
      condition: { type: 'no_customer_message', days: 7 }, actions: [{ type: 'notify_owner', title: 'Check in with them' }],
    });
    expect(rule).toMatchObject({ enabled: false, condition: { type: 'no_customer_message', days: 7 } });
    const stageRule = await timeRulesApi.create({
      name: 'Stuck at closing', enabled: true,
      condition: { type: 'deal_stage_age', stage: 'closing', hours: 48 }, actions: [{ type: 'set_stage', stage: 'negotiation' }, { type: 'add_tag', tagName: 'stuck' }],
    });
    expect(stageRule.actions).toHaveLength(2);

    const on = await timeRulesApi.setEnabled(rule, true);
    expect(on).toMatchObject({ id: rule.id, enabled: true, name: 'Quiet customers' });
    const listed = await timeRulesApi.list();
    expect(listed.rules.map((item) => [item.name, item.enabled])).toEqual(expect.arrayContaining([['Quiet customers', true], ['Stuck at closing', true]]));
    expect(listed.maxRules).toBeGreaterThan(0);

    expect(await timeRulesApi.remove(rule.id)).toBe(true);
    expect((await timeRulesApi.list()).rules.map((item) => item.id)).toEqual([stageRule.id]);
    const refused = await timeRulesApi.remove(rule.id).then(() => 'deleted', (error: unknown) => (error instanceof Error ? 'refused' : 'unknown'));
    expect(refused).toBe('refused');
  });
});
