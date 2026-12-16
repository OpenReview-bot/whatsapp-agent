import { describe, expect, it } from 'bun:test';
import { buildCustomerStyleProfile, CUSTOMER_STYLE_WINDOW } from '../src/ai/customer-style-profile';

// #334: the profile is a measurement of the customer's own writing, kept numeric so it can steer a turn
// budget without storing any message text.

const say = (text: string) => ({ text });

describe('customer style profile (#334)', () => {
  it('reports the median words of short messages', () => {
    const profile = buildCustomerStyleProfile([say('بكام'), say('الباقة كام'), say('عايز أعرف السعر')]);
    expect(profile.medianWords).toBe(2);
    expect(profile.sampleSize).toBe(3);
  });

  it('follows a customer who writes paragraphs instead of assuming short messages', () => {
    const long = 'كنت عايز أعرف تفاصيل الباقة الشهرية والسنوية وإيه الفرق بينهم في المميزات والسعر والضمان';
    const profile = buildCustomerStyleProfile([say(long), say(`${long} وكمان التركيب`)]);
    expect(profile.medianWords).toBeGreaterThan(10);
  });

  it('counts emoji per message, and zero for a customer who never uses them', () => {
    expect(buildCustomerStyleProfile([say('تمام'), say('شكراً')]).emojiPerMessage).toBe(0);
    expect(buildCustomerStyleProfile([say('تمام 😍'), say('شكراً'), say('بكرة')]).emojiPerMessage).toBeCloseTo(1 / 3, 5);
  });

  it('measures how much of the writing is Latin script', () => {
    expect(buildCustomerStyleProfile([say('ابعتلي الـ details')]).latinTokenShare).toBeCloseTo(1 / 3, 5);
    expect(buildCustomerStyleProfile([say('عايز الباقة')]).latinTokenShare).toBe(0);
    expect(buildCustomerStyleProfile([say('send me the price')]).latinTokenShare).toBe(1);
  });

  it('notices formality markers', () => {
    expect(buildCustomerStyleProfile([say('لو سمحت عايز أعرف السعر')]).formalityPerMessage).toBe(1);
    expect(buildCustomerStyleProfile([say('عايز أعرف السعر')]).formalityPerMessage).toBe(0);
  });

  it('reports the median burst size when the caller knows the bursts', () => {
    expect(buildCustomerStyleProfile([say('أ'), say('ب'), say('ج')], [3, 1]).messagesPerBurst).toBe(2);
    expect(buildCustomerStyleProfile([say('أ')]).messagesPerBurst).toBeNull();
  });

  it('reads only the most recent messages, and reports an empty profile for none', () => {
    const many = Array.from({ length: CUSTOMER_STYLE_WINDOW + 4 }, () => say('كلمة واحدة'));
    expect(buildCustomerStyleProfile(many).sampleSize).toBe(CUSTOMER_STYLE_WINDOW);
    expect(buildCustomerStyleProfile([])).toEqual({
      medianWords: 0, messagesPerBurst: null, emojiPerMessage: 0, latinTokenShare: 0, formalityPerMessage: 0, sampleSize: 0
    });
  });

  it('keeps no message text in the profile', () => {
    const profile = buildCustomerStyleProfile([say('رقمي 01012345678 واسمي أحمد')]);
    expect(JSON.stringify(profile)).not.toContain('01012345678');
    expect(JSON.stringify(profile)).not.toContain('أحمد');
  });
});
