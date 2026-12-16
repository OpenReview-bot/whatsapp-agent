import { describe, expect, it } from 'bun:test';
import { injectedRules, parseConditionalRule, selectRules, type ConditionalRule } from '../src/domain/conditional-rules';

// #321: a rule says when it applies, so a turn injects only the rules that bear on it and the decision can
// report which it considered and which it injected.

const rule = (value: unknown): ConditionalRule => {
  const parsed = parseConditionalRule(value);
  if (!parsed) throw new Error('Expected a usable rule');
  return parsed;
};

const RULES: ConditionalRule[] = [
  rule({ id: 'r-core', action: 'لا تخترع أسعاراً أو سياسات', condition: { always: true } }),
  rule({ id: 'r-discount', action: 'أقصى خصم 10%', condition: { keywords: ['خصم', 'discount'], intents: ['financial_transaction'] } }),
  rule({ id: 'r-refund', action: 'الاسترجاع خلال 14 يوم', condition: { keywords: ['استرجاع', 'refund'] } }),
  rule({ id: 'r-delivery', action: 'الشحن يومين', condition: { keywords: ['شحن', 'توصيل'] } })
];

describe('typed conditional rules (#321)', () => {
  it('reads a rule with an id, an action and a condition', () => {
    expect(rule({ id: 'r-1', action: 'something', condition: { keywords: ['سعر'] }, template: 'النص المعتمد' })).toEqual({
      id: 'r-1', action: 'something', condition: { always: false, intents: undefined, keywords: ['سعر'] }, template: 'النص المعتمد'
    });
  });

  it('drops a rule that could only ever match everything or nothing', () => {
    expect(parseConditionalRule({ id: 'r-1', action: 'x', condition: {} })).toBeUndefined();
    expect(parseConditionalRule({ id: 'r-1', action: 'x', condition: { keywords: [] } })).toBeUndefined();
    expect(parseConditionalRule({ id: '', action: 'x', condition: { always: true } })).toBeUndefined();
    expect(parseConditionalRule({ id: 'r-1', action: '', condition: { always: true } })).toBeUndefined();
    expect(parseConditionalRule({ id: 'r-1', action: 'x' })).toBeUndefined();
    expect(parseConditionalRule('not a rule')).toBeUndefined();
  });

  it('injects the always-on core on every turn, including a greeting', () => {
    const selection = selectRules(RULES, { text: 'السلام عليكم' });
    expect(selection.injected).toEqual(['r-core']);
    expect(selection.considered).toEqual(['r-core', 'r-discount', 'r-refund', 'r-delivery']);
  });

  it('injects the rules whose keywords appear in the customer message', () => {
    expect(selectRules(RULES, { text: 'عايز أعرف الشحن بكام' }).injected).toEqual(['r-core', 'r-delivery']);
    expect(selectRules(RULES, { text: 'ينفع استرجاع؟' }).injected).toEqual(['r-core', 'r-refund']);
  });

  it('injects a rule whose intent matches even when no keyword does', () => {
    expect(selectRules(RULES, { text: 'هحول الفلوس', intent: 'financial_transaction' }).injected).toEqual(['r-core', 'r-discount']);
  });

  it('matches case-insensitively and in the customer’s own script', () => {
    expect(selectRules(RULES, { text: 'Do you have a DISCOUNT?' }).injected).toContain('r-discount');
  });

  it('keeps declaration order so the prompt reads the same way every turn', () => {
    const selection = selectRules(RULES, { text: 'الشحن والاسترجاع والخصم' });
    expect(selection.injected).toEqual(['r-core', 'r-discount', 'r-refund', 'r-delivery']);
    expect(injectedRules(RULES, selection).map((entry) => entry.id)).toEqual(selection.injected);
  });

  it('injects nothing conditional for an unrelated message', () => {
    expect(selectRules(RULES, { text: 'صباح الخير يا فندم' }).injected).toEqual(['r-core']);
  });
});
