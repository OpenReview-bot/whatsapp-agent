import { afterEach, describe, expect, it } from 'bun:test';
import { validateTimeRule, type TimeRule } from '../src/crm/time-rules';
import { TimeRulesStore } from '../src/crm/time-rules-store';
import { runTimeRulesSweep, type TimeRuleEffects } from '../src/crm/time-rules-sweep';

const BRAND = 'default';
const DAY = 86_400_000;
const CHAT = '201000000926@s.whatsapp.net';
const stores: TimeRulesStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function rule(id: string, raw: Record<string, unknown>): TimeRule {
  const check = validateTimeRule({ name: id, enabled: true, ...raw }, id);
  if (!check.ok) throw new Error(check.error);
  return check.rule;
}

function recorder(failOn?: string) {
  const calls: Array<{ kind: string; origin: string; value: string }> = [];
  const record = (kind: string, value: string, origin: string) => {
    if (kind === failOn) throw new Error('effect failed');
    calls.push({ kind, origin, value });
  };
  const effects: TimeRuleEffects = {
    notifyOwner: ({ title, origin }) => record('notify_owner', title, origin),
    addTag: ({ tagName, origin }) => record('add_tag', tagName, origin),
    setStage: ({ stage, origin }) => record('set_stage', stage, origin),
  };
  return { calls, effects };
}

describe('time rules sweep (#926)', () => {
  it('runs a due rule once per occurrence, with the rule as the origin of each action', () => {
    const store = new TimeRulesStore({ dbPath: ':memory:' });
    stores.push(store);
    store.save(BRAND, rule('quiet', { condition: { type: 'no_customer_message', days: 7 }, actions: [
      { type: 'notify_owner', title: 'Customer went quiet' }, { type: 'add_tag', tagName: 'quiet' }, { type: 'set_stage', stage: 'archived' },
    ] }));
    const { calls, effects } = recorder();
    const snapshots = [{ chatId: CHAT, lastCustomerMessageAt: 0 }];
    expect(runTimeRulesSweep({ store, brandId: BRAND, snapshots, effects, now: 8 * DAY })).toMatchObject({ fired: 1, alreadyFired: 0 });
    expect(calls.map((call) => `${call.kind}:${call.value}:${call.origin}`)).toEqual([
      'notify_owner:Customer went quiet:time_rule:quiet', 'add_tag:quiet:time_rule:quiet', 'set_stage:archived:time_rule:quiet',
    ]);
    expect(runTimeRulesSweep({ store, brandId: BRAND, snapshots, effects, now: 9 * DAY })).toMatchObject({ fired: 0, alreadyFired: 1 });
    expect(calls).toHaveLength(3);
    // A new customer message starts a new occurrence.
    expect(runTimeRulesSweep({ store, brandId: BRAND, snapshots: [{ chatId: CHAT, lastCustomerMessageAt: 10 * DAY }], effects, now: 18 * DAY }).fired).toBe(1);
    expect(store.runsForChat(BRAND, CHAT).map((run) => run.outcome)).toEqual(['done', 'done']);
  });

  it("never lets one rule's actions make another rule fire", () => {
    const store = new TimeRulesStore({ dbPath: ':memory:' });
    stores.push(store);
    store.save(BRAND, rule('stage', { condition: { type: 'deal_stage_age', stage: 'closing', hours: 1 }, actions: [{ type: 'set_stage', stage: 'customer' }, { type: 'add_tag', tagName: 'hot' }] }));
    store.save(BRAND, rule('buyers', { condition: { type: 'no_purchase', days: 30 }, actions: [{ type: 'notify_owner', title: 'No purchase' }] }));
    const { calls, effects } = recorder();
    const snapshot = { chatId: CHAT, dealStage: 'closing' as const, dealStageEnteredAt: 0, lastOrderAt: DAY };
    runTimeRulesSweep({ store, brandId: BRAND, snapshots: [snapshot], effects, now: 2 * DAY });
    runTimeRulesSweep({ store, brandId: BRAND, snapshots: [snapshot], effects, now: 3 * DAY });
    expect(calls.map((call) => call.origin)).toEqual(['time_rule:stage', 'time_rule:stage']);
  });

  it('records a partial run when an action fails, and does nothing for rules that are off', () => {
    const store = new TimeRulesStore({ dbPath: ':memory:' });
    stores.push(store);
    store.save(BRAND, rule('mixed', { condition: { type: 'no_purchase', days: 1 }, actions: [{ type: 'add_tag', tagName: 'cold' }, { type: 'notify_owner', title: 'Cold' }] }));
    store.save(BRAND, { ...rule('off', { condition: { type: 'no_purchase', days: 1 }, actions: [{ type: 'add_tag', tagName: 'never' }] }), enabled: false });
    const { calls, effects } = recorder('add_tag');
    const summary = runTimeRulesSweep({ store, brandId: BRAND, snapshots: [{ chatId: CHAT, firstSeenAt: 0 }], effects, now: 2 * DAY });
    expect(summary).toMatchObject({ fired: 1, failedActions: 1 });
    expect(calls.map((call) => call.value)).toEqual(['Cold']);
    expect(store.runsForChat(BRAND, CHAT)).toMatchObject([{ ruleId: 'mixed', outcome: 'partial', failedActions: ['add_tag'] }]);
  });
});
