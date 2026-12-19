import { describe, expect, it } from 'bun:test';
import {
  formatRuleBlock,
  formatTemplateBlock,
  injectedRules,
  parseConditionalRule,
  parseRuleText,
  ruleTrace,
  rulesFromEnforcedRules,
  selectRules,
  templateSlots,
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

describe('a condition written at the front of a stored rule (#321)', () => {
  it('reads keywords from the marker', () => {
    const parsed = parseRuleText('[when: استرجاع, refund] لا تذكر مدة الاسترجاع قبل مراجعة السياسة', 'wb-1');
    expect(parsed.condition).toEqual({ always: false, keywords: ['استرجاع', 'refund'] });
    expect(parsed.action).toBe('لا تذكر مدة الاسترجاع قبل مراجعة السياسة');
  });

  it('reads an intent from the marker, and both together', () => {
    expect(parseRuleText('[when: intent=financial_transaction] لا تطلب تحويل', 'wb-2').condition).toEqual({
      always: false,
      intents: ['financial_transaction']
    });
    expect(parseRuleText('[when: intent=Financial_Transaction, خصم] نص', 'wb-3').condition).toEqual({
      always: false,
      intents: ['financial_transaction'],
      keywords: ['خصم']
    });
  });

  it('keeps a rule with no marker exactly as it was, always on', () => {
    const plain = parseRuleText('لا تخترع أسعاراً', 'wb-4');
    expect(plain).toEqual({ id: 'wb-4', action: 'لا تخترع أسعاراً', condition: { always: true } });
  });

  it('treats an unreadable marker as an always-on rule, so a typo never hides a rule', () => {
    expect(parseRuleText('[when: ] نص القاعدة', 'wb-5')).toEqual({
      id: 'wb-5', action: '[when: ] نص القاعدة', condition: { always: true }
    });
    expect(parseRuleText('[when: ,] نص', 'wb-6').condition).toEqual({ always: true });
    expect(parseRuleText('[when: always] نص', 'wb-7')).toEqual({
      id: 'wb-7', action: 'نص', condition: { always: true }
    });
  });

  it('injects a conditional stored rule only for a turn it bears on', () => {
    const rules = rulesFromEnforcedRules([
      '[when: استرجاع] لا تذكر مدة الاسترجاع',
      '[when: intent=financial_transaction] لا تطلب تحويل قبل التأكيد'
    ]);
    expect(selectRules(rules, { text: 'عايز استرجاع' }).injected).toEqual(['wb-1']);
    expect(selectRules(rules, { text: 'هحول الفلوس', intent: 'financial_transaction' }).injected).toEqual(['wb-2']);
    expect(selectRules(rules, { text: 'صباح الخير' }).injected).toEqual([]);
  });
});

describe('the rule block a conditional workbook produces (#321)', () => {
  it('names each rule by its id once the workbook has a condition', () => {
    const rules = rulesFromEnforcedRules(['[when: استرجاع] لا تذكر مدة الاسترجاع', 'لا تخترع أسعاراً']);
    const block = formatRuleBlock(rules, selectRules(rules, { text: 'عايز استرجاع' }));
    expect(block).toContain('1. (wb-1) لا تذكر مدة الاسترجاع');
    expect(block).toContain('2. (wb-2) لا تخترع أسعاراً');
  });

  it('leaves a workbook of always-on rules exactly as it was, with no ids', () => {
    const rules = rulesFromEnforcedRules(['rule one', 'rule two']);
    const block = formatRuleBlock(rules, selectRules(rules, { text: 'anything' }));
    expect(block).toBe('🛡️ [Enforced Execution Rules]:\n1. rule one\n2. rule two');
  });
});

describe('owner-approved wording for a sensitive moment (#321)', () => {
  it('reads a [template] rule and keeps its wording', () => {
    const parsed = parseRuleText('[when: استرجاع] [template] الاسترجاع خلال {days} يوم من الاستلام', 'wb-1');
    expect(parsed.template).toBe('الاسترجاع خلال {days} يوم من الاستلام');
    expect(parsed.action).toBe('الاسترجاع خلال {days} يوم من الاستلام');
    expect(parsed.condition).toEqual({ always: false, keywords: ['استرجاع'] });
  });

  it('treats [template] with no condition as always on', () => {
    const parsed = parseRuleText('[template] الضمان {months} شهر', 'wb-2');
    expect(parsed.condition).toEqual({ always: true });
    expect(parsed.template).toBe('الضمان {months} شهر');
  });

  it('leaves a rule without the marker untemplated', () => {
    expect(parseRuleText('[when: شحن] لا تعد بشحن سريع', 'wb-3').template).toBeUndefined();
    expect(parseRuleText('لا تخترع أسعاراً', 'wb-4').template).toBeUndefined();
  });

  it('lists the slots in order, once each', () => {
    expect(templateSlots('الاسترجاع خلال {days} يوم، والضمان {months} شهر، وبعدها {days}')).toEqual(['days', 'months']);
    expect(templateSlots('لا يوجد متغيرات')).toEqual([]);
  });

  it('renders the wording only for the rules that fired', () => {
    const rules = rulesFromEnforcedRules([
      '[when: استرجاع] [template] الاسترجاع خلال {days} يوم',
      '[when: شحن] [template] الشحن خلال {days} يوم',
      '[when: خصم] لا تخترع خصماً'
    ]);
    const block = formatTemplateBlock(rules, selectRules(rules, { text: 'عايز استرجاع' }));
    expect(block).toContain('wb-1');
    expect(block).toContain('{days}');
    expect(block).toContain('املأ: days');
    expect(block).not.toContain('wb-2');
  });

  it('renders nothing when no fired rule carries wording', () => {
    const rules = rulesFromEnforcedRules(['[when: خصم] لا تخترع خصماً']);
    expect(formatTemplateBlock(rules, selectRules(rules, { text: 'خصم' }))).toBe('');
  });
});

describe('a stored rule is owner text, so the marker parser stays linear (#321)', () => {
  it('falls back to an always-on rule on a pathological marker instead of scanning it', () => {
    const nasty = `[when:${'\t'.repeat(5000)}] نص القاعدة`;
    const parsed = parseRuleText(nasty, 'wb-9');
    expect(parsed.condition).toEqual({ always: true });
    expect(parsed.action).toBe(nasty);
  });

  it('reads a marker with no condition as an always-on template', () => {
    const parsed = parseRuleText('[template]\tالضمان {months} شهر', 'wb-10');
    expect(parsed.template).toBe('الضمان {months} شهر');
    expect(parsed.condition).toEqual({ always: true });
  });
});

describe('match reasons and intent fail-safe (#321 remainder)', () => {
  it('reports why each rule fired: always, keyword, or intent', () => {
    const selection = selectRules(RULES, { text: 'عايز استرجاع', intent: 'financial_transaction', intentSource: 'classified' });
    expect(selection.matches).toEqual([
      { ruleId: 'r-core', via: 'always' },
      { ruleId: 'r-discount', via: 'intent', detail: 'financial_transaction', intentSource: 'classified' },
      { ruleId: 'r-refund', via: 'keyword', detail: 'استرجاع' }
    ]);
    expect(selection.misses).toEqual([{ ruleId: 'r-delivery', reason: 'keyword_miss' }]);
  });

  it('fails safe when the intent is unknown: an intent-only rule does not fire and the trace says why', () => {
    const intentOnly = [rule({ id: 'r-pay', action: 'لا تطلب تحويل', condition: { intents: ['financial_transaction'] } })];
    const selection = selectRules(intentOnly, { text: 'هحول الفلوس دلوقتي' });
    expect(selection.injected).toEqual([]);
    expect(selection.matches).toEqual([]);
    expect(selection.misses).toEqual([{ ruleId: 'r-pay', reason: 'intent_unknown' }]);
  });

  it('reports intent_mismatch when a known intent is not the one the rule names', () => {
    const intentOnly = [rule({ id: 'r-pay', action: 'لا تطلب تحويل', condition: { intents: ['financial_transaction'] } })];
    const selection = selectRules(intentOnly, { text: 'صباح الخير', intent: 'greeting', intentSource: 'previous_turn' });
    expect(selection.injected).toEqual([]);
    expect(selection.misses).toEqual([{ ruleId: 'r-pay', reason: 'intent_mismatch', detail: 'greeting' }]);
  });

  it('still fires on a keyword when the intent is unknown or different', () => {
    expect(selectRules(RULES, { text: 'في خصم؟' }).injected).toContain('r-discount');
    expect(selectRules(RULES, { text: 'في خصم؟', intent: 'greeting' }).matches.find((m) => m.ruleId === 'r-discount')?.via).toBe('keyword');
  });

  it('builds a decision trace with the injected text reference and the miss reasons', async () => {
    const { decisionRuleTrace } = await import('../src/domain/conditional-rules');
    const selection = selectRules(RULES, { text: 'عايز استرجاع' });
    const trace = decisionRuleTrace(RULES, selection);
    expect(trace.rulesConsidered).toEqual(['r-core', 'r-discount', 'r-refund', 'r-delivery']);
    expect(trace.rulesInjected).toEqual(['r-core', 'r-refund']);
    expect(trace.matches.find((m) => m.ruleId === 'r-refund')).toMatchObject({ via: 'keyword', detail: 'استرجاع', action: 'الاسترجاع خلال 14 يوم' });
    expect(trace.misses.find((m) => m.ruleId === 'r-discount')?.reason).toBe('intent_unknown');
  });
});

describe('allowedValues on rules (#321 remainder)', () => {
  it('reads typed allowedValues and drops entries that cannot back a claim', () => {
    const parsed = rule({
      id: 'r-price', action: 'السعر المعتمد', condition: { keywords: ['سعر'] },
      allowedValues: [
        { kind: 'amount', value: 500, currency: 'egp' },
        { kind: 'percent', value: 10 },
        { kind: 'amount', value: 0, currency: 'EGP' },
        { kind: 'amount', value: -5, currency: 'EGP' },
        { kind: 'percent', value: 100.5 },
        { kind: 'percent', value: 0 },
        { kind: 'amount', value: Number.NaN, currency: 'EGP' },
        { kind: 'amount', value: 250, currency: 'EURO' },
        { kind: 'bogus', value: 10 }
      ]
    });
    expect(parsed.allowedValues).toEqual([
      { kind: 'amount', value: 500, currency: 'EGP' },
      { kind: 'percent', value: 10 }
    ]);
  });

  it('keeps a rule usable when every allowedValue is invalid, with no values attached', () => {
    const parsed = rule({ id: 'r-x', action: 'x', condition: { always: true }, allowedValues: [{ kind: 'percent', value: 999 }] });
    expect(parsed.allowedValues).toBeUndefined();
  });

  it('reads the [values:] marker from owner text and ignores unreadable entries', () => {
    const parsed = parseRuleText('[when: سعر][values: 500 EGP, 10%, 250 جنيه, خصم, 0 EGP, 150%] السعر المعتمد 500 جنيه', 'wb-1');
    expect(parsed.allowedValues).toEqual([
      { kind: 'amount', value: 500, currency: 'EGP' },
      { kind: 'percent', value: 10 },
      { kind: 'amount', value: 250, currency: 'EGP' }
    ]);
    expect(parsed.action).toBe('السعر المعتمد 500 جنيه');
    expect(parsed.condition.keywords).toEqual(['سعر']);
  });

  it('treats a values-only rule as always-on with its values, and shows the values in the prompt block', () => {
    const rules = rulesFromEnforcedRules(['[values: 500 EGP] السعر ثابت']);
    expect(rules[0]?.condition).toEqual({ always: true });
    expect(rules[0]?.allowedValues).toEqual([{ kind: 'amount', value: 500, currency: 'EGP' }]);
    const block = formatRuleBlock(rules, selectRules(rules, { text: 'أي حاجة' }));
    expect(block).toContain('500 EGP');
  });

  it('collects gate evidence only from rules that fired', async () => {
    const { evidenceFromRules } = await import('../src/domain/conditional-rules');
    const rules = rulesFromEnforcedRules([
      '[when: سعر][values: 500 EGP, 10%] السعر المعتمد',
      '[when: شحن][values: 60 EGP] الشحن المعتمد'
    ]);
    const evidence = evidenceFromRules(rules, selectRules(rules, { text: 'السعر كام؟' }));
    expect(evidence.amounts).toEqual([{ value: 500, currency: 'EGP', source: 'owner-rule:wb-1' }]);
    expect(evidence.percents).toEqual([{ value: 10, source: 'owner-rule:wb-1' }]);
    expect(evidence.labels).toEqual(['rule wb-1: 500 EGP', 'rule wb-1: 10%']);
  });
});
