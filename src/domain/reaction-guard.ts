/**
 * #329 (owner decision): the model proposes a reaction and judges its fit; this guard sends it
 * only when that judgement is "clear", the emoji is in the allowed set, and the customer's
 * message gives no reason against it. Anything else sends no reaction.
 */
export interface ReactionProposal {
  emoji: string;
  fit: 'clear' | 'unsure';
  reason: string;
}

export type ReactionDropReason =
  | 'reactions_off' | 'none_proposed' | 'model_unsure' | 'not_allowed' | 'no_text' | 'negative_context' | 'no_joke';

export type ReactionVerdict = { emoji: string } | { dropped: ReactionDropReason };

export const DEFAULT_ALLOWED_REACTIONS = ['👍', '🙏', '❤️', '✅', '😂', '😮'] as const;

const LAUGHTER = new Set(['😂']);
/** On bad news only a quiet, respectful reaction fits. */
const ALLOWED_ON_BAD_NEWS = new Set(['🙏']);

/** Arabic words for complaints, damaged or late orders, payment trouble, refunds, cancellations, illness and loss. */
const NEGATIVE_ARABIC = [
  'شكوى', 'شكوة', 'مشكلة', 'مشكله', 'مشكلتي', 'مشكلتنا', 'مشاكل', 'زعلان', 'زعلانة', 'مضايق', 'متضايق',
  'مكسور', 'مكسورة', 'اتكسر', 'اتكسرت', 'بايظ', 'بايظة', 'باظ', 'باظت', 'خربان', 'تالف', 'تالفة',
  'ناقص', 'ناقصة', 'متأخر', 'متأخرة', 'متأخرين', 'اتأخر', 'اتأخرت', 'اتأخروا', 'تأخير', 'نصب', 'نصاب',
  'قسط', 'أقساط', 'اقساط', 'فلوسي', 'مديون', 'ديون', 'مفلس', 'اترفضت', 'اترفض', 'مرفوضة', 'ماليش فلوس',
  'مش قادر ادفع', 'مش قادر أدفع', 'مقدرش ادفع', 'مقدرش أدفع',
  'ما وصلش', 'ما وصليش', 'ما وصل', 'ما جاش', 'ما جاشي', 'ما جا', 'ما استلمتش', 'ما استلمناش',
  'استرجاع', 'استرداد', 'رجعولي', 'ألغي', 'الغي', 'إلغاء', 'الغاء', 'اتلغى', 'اتلغت', 'اتلغي', 'ملغي', 'كنسل', 'اكنسل', 'اتكنسل',
  'تعبان', 'تعبانة', 'عيان', 'عيانة', 'مريض', 'مريضة', 'مستشفى',
  'وفاة', 'توفى', 'توفي', 'توفت', 'اتوفى', 'اتوفت', 'مات', 'ماتت', 'البقاء لله', 'الله يرحمه', 'عزاء',
];
/** English stems; the usual endings (-s, -es, -ed, -ing, -led, -ation) are matched too. */
const NEGATIVE_ENGLISH = [
  'complaint', 'complain', 'broke', 'broken', 'damage', 'late', 'delay', 'missing', 'refund', 'cancel', 'cancellation',
  "can't pay", 'cannot pay', 'overdue', 'decline', 'sick', 'sickness', 'ill', 'illness', 'hospital', 'died', 'death', 'passed away', 'funeral',
  'never arrive', 'never deliver', "didn't arrive", 'did not arrive', "didn't deliver", 'did not deliver', 'not delivered', 'not arrived',
];

/** Optional Arabic prefixes (و، ف، ب، ل، ال and their combinations) that attach to a word. */
const ARABIC_PREFIX = '(?:وال|بال|فال|لل|ال|و|ف|ب|ل)?';
const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NEGATIVE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${ARABIC_PREFIX}(?:${NEGATIVE_ARABIC.map(escape).join('|')})` +
  `|(?:${NEGATIVE_ENGLISH.map(escape).join('|')})(?:s|es|d|ed|led|ing|ling|ation|ations)?)(?![\\p{L}\\p{N}])`, 'iu'
);
/** True when the text mentions a complaint, a late or damaged order, money trouble, a cancellation or a loss. */
export const mentionsTrouble = (text: string): boolean => NEGATIVE.test(text);
/** A clear sign the customer is laughing; words for "joke" are left out because they are often negated. */
const JOKE = /(?:ه{3,}|😂|🤣|😆|😅|(?<![\p{L}])(?:lol|lmao|haha+)(?![\p{L}]))/iu;

const withoutVariation = (emoji: string) => emoji.replaceAll('️', '');

export function selectReaction(input: { proposal?: ReactionProposal; inboundText: string; enabled: boolean }): ReactionVerdict {
  if (!input.enabled) return { dropped: 'reactions_off' };
  if (!input.proposal) return { dropped: 'none_proposed' };
  if (input.proposal.fit !== 'clear') return { dropped: 'model_unsure' };
  const emoji = DEFAULT_ALLOWED_REACTIONS.find((allowed) => withoutVariation(allowed) === withoutVariation(input.proposal?.emoji ?? ''));
  if (!emoji) return { dropped: 'not_allowed' };
  if (!input.inboundText.trim()) return { dropped: 'no_text' };
  if (NEGATIVE.test(input.inboundText) && !ALLOWED_ON_BAD_NEWS.has(emoji)) return { dropped: 'negative_context' };
  if (LAUGHTER.has(emoji) && !JOKE.test(input.inboundText)) return { dropped: 'no_joke' };
  return { emoji };
}
