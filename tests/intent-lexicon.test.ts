import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  DIALECT_PACKS,
  INTENT_CUES,
  INTENT_THRESHOLDS,
  classifyIntent,
  extractIntentEvidence,
  normalizeIntentText,
  scoreIntent,
  type IntentCue
} from '../src/sales/lexicon';
import {
  HOLDOUT_MACRO_F1_FLOOR,
  MACRO_F1_FLOOR,
  calibrate,
  evaluateDialect,
  parseFixture,
  type LabeledUtterance
} from '../src/sales/lexicon/calibration';

const FIXTURES = join(import.meta.dir, 'fixtures', 'intent-dialect');

function load(dir: string): Record<string, LabeledUtterance[]> {
  const sets: Record<string, LabeledUtterance[]> = {};
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.jsonl'))) {
    sets[file.replace(/\.jsonl$/, '')] = parseFixture(readFileSync(join(dir, file), 'utf8'), file);
  }
  return sets;
}

function cues(text: string): IntentCue[] {
  return extractIntentEvidence(text).map((entry) => entry.cue);
}

/** A phrase as a customer would type it: markers removed. */
function sample(phrase: string): string {
  return phrase.split(' ').map((token) => token.replace(/^=/, '').replace(/\*$/, '')).join(' ');
}

describe('intent lexicon: text normalization', () => {
  it.each([
    ['تمااااام', 'تمام'],
    ['أريد', 'اريد'],
    ['إلغاء', 'الغاء'],
    ['مكتبة', 'مكتبه'],
    ['عليه ضمان؟', 'عليه ضمان ?'],
    ["I don't want", 'i dont want'],
    ['حـــلو', 'حلو'],
    ['شُكْراً', 'شكرا']
  ])('%s -> %s', (input, expected) => {
    expect(normalizeIntentText(input)).toBe(expected);
  });
});

describe('intent lexicon: every pack phrase is reachable', () => {
  for (const pack of DIALECT_PACKS) {
    it(`${pack.dialect}: each phrase yields its own cue`, () => {
      const lead = pack.dialect === 'en' ? 'how much ' : 'بكام ';
      const unreachable: string[] = [];
      for (const cue of INTENT_CUES) {
        for (const phrase of pack.phrases[cue] ?? []) {
          const text = cue === 'urgency' ? `${lead}${sample(phrase)}` : cue === 'assurance' ? `${sample(phrase)}?` : sample(phrase);
          if (!cues(text).includes(cue)) unreachable.push(`${cue}: ${phrase}`);
        }
      }
      expect(unreachable).toEqual([]);
    });
  }
});

describe('intent lexicon: context decides polarity', () => {
  it.each([
    ['مش عايز اطلب', 'eg'],
    ['ما ابي اطلب', 'gulf'],
    ['لا اريد الشراء', 'msa'],
    ["I don't want to order", 'en']
  ])('a negated order (%s) is a withdrawal', (text) => {
    expect(cues(text)).toContain('soft_exit');
    expect(cues(text)).not.toContain('purchase_intent');
  });

  it('keeps "ما" as "before" or "what" when it is not a negation', () => {
    expect(cues('عايز اتأكد قبل ما اطلب')).toContain('purchase_intent');
    expect(cues('ما رقم الحساب للتحويل؟')).toContain('purchase_intent');
  });

  it('drops a complaint or price objection that is negated', () => {
    expect(cues('السعر مش غالي')).not.toContain('price_objection');
    expect(cues('مش متوفر معايا')).not.toContain('evaluation');
  });

  it('reads warranty as evaluation only in a question without a complaint', () => {
    expect(cues('عليه ضمان؟')).toContain('assurance');
    expect(cues('does it have a warranty?')).toContain('assurance');
    expect(cues('عايز ضمان')).not.toContain('assurance');
    expect(cues('الضمان ده نصب؟')).not.toContain('assurance');
    expect(cues('الضمان ده نصب؟')).toContain('trust_concern');
  });

  it('counts urgency only next to a buying cue', () => {
    expect(extractIntentEvidence('الجو حر اوي النهارده')).toEqual([]);
    expect(extractIntentEvidence('so hot today')).toEqual([]);
    expect(cues('بكام؟ محتاجه النهارده')).toContain('urgency');
  });

  it('takes the article and attached particles on Arabic words', () => {
    expect(cues('ممكن اعرف الاسعار؟')).toContain('price_inquiry');
    expect(cues('بالسعر ده؟')).toContain('price_inquiry');
    expect(cues('فين التوصيل؟')).toContain('evaluation');
  });

  it('keeps exact words out of other meanings', () => {
    expect(cues('تمام يا الغالي')).toEqual([]);
    expect(cues('السعر غالي')).toContain('price_objection');
  });

  it('names the dialect of the most specific phrase', () => {
    const entry = extractIntentEvidence('بشوف وارد لك').find((item) => item.cue === 'deferral');
    expect(entry?.dialect).toBe('gulf');
  });

  it('signs evidence both ways for one cue', () => {
    const evidence = extractIntentEvidence('لا شكرا');
    expect(evidence).toContainEqual(expect.objectContaining({ cue: 'soft_exit', label: 'churn', sign: 1 }));
    expect(evidence).toContainEqual(expect.objectContaining({ cue: 'soft_exit', label: 'buy', sign: -1 }));
  });
});

