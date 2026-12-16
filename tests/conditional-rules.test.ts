import { describe, expect, it } from 'bun:test';
import {
  formatRuleBlock,
  injectedRules,
  parseConditionalRule,
  ruleTrace,
  rulesFromEnforcedRules,
  selectRules,
  type ConditionalRule
} from '../src/domain/conditional-rules';
import { DualMemoryManager } from '../src/domain/learning-memory';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

describe('migration adapter for existing enforced rules (#321)', () => {
  it('turns each enforced rule into an always-on rule with a stable id', () => {
    expect(rulesFromEnforcedRules(['first', 'second'])).toEqual([
      { id: 'wb-1', action: 'first', condition: { always: true } },
      { id: 'wb-2', action: 'second', condition: { always: true } }
    ]);
  });

  it('keeps the rule text verbatim so the block stays byte-identical', () => {
    expect(rulesFromEnforcedRules(['  spaced  '])[0]?.action).toBe('  spaced  ');
  });

  it('produces exactly the block the workbook produced before the change', () => {
    for (const ruleSet of [[], ['one rule'], ['one', 'two', 'three', 'four', 'five']]) {
      const storageDir = join(mkdtempSync(join(tmpdir(), 't-adapter-')), 'l');
      const manager = new DualMemoryManager({ storageDir, persistSqlite: false });
      for (const enforced of ruleSet) manager.addEnforcedRule(enforced);
      const typed = rulesFromEnforcedRules(manager.getWorkbook().enforcedRules);
      const selection = selectRules(typed, { text: 'أي رسالة' });
      expect(formatRuleBlock(typed, selection)).toBe(manager.getEnforcedRulesForPrompt());
    }
  });

  it('renders nothing when no rule is injected', () => {
    const typed = rulesFromEnforcedRules([]);
    expect(formatRuleBlock(typed, selectRules(typed, { text: 'x' }))).toBe('');
  });

  it('hands the decision its own copy of the trace', () => {
    const selection = selectRules(RULES, { text: 'الشحن' });
    const trace = ruleTrace(selection);
    trace.rulesInjected.push('mutated');
    expect(selection.injected).not.toContain('mutated');
    expect(trace.rulesConsidered).toEqual(selection.considered);
  });
});
