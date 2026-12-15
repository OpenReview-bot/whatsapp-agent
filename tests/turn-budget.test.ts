import { describe, expect, it } from 'bun:test';
import { buildCustomerStyleProfile } from '../src/ai/customer-style-profile';
import { checkBudget, DEFAULT_CEILINGS, describeTurnBudget, planTurnBudget } from '../src/ai/turn-budget';

// #334: the budget is numbers, not adjectives. These tests pin the table and the check that reads a
// finished reply against it.

const style = (texts: string[], bursts?: number[]) =>
  buildCustomerStyleProfile(texts.map((text) => ({ text })), bursts);

describe('planTurnBudget (#334)', () => {
  it('imposes no budget on a chat with no customer message to measure yet', () => {
    const empty = buildCustomerStyleProfile([]);
    expect(planTurnBudget(empty, 'answer')).toMatchObject({
      maxWords: DEFAULT_CEILINGS.maxWords,
      maxBubbles: DEFAULT_CEILINGS.maxBubbles,
      emoji: 'at_most_one',
      englishTerms: 'customer_used'
    });
  });

  it('gives a customer who writes three words one bubble and about a dozen words', () => {
    const budget = planTurnBudget(style(['بكام', 'الباقة كام', 'السعر']), 'answer');
    expect(budget.maxBubbles).toBe(1);
    expect(budget.maxWords).toBe(12);
    expect(budget.maxQuestions).toBe(1);
  });

  it('gives a customer who writes paragraphs more room, up to the persona ceiling', () => {
    const long = 'كنت عايز أعرف تفاصيل الباقة الشهرية والسنوية والفرق بينهم في المميزات والسعر والضمان والتركيب';
    const budget = planTurnBudget(style([long, long]), 'answer');
    expect(budget.maxBubbles).toBe(2);
    expect(budget.maxWords).toBeGreaterThan(12);
    expect(budget.maxWords).toBeLessThanOrEqual(DEFAULT_CEILINGS.maxWords);
  });

  it('never goes past the ceilings the persona sets', () => {
    const long = 'كنت عايز أعرف تفاصيل الباقة الشهرية والسنوية والفرق بينهم في المميزات والسعر والضمان';
    expect(planTurnBudget(style([long]), 'answer', { maxWords: 20, maxBubbles: 1 })).toMatchObject({ maxWords: 20, maxBubbles: 1 });
  });

  it('opens a second bubble when the customer sends bursts', () => {
    expect(planTurnBudget(style(['تمام', 'بكرة'], [2, 1]), 'answer').maxBubbles).toBe(2);
    expect(planTurnBudget(style(['تمام'], [1]), 'answer').maxBubbles).toBe(1);
  });

  it('asks nothing in a closing, a complaint or a repair', () => {
    const shortStyle = style(['تمام']);
    expect(planTurnBudget(shortStyle, 'answer').maxQuestions).toBe(1);
    for (const move of ['closing', 'venting', 'repair'] as const) {
      expect(planTurnBudget(shortStyle, move).maxQuestions).toBe(0);
    }
  });

  it('allows emoji only where the customer uses them, and one at most', () => {
    expect(planTurnBudget(style(['تمام']), 'answer').emoji).toBe('none');
    expect(planTurnBudget(style(['تمام 😍']), 'answer').emoji).toBe('at_most_one');
  });

  it('allows English terms only where the customer used them', () => {
    expect(planTurnBudget(style(['عايز الباقة']), 'answer').englishTerms).toBe('none');
    expect(planTurnBudget(style(['ابعتلي الـ details']), 'answer').englishTerms).toBe('customer_used');
  });

  it('states the budget as numbers in both languages', () => {
    const budget = planTurnBudget(style(['بكام']), 'answer');
    expect(describeTurnBudget(budget, 'ar')).toContain('12 كلمة بالكتير');
    expect(describeTurnBudget(budget, 'ar')).toContain('من غير');
    expect(describeTurnBudget(budget, 'en')).toContain('12 words at most');
  });
});

describe('checkBudget (#334)', () => {
  const budget = planTurnBudget(style(['بكام']), 'answer');

  it('passes a reply inside the budget', () => {
    expect(checkBudget('الباقة الشهرية 5000 جنيه، تحب أبعتلك التفاصيل؟', budget).ok).toBe(true);
  });

  it('reports how many words over the reply is', () => {
    const long = 'الباقة الشهرية فيها كل المميزات اللي محتاجها وكمان الضمان والتركيب والتوصيل مجاناً لكل المحافظات في مصر';
    const result = checkBudget(long, budget);
    expect(result.ok).toBe(false);
    expect(result.overWords).toBeGreaterThan(0);
  });

  it('reports a second question when the budget allows one', () => {
    const result = checkBudget('تحب أبعتلك التفاصيل؟ ولا تحب نتكلم؟', budget);
    expect(result.extraQuestions).toBe(1);
    expect(result.ok).toBe(false);
  });

  it('reports an emoji to a customer who uses none, and one is fine to a customer who does', () => {
    expect(checkBudget('تمام 😍', budget).emoji).toBe(1);
    const emojiCustomer = planTurnBudget(style(['تمام 😍']), 'answer');
    expect(checkBudget('تمام 😍', emojiCustomer).emoji).toBe(0);
    expect(checkBudget('تمام 😍 😍', emojiCustomer).emoji).toBe(1);
  });

  it('reports English terms a customer never used, and allows them when they did', () => {
    expect(checkBudget('the plan is 5000', budget).englishTokens).toBe(3);
    const mixed = planTurnBudget(style(['ابعتلي الـ details']), 'answer');
    expect(checkBudget('the plan is 5000', mixed).englishTokens).toBe(0);
  });

  it('never repairs the reply it checks', () => {
    const text = 'تمام 😍😍😍 تحب أبعتلك التفاصيل؟ تحب نتكلم؟';
    const result = checkBudget(text, budget);
    expect(result.ok).toBe(false);
    expect(text).toBe('تمام 😍😍😍 تحب أبعتلك التفاصيل؟ تحب نتكلم؟');
  });
});