describe('intent lexicon: classification and calibration', () => {
  it('labels a message from its summed evidence', () => {
    expect(classifyIntent(scoreIntent('بكام الشحن؟ عايز اطلب'))).toBe('buy');
    expect(classifyIntent(scoreIntent('غالي اوي، هفكر'))).toBe('churn');
    expect(classifyIntent(scoreIntent('صباح الخير'))).toBe('neutral');
    expect(classifyIntent({ buy: 0.2, churn: 0.2 }, { buy: 0.1, churn: 0.1 })).toBe('buy');
  });

  it('stores the thresholds that calibration picks from the fixtures', () => {
    expect(calibrate(load(FIXTURES)).thresholds).toEqual({ ...INTENT_THRESHOLDS });
  });

  it('keeps every dialect at or above the macro F1 floors', () => {
    for (const [dialect, rows] of Object.entries(load(FIXTURES))) {
      expect(rows.length, dialect).toBeGreaterThanOrEqual(150);
      expect(evaluateDialect(rows, INTENT_THRESHOLDS).macroF1, dialect).toBeGreaterThanOrEqual(MACRO_F1_FLOOR);
    }
    const holdout = load(join(FIXTURES, 'holdout'));
    expect(Object.keys(holdout).toSorted()).toEqual(['eg', 'en', 'gulf', 'msa']);
    for (const [dialect, rows] of Object.entries(holdout)) {
      expect(evaluateDialect(rows, INTENT_THRESHOLDS).macroF1, dialect).toBeGreaterThanOrEqual(HOLDOUT_MACRO_F1_FLOOR);
    }
  });

  it('rejects a fixture line without a known label', () => {
    expect(() => parseFixture('{"text":"hi","label":"maybe"}', 'bad.jsonl')).toThrow('bad.jsonl:1');
  });
});

describe('intent lexicon: review findings', () => {
  it.each([
    ['I am so frustrated with you'],
    ['عندي مشكلة في الطلب'],
    ['انا زعلان جدا'],
    ['فين الرد يا جماعة'],
    ['وين الرد؟'],
    ['أنا منزعج من التأخر']
  ])('keeps the old frustration words as complaints: %s', (text) => {
    expect(cues(text)).toContain('complaint');
  });

  it('does not count "no problem" as a complaint', () => {
    expect(cues('no problem')).not.toContain('complaint');
  });

  it.each([['الاكل وصل بارد'], ['هو شخص بالغ'], ['وارد جدا اني اطلب']])(
    'does not glue a particle onto a short stem: %s',
    (text) => {
      expect(cues(text)).not.toContain('deferral');
      expect(cues(text)).not.toContain('cancellation');
    }
  );

  it.each([['No problem, I want to order two'], ['not today, i want to order tomorrow'], ['لا خلاص عايز اطلب'], ['no problem I want to order two']])(
    'stops a negation at the clause or at an interjection: %s',
    (text) => {
      expect(cues(text)).toContain('purchase_intent');
      expect(cues(text)).not.toContain('soft_exit');
    }
  );

  it('matches MSA "ارغب ب" with the particle attached', () => {
    expect(cues('ارغب بشراء الباقه')).toContain('purchase_intent');
    expect(cues('أرغب بالحجز')).toContain('purchase_intent');
  });

  it('does not read "deal" in a question as an order', () => {
    expect(cues('what is the deal with shipping')).not.toContain('purchase_intent');
  });

  it('does not treat a statement opening with "في" as a question', () => {
    expect(cues('في الضمان مكتوب انه سنتين')).not.toContain('assurance');
  });
});

describe('intent lexicon: second review round', () => {
  it('ends a clause at a line break', () => {
    expect(cues('مش فاهم\nعايز اطلب اتنين')).toContain('purchase_intent');
    expect(cues('مش فاهم\r\nعايز اطلب اتنين')).not.toContain('soft_exit');
  });

  it.each([['مفيش مشكلة، شكرا'], ['ما فيه مشكلة'], ['لا توجد مشكلة'], ['مافي مشكله'], ['no worries'], ['no problem at all']])(
    'reads "no problem" as no complaint: %s',
    (text) => {
      expect(cues(text)).not.toContain('complaint');
    }
  );

  it.each([["I don't want to cancel my order, just asking about delivery"], ['مش عايز الغي الطلب']])(
    'a negated cancellation is neither a cancellation nor a withdrawal: %s',
    (text) => {
      expect(cues(text)).not.toContain('cancellation');
      expect(cues(text)).not.toContain('soft_exit');
    }
  );

  it('does not read "not too expensive" as a price objection', () => {
    expect(cues('it is not too expensive')).not.toContain('price_objection');
  });

  it.each([['انا مش خايف خالص'], ["it's not a scam right?"]])('lets a negation cancel a trust concern: %s', (text) => {
    expect(cues(text)).not.toContain('trust_concern');
  });

  it.each([['وحشتنا يا فندم والله'], ['اتاخرت عليك معلش'], ['see you later'], ['take it easy']])(
    'leaves friendly small talk alone: %s',
    (text) => {
      expect(extractIntentEvidence(text)).toEqual([]);
    }
  );

  it('still reads the complaint forms those words were meant for', () => {
    expect(cues('الخدمة وحشة جدا')).toContain('complaint');
    expect(cues('انتو اتأخرتوا جدا')).toContain('complaint');
    expect(cues('الطلب تأخر أسبوعا')).toContain('complaint');
  });

  it('reports the real line number of a bad fixture row after blank lines', () => {
    expect(() => parseFixture('{"text":"a","label":"buy"}\n\n{"text":"b","label":"x"}', 'f.jsonl')).toThrow('f.jsonl:3');
  });
});

