import { describe, expect, it } from 'bun:test';
import { detectRecentRepetition } from '../src/ai/repetition-guard';

describe('repetition guard (#1040 item 9)', () => {
  it('returns shouldSteer=false when openers and sign-offs vary', () => {
    const result = detectRecentRepetition([
      'أهلاً بحضرتك، الطلب جاهز للشحن بكرة الصبح.',
      'تمام يا فندم، تم تأكيد العنوان بنجاح الآن.',
      'ممتاز، هيوصلك مندوبنا الساعة الخامسة مساءً إن شاء الله.',
    ]);
    expect(result.shouldSteer).toBe(false);
    expect(result.guidance).toBe('');
  });

  it('detects repeated opener and sign-off and instructs keeping claims unchanged', () => {
    const result = detectRecentRepetition([
      'أهلاً بحضرتك يا السعر 250 جنيه تحت أمرك دائماً.',
      'أهلاً بحضرتك يا الشحن مجاني اليوم تحت أمرك دائماً.',
      'تمام يا فندم تم الحجز بنجاح.',
    ]);
    expect(result.shouldSteer).toBe(true);
    expect(result.repeatedOpener).toBe('أهلاً بحضرتك يا');
    expect(result.repeatedSignOff).toBe('تحت أمرك دائماً');
    expect(result.guidance).toContain('verified prices, discounts, and SKUs');
  });

  it('ignores short texts fewer than 3 tokens and respects window size', () => {
    const result = detectRecentRepetition([
      'hi there friend thanks',
      'hi there friend thanks',
      'completely different message here today',
      'another unique reply right now',
    ], 2);
    expect(result.shouldSteer).toBe(false);
  });
});
