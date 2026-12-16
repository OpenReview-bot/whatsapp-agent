import { describe, expect, it } from 'bun:test';
import { checksHoldReply, checkFindings, parseDecisionChecks } from '../src/ai/decision-checks';

// #322: the model states its checks before the reply, code reads them, and a stated conflict or risk is a
// reason to hold the reply rather than send it.

describe('parsing the model checks (#322)', () => {
  it('reads the shape the prompt asks for', () => {
    const checks = parseDecisionChecks({
      customer_need: 'wants the Gold package price and a discount',
      applicable_rule_ids: ['r-discount-cap', 'r-no-invented-prices'],
      hard_rule_conflict: 'customer asks 30%; r-discount-cap allows 10%',
      facts_used: [{ fact: 'Gold is 5000 EGP', source: 'catalog:PKG-GOLD' }],
      commercial_claims: ['5000 EGP', '10%'],
      risk: 'customer is pressing for a bigger discount'
    });
    expect(checks).toMatchObject({
      customerNeed: 'wants the Gold package price and a discount',
      applicableRuleIds: ['r-discount-cap', 'r-no-invented-prices'],
      hardRuleConflict: 'customer asks 30%; r-discount-cap allows 10%',
      factsUsed: [{ fact: 'Gold is 5000 EGP', source: 'catalog:PKG-GOLD' }],
      commercialClaims: ['5000 EGP', '10%'],
      risk: 'customer is pressing for a bigger discount'
    });
  });

  it('reports nothing for a model that stated no checks at all', () => {
    expect(parseDecisionChecks(undefined)).toBeUndefined();
    expect(parseDecisionChecks({})).toBeUndefined();
    expect(parseDecisionChecks('nope')).toBeUndefined();
    expect(parseDecisionChecks({ customer_need: '   ' })).toBeUndefined();
  });

  it('drops what it cannot use instead of failing the turn', () => {
    const checks = parseDecisionChecks({
      customer_need: 42,
      applicable_rule_ids: ['r-1', '', 7, 'r-2'],
      facts_used: [{ fact: 'no source' }, { source: 'nowhere' }, 'plain string', { fact: 'priced', source: 'catalog:X' }],
      commercial_claims: '5000 EGP'
    });
    expect(checks?.customerNeed).toBeUndefined();
    expect(checks?.applicableRuleIds).toEqual(['r-1', 'r-2']);
    expect(checks?.commercialClaims).toEqual([]);
    expect(checks?.factsUsed).toEqual([
      { fact: 'no source', source: '' },
      { fact: 'priced', source: 'catalog:X' }
    ]);
  });

  it('bounds long lists and long text', () => {
    const checks = parseDecisionChecks({
      customer_need: 'x'.repeat(1000),
      applicable_rule_ids: Array.from({ length: 40 }, (_, index) => `r-${index}`)
    });
    expect(checks?.customerNeed?.length).toBe(300);
    expect(checks?.applicableRuleIds).toHaveLength(12);
  });
});

describe('what the checks say about sending (#322)', () => {
  it('holds a reply the model itself says breaks a rule', () => {
    const checks = parseDecisionChecks({ hard_rule_conflict: 'customer asks 30%; the cap is 10%' });
    expect(checksHoldReply(checks)).toBe(true);
    expect(checkFindings(checks)).toEqual([{ kind: 'rule_conflict', detail: 'customer asks 30%; the cap is 10%' }]);
  });

  it('holds a reply the model itself flags as risky', () => {
    expect(checksHoldReply(parseDecisionChecks({ risk: 'promising a delivery date we do not control' }))).toBe(true);
  });

  it('does not hold a reply for a sourced fact or a clean set of checks', () => {
    const clean = parseDecisionChecks({
      customer_need: 'asks the price',
      facts_used: [{ fact: 'Gold is 5000 EGP', source: 'catalog:PKG-GOLD' }],
      commercial_claims: ['5000 EGP']
    });
    expect(checksHoldReply(clean)).toBe(false);
    expect(checkFindings(clean)).toEqual([]);
  });

  it('reports an unsourced fact without holding the reply on its own', () => {
    const checks = parseDecisionChecks({ facts_used: [{ fact: 'delivery is two days', source: ' ' }] });
    expect(checkFindings(checks)).toEqual([{ kind: 'unsourced_fact', detail: 'delivery is two days' }]);
    expect(checksHoldReply(checks)).toBe(false);
  });

  it('holds nothing when the model stated no checks', () => {
    expect(checksHoldReply(undefined)).toBe(false);
    expect(checkFindings(undefined)).toEqual([]);
  });
});
