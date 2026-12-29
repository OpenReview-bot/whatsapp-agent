import { afterEach, describe, expect, it } from 'bun:test';
import { MAX_TIME_RULES, TimeRulesStore } from '../src/crm/time-rules-store';
import { validateTimeRule, type TimeRule } from '../src/crm/time-rules';

const BRAND = 'default';
const CHAT = '201000000926@s.whatsapp.net';
const stores: TimeRulesStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const fresh = () => { const store = new TimeRulesStore({ dbPath: ':memory:' }); stores.push(store); return store; };

function rule(id: string, enabled = true): TimeRule {
  const check = validateTimeRule({ name: `Rule ${id}`, enabled, condition: { type: 'no_customer_message', days: 3 }, actions: [{ type: 'add_tag', tagName: 'quiet' }] }, id);
  if (!check.ok) throw new Error(check.error);
  return check.rule;
}

describe('time rules store (#926)', () => {
  it('saves, lists, updates and removes rules per brand, enabled ones on request', () => {
    const store = fresh();
    store.save(BRAND, rule('tr_a', false));
    store.save(BRAND, rule('tr_b'));
    expect(store.list(BRAND).map((item) => item.id)).toEqual(['tr_a', 'tr_b']);
    expect(store.list(BRAND, { enabledOnly: true }).map((item) => item.id)).toEqual(['tr_b']);
    store.save(BRAND, { ...rule('tr_a'), name: 'Renamed' });
    expect(store.list(BRAND, { enabledOnly: true }).map((item) => item.name)).toEqual(['Renamed', 'Rule tr_b']);
    expect(store.list('other')).toEqual([]);
    expect(store.remove(BRAND, 'tr_a')).toBe(true);
    expect(store.remove(BRAND, 'tr_a')).toBe(false);
  });

  it('refuses a rule that fails validation and more than the brand limit', () => {
    const store = fresh();
    expect(() => store.save(BRAND, { ...rule('tr_x'), actions: [] })).toThrow();
    for (let index = 0; index < MAX_TIME_RULES; index += 1) store.save(BRAND, rule(`tr_${index}`));
    expect(() => store.save(BRAND, rule('tr_over'))).toThrow(/at most/);
    expect(() => store.save(BRAND, { ...rule('tr_0'), name: 'Still editable' })).not.toThrow();
  });

  it('claims a firing key once, and records how the run ended', () => {
    const store = fresh();
    const run = { key: `tr_b:${CHAT}:1000`, ruleId: 'tr_b', chatId: CHAT, actions: rule('tr_b').actions };
    expect(store.claimRun(BRAND, run, 5_000)).toBe(true);
    expect(store.claimRun(BRAND, run, 6_000)).toBe(false);
    store.finishRun(run.key, 'partial', ['add_tag']);
    expect(store.runsForChat(BRAND, CHAT)).toEqual([{ ...run, actions: [{ type: 'add_tag', tagName: 'quiet' }], firedAt: 5_000, outcome: 'partial', failedActions: ['add_tag'] }]);
  });
});
