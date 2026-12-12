import { describe, expect, it } from 'bun:test';
import { detectClosingTurn, type ClosingKind } from '../src/ai/closing-turn';

// #333: a message that only thanks, agrees, pauses the thread or sends a friendly emoji is a
// closing turn. The detector is deliberately narrow: every word has to be a closing word, so a
// message that also asks or tells something always goes to the model.
const AGENT_STATEMENT = 'تمام، الطلب هيوصلك بكرة الصبح';

const CLOSINGS: ReadonlyArray<[string, ClosingKind]> = [
  // thanks (Egyptian, Gulf, MSA, English)
  ['شكرا', 'thanks'],
  ['شكراً', 'thanks'],
  ['شكرا جزيلا', 'thanks'],
  ['شكرا يا فندم', 'thanks'],
  ['متشكر', 'thanks'],
  ['متشكرين جدا', 'thanks'],
  ['ميرسي', 'thanks'],
  ['تسلم ايدك', 'thanks'],
  ['ربنا يخليك', 'thanks'],
  ['الله يكرمك', 'thanks'],
  ['مشكور', 'thanks'],
  ['الله يعطيك العافية', 'thanks'],
  ['جزاك الله خير', 'thanks'],
  ['تمام شكرا', 'thanks'],
  ['thanks', 'thanks'],
  ['Thank you!', 'thanks'],
  ['thank you so much', 'thanks'],
  // ok
  ['تمام', 'ok'],
  ['تماااام', 'ok'],
  ['تمام.', 'ok'],
  ['ماشي', 'ok'],
  ['اوكي', 'ok'],
  ['أوك', 'ok'],
  ['حاضر', 'ok'],
  ['اتفقنا', 'ok'],
  ['تمام يا فندم', 'ok'],
  ['ok', 'ok'],
  ['Okay', 'ok'],
  ['got it', 'ok'],
  // hold
  ['تمام ثواني وهرد عليك', 'hold'],
  ['براحتك هشوف وارجعلك', 'hold'],
  ['هشوف وأرجعلك', 'hold'],
  ['ثواني', 'hold'],
  ['لحظة', 'hold'],
  ['هرد عليك بعدين', 'hold'],
  ['هكلمك بعدين', 'hold'],
  ['will get back to you', 'hold'],
  // emoji only
  ['👍', 'emoji_only'],
  ['👍👍', 'emoji_only'],
  ['🙏', 'emoji_only'],
  ['❤️', 'emoji_only'],
];

const NEAR_MISSES: readonly string[] = [
  'شكرا بس السعر كام؟',
  'تمام، العنوان 15 شارع 9',
  'انت بوت؟',
  'انت بوت',
  'are you a real person',
  'شكرا بس عايز ألغي',
  'تمام بس المقاس مش مظبوط',
  'لا شكرا',
  'مش تمام',
  'ثواني ايه؟',
  'هشوف السعر',
  'تمام ابعتلي اللينك',
  'ok send the invoice',
  'thanks but where is my order',
  '😡',
  '👍 بس الطلب اتأخر',
  'الطلب رقم ٤٥',
  'تمام 👍 ابعت العنوان',
  'شكرا شكرا شكرا شكرا شكرا شكرا شكرا شكرا شكرا',
  'بعدين',
  '   ',
];

