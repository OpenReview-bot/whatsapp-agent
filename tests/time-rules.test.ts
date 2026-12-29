import { describe, expect, it } from 'bun:test';
import { MAX_TIME_RULE_ACTIONS, evaluateTimeRule, validateTimeRule, type TimeRule } from '../src/crm/time-rules';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHAT = '201000000926@s.whatsapp.net';

function rule(raw: Record<string, unknown>): TimeRule {
  const check = validateTimeRule({ name: 'Stalled deal', enabled: true, actions: [{ type: 'notify_owner', title: 'Deal stalled' }], ...raw }, 'tr_1');
  if (!check.ok) throw new Error(check.error);
  return check.rule;
}

describe('time-triggered rules (#926)', () => {
  it('fires a deal-stage rule once the deal has sat in that stage long enough, keyed to that stay', () => {
    const stalled = rule({ condition: { type: 'deal_stage_age', stage: 'closing', hours: 48 } });
    const snapshot = { chatId: CHAT, dealStage: 'closing' as const, dealStageEnteredAt: 1_000 };
    expect(evaluateTimeRule(stalled, snapshot, 1_000 + 47 * HOUR).fires).toBe(false);
    const due = evaluateTimeRule(stalled, snapshot, 1_000 + 48 * HOUR);
    expect(due).toEqual({ fires: true, key: `tr_1:${CHAT}:1000`, since: 1_000 });
    // The same stay keeps the same key, so a ledger fires it once; a new stay gets a new key.
    expect(evaluateTimeRule(stalled, snapshot, 1_000 + 96 * HOUR)).toMatchObject({ key: `tr_1:${CHAT}:1000` });
    expect(evaluateTimeRule(stalled, { ...snapshot, dealStageEnteredAt: 9_000 }, 9_000 + 48 * HOUR)).toMatchObject({ key: `tr_1:${CHAT}:9000` });
    expect(evaluateTimeRule(stalled, { ...snapshot, dealStage: 'post_sale' }, 1_000 + 96 * HOUR).fires).toBe(false);
  });

  it('fires quiet-customer and no-purchase rules from their own anchors, and never without one', () => {
    const quiet = rule({ condition: { type: 'no_customer_message', days: 7 } });
    expect(evaluateTimeRule(quiet, { chatId: CHAT, lastCustomerMessageAt: 0 }, 7 * DAY).fires).toBe(true);
    expect(evaluateTimeRule(quiet, { chatId: CHAT }, 70 * DAY).fires).toBe(false);

    const noPurchase = rule({ condition: { type: 'no_purchase', days: 30 } });
    expect(evaluateTimeRule(noPurchase, { chatId: CHAT, firstSeenAt: 0 }, 30 * DAY)).toMatchObject({ fires: true, since: 0 });
    expect(evaluateTimeRule(noPurchase, { chatId: CHAT, firstSeenAt: 0, lastOrderAt: 20 * DAY }, 30 * DAY).fires).toBe(false);
    expect(evaluateTimeRule(noPurchase, { chatId: CHAT, lastOrderAt: 40 * DAY }, 30 * DAY).fires).toBe(false);
  });

  it('never fires a rule that is off; rules are saved off unless turned on', () => {
    const off = validateTimeRule({ name: 'Quiet', condition: { type: 'no_customer_message', days: 1 }, actions: [{ type: 'add_tag', tagName: 'quiet' }] }, 'tr_2');
    expect(off.ok && off.rule.enabled).toBe(false);
    if (off.ok) expect(evaluateTimeRule(off.rule, { chatId: CHAT, lastCustomerMessageAt: 0 }, 10 * DAY).fires).toBe(false);
  });

  it('refuses any action that would message a customer, and more than five actions', () => {
    for (const type of ['send_text', 'send_quick_reply', 'send_interactive', 'send_poll', 'send_template', 'fire_webhook']) {
      const check = validateTimeRule({ name: 'x', condition: { type: 'no_purchase', days: 3 }, actions: [{ type, text: 'hi' }] }, 'tr_3');
      expect(check).toMatchObject({ ok: false, error: expect.stringContaining('cannot message customers') });
    }
    const many = Array.from({ length: MAX_TIME_RULE_ACTIONS + 1 }, () => ({ type: 'add_tag', tagName: 'a' }));
    expect(validateTimeRule({ name: 'x', condition: { type: 'no_purchase', days: 3 }, actions: many }, 'tr_4').ok).toBe(false);
  });

  it('checks conditions and action values', () => {
    const base = { name: 'x', actions: [{ type: 'set_stage', stage: 'customer' }] };
    expect(validateTimeRule({ ...base, condition: { type: 'deal_stage_age', stage: 'closing', hours: 0 } }, 'a').ok).toBe(false);
    expect(validateTimeRule({ ...base, condition: { type: 'deal_stage_age', stage: 'nowhere', hours: 5 } }, 'a').ok).toBe(false);
    expect(validateTimeRule({ ...base, condition: { type: 'no_purchase', days: 1.5 } }, 'a').ok).toBe(false);
    expect(validateTimeRule({ ...base, condition: { type: 'on_birthday' } }, 'a').ok).toBe(false);
    expect(validateTimeRule({ name: 'x', condition: { type: 'no_purchase', days: 3 }, actions: [{ type: 'set_stage', stage: 'royalty' }] }, 'a').ok).toBe(false);
    expect(validateTimeRule({ ...base, condition: { type: 'no_purchase', days: 3 } }, 'a').ok).toBe(true);
  });
});