describe('intent lexicon: third review round', () => {
  it('sees a negation with "and" glued on', () => {
    expect(cues('ومش عايز الغي الطلب')).not.toContain('cancellation');
    expect(cues('ومش عايز الغي الطلب')).not.toContain('soft_exit');
    expect(cues('ابي احجز وما ابي الغي')).not.toContain('cancellation');
  });

  it('does not spend one negation twice', () => {
    expect(cues('مش غالي عايز اطلب')).toContain('purchase_intent');
    expect(cues('مش غالي عايز اطلب')).not.toContain('soft_exit');
  });

  it('decides "ما" by its own clause, not by a question elsewhere', () => {
    expect(cues('ما ابي اطلب، كم سعر الشحن؟')).toContain('soft_exit');
    expect(cues('ما ابي اطلب، كم سعر الشحن؟')).not.toContain('purchase_intent');
  });

  it.each([['ما التفاصيل'], ['ما مواصفات الجهاز؟'], ['ما المقاسات المتاحه']])('reads "ما" before a noun as "what": %s', (text) => {
    expect(cues(text)).toContain('evaluation');
  });

  it.each([['no i want to order'], ['لا عايز اطلب'], ['لا انا عايز اطلب']])('does not flip an order after an interjection: %s', (text) => {
    expect(cues(text)).toContain('purchase_intent');
    expect(cues(text)).not.toContain('soft_exit');
  });

  it('still flips an order after a verbal negation with "لا"', () => {
    expect(cues('لا اريد الشراء')).toContain('soft_exit');
  });

  it.each([['can I cancel later if I need to?'], ['هل اقدر الغي بعدين لو احتجت؟']])(
    'reads a "what if I cancel" question as evaluation: %s',
    (text) => {
      expect(cues(text)).not.toContain('cancellation');
      expect(cues(text)).not.toContain('deferral');
      expect(cues(text)).toContain('evaluation');
    }
  );

  it('still reads a refund request as a cancellation', () => {
    expect(cues('can I get my money back?')).toContain('cancellation');
    expect(cues('ممكن ترجعولي الفلوس؟')).toContain('cancellation');
  });

  it('drops a negated urgency', () => {
    expect(cues('not today, maybe I want to order later')).not.toContain('urgency');
  });
});

describe('intent lexicon: fourth review round', () => {
  it('treats the "ال" in الغاء as part of the word', () => {
    expect(cues('ما الغي الطلب، كمل الطلب')).not.toContain('cancellation');
    expect(cues('ابي الالغاء')).toContain('cancellation');
  });

  it('reads "ببلاش" as "for free", not as a withdrawal', () => {
    expect(cues('التوصيل ببلاش؟')).not.toContain('soft_exit');
  });

  it.each([['معنديش مشكله'], ['ما عندي مشكله ابدا'], ["I don't have any problem"]])('reads "I have no problem" as no complaint: %s', (text) => {
    expect(cues(text)).not.toContain('complaint');
  });

  it("knows the other English contractions: it isn't expensive", () => {
    expect(cues("it isn't expensive")).not.toContain('price_objection');
  });

  it.each([['I want two weeks to decide'], ['I need a few days to think about it'], ['ابي واحد يكلمني']])(
    'does not read a count of days or people as an order: %s',
    (text) => {
      expect(cues(text)).not.toContain('purchase_intent');
    }
  );

  it('still reads a count of items as an order', () => {
    expect(cues('I want three pieces')).toContain('purchase_intent');
    expect(cues('ابي ثلاث حبات')).toContain('purchase_intent');
  });

  it('reads going with another company as a competitor, not an order', () => {
    expect(cues("I'll go with another company")).toContain('competitor');
    expect(cues("I'll go with another company")).not.toContain('purchase_intent');
  });

  it('does not read the filler "وبعدين" as a deferral', () => {
    expect(cues('ادفع الاول وبعدين يوصل؟')).not.toContain('deferral');
  });

  it('refuses to calibrate on nothing', () => {
    expect(() => calibrate({})).toThrow('no fixtures');
    expect(() => calibrate({ eg: [] })).toThrow('no fixtures');
  });
});