describe('detectClosingTurn (#333)', () => {
  it('covers at least 40 closing phrases and 20 near-misses', () => {
    expect(CLOSINGS.length).toBeGreaterThanOrEqual(40);
    expect(NEAR_MISSES.length).toBeGreaterThanOrEqual(20);
  });

  for (const [text, kind] of CLOSINGS) {
    it(`reads "${text}" as ${kind}`, () => {
      expect(detectClosingTurn(text, AGENT_STATEMENT)).toBe(kind);
    });
  }

  for (const text of NEAR_MISSES) {
    it(`leaves "${text}" to the model`, () => {
      expect(detectClosingTurn(text, AGENT_STATEMENT)).toBeNull();
    });
  }

  it('treats an agreement after a question from the agent as an answer, not a closing', () => {
    expect(detectClosingTurn('تمام', 'تحب أحجزلك ميعاد بكرة؟')).toBeNull();
    expect(detectClosingTurn('ok', 'Shall I book it for tomorrow?')).toBeNull();
    expect(detectClosingTurn('👍', 'أأكد الطلب؟')).toBeNull();
  });

  it('treats "done" or "ok" after a request from the agent as an answer the model must read', () => {
    expect(detectClosingTurn('تم', AGENT_STATEMENT)).toBeNull();
    expect(detectClosingTurn('تم', 'ابعتلي صورة الإيصال بعد التحويل')).toBeNull();
    expect(detectClosingTurn('تمام', 'حوّل المبلغ على الرقم ده')).toBeNull();
    expect(detectClosingTurn('ok', 'Please send the invoice number')).toBeNull();
  });

  it('treats an agreement after an offer without a question mark as an answer', () => {
    expect(detectClosingTurn('تمام', 'تحب أأكدلك الطلب')).toBeNull();
    expect(detectClosingTurn('تمام', 'تحبي نحجزلك ميعاد بكرة')).toBeNull();
    expect(detectClosingTurn('ok', 'Would you like me to place it')).toBeNull();
    expect(detectClosingTurn('تمام', 'ممكن تبعتلي العنوان')).toBeNull();
    expect(detectClosingTurn('تمام', 'لو سمحت تحول المبلغ النهارده')).toBeNull();
  });

  it('treats an agreement after an Arabic offer of what the business can do as an answer', () => {
    expect(detectClosingTurn('تمام', 'نقدر نوصلهولك النهارده بالليل')).toBeNull();
    expect(detectClosingTurn('اكيد', 'ينفع نحجزلك الساعة خمسة')).toBeNull();
    expect(detectClosingTurn('تمام', 'لو محتاج اي حاجة احنا موجودين')).toBeNull();
  });

  it('treats an agreement after a price, an offer or a list of choices as an answer', () => {
    expect(detectClosingTurn('تمام', 'السعر 500 جنيه والشحن مجاني')).toBeNull();
    expect(detectClosingTurn('ماشي', 'عندنا عرض النهارده: القطعة التانية بنص السعر')).toBeNull();
    expect(detectClosingTurn('ok sure', 'The blue one costs 300 EGP and ships today.')).toBeNull();
    expect(detectClosingTurn('👍', 'المقاسات المتاحة M و L')).toBeNull();
  });

  it('reads polite requests and request nouns as requests', () => {
    expect(detectClosingTurn('تمام', 'طلبك جاهز، برجاء تأكيد الطلب')).toBeNull();
    expect(detectClosingTurn('تمام', 'يرجى إرسال صورة البطاقة')).toBeNull();
    expect(detectClosingTurn('تمام', 'من فضلك كمل تحويل المبلغ')).toBeNull();
    expect(detectClosingTurn('ok', 'الفاتورة جاهزة للسداد')).toBeNull();
  });

  it('leaves a reply to a template or a message it cannot read to the model', () => {
    expect(detectClosingTurn('تمام', '[Meta template: appointment_reminder]')).toBeNull();
    expect(detectClosingTurn('👍', '[image]')).toBeNull();
    expect(detectClosingTurn('تمام', '🎵 [رسالة صوتية]')).toBeNull();
    expect(detectClosingTurn('تمام', '📄 [ملف: invoice.pdf]')).toBeNull();
  });

  it('leaves an "ok" after bad news from the agent to the model', () => {
    expect(detectClosingTurn('تمام', 'للأسف المنتج خلص ومش هيرجع قبل شهر')).toBeNull();
    expect(detectClosingTurn('تمام', 'الطلب اتأخر يومين')).toBeNull();
    expect(detectClosingTurn('great', 'Sorry, it is out of stock')).toBeNull();
  });

  it('needs an earlier agent message to close', () => {
    expect(detectClosingTurn('شكرا', undefined)).toBeNull();
    expect(detectClosingTurn('شكرا', '   ')).toBeNull();
  });
});
