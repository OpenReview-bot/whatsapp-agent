import { DEFAULT_ALLOWED_REACTIONS, mentionsTrouble, selectReaction } from '../domain/reaction-guard';
import type { AcknowledgementPreference, ClosingKind } from '../domain/types';
import { isIdentityQuestion } from './disclosure-policy';

export type { ClosingKind } from '../domain/types';

/**
 * #333: a message that only thanks, agrees, pauses the thread ("ثواني وهرد عليك") or sends a
 * friendly emoji. A person reacts or writes two words and stops; the agent can do the same
 * without a model call.
 *
 * The detector is narrow on purpose, because a false closing is worse than an unneeded reply:
 * every word of the message has to be a closing word, so anything that also asks or tells
 * something goes to the model. A question mark, any digit (order numbers, dates, prices) or a
 * sincere identity question rules it out, and so does a last agent turn that asked something,
 * asked the customer to do something ("ابعتلي الإيصال", then "تم") or brought bad news.
 */

type WordRole = 'thanks' | 'ok' | 'hold' | 'filler';

const WORDS: ReadonlyArray<[WordRole, readonly string[]]> = [
  ['thanks', [
    'شكرا', 'متشكر', 'متشكره', 'متشكرين', 'ميرسي', 'مرسي', 'تسلم', 'تسلمي', 'تسلمين', 'تسلملي', 'يسلمو', 'يسلموا',
    'مشكور', 'مشكوره', 'مشكورين', 'يعطيك', 'جزاك', 'جزاكم', 'يخليك', 'يخليكي', 'يكرمك', 'شاكر', 'ممنون', 'ممنونك',
    'thanks', 'thank', 'thx', 'ty', 'tnx', 'appreciated', 'appreciate',
  ]],
  ['ok', [
    'تمام', 'ماشي', 'اوكي', 'اوك', 'اوكيه', 'حاضر', 'اتفقنا', 'طيب', 'زين', 'جميل', 'حلو', 'عظيم', 'ممتاز', 'اكيد',
    'براحتك', 'ok', 'okay', 'okey', 'alright', 'great', 'perfect', 'cool', 'noted', 'got', 'sure',
  ]],
  ['hold', [
    'ثواني', 'ثانيه', 'لحظه', 'لحظات', 'دقيقه', 'دقايق', 'دقائق', 'شويه',
    'هرد', 'ارد', 'وهرد', 'هرجع', 'ارجع', 'هرجعلك', 'ارجعلك', 'وارجعلك', 'وهرجعلك', 'هشوف', 'اشوف', 'وهشوف',
    'هكلمك', 'اكلمك', 'وهكلمك', 'later', 'minute', 'sec', 'second', 'moment', 'back', 'brb',
  ]],
  ['filler', [
    'يا', 'فندم', 'افندم', 'باشا', 'حبيبي', 'حبيبتي', 'غالي', 'غاليه', 'جدا', 'خالص', 'كتير', 'اوي', 'قوي', 'جزيلا',
    'ايدك', 'ربنا', 'الله', 'العافيه', 'خير', 'و', 'عليك', 'عليكي', 'عليكم',
    // alone, "بعدين" is often "and then?", so it only closes beside a hold word ("هرد عليك بعدين")
    'بعدين',
    'you', 'so', 'much', 'very', 'a', 'to', 'will', 'get', 'me', 'give', 'just', 'it', 'i', 'll', 'lot', 'for', 'all',
  ]],
];

const ROLE_OF = new Map<string, WordRole>(WORDS.flatMap(([role, words]) => words.map((word) => [word, role] as const)));

/** Emoji a customer sends to close a thread warmly; any other emoji (😡, 💔) leaves it to the model. */
const FRIENDLY_EMOJI = new Set(['👍', '👌', '🙏', '❤', '♥', '😊', '🙂', '☺', '✅', '🌹', '💐', '🤝', '😍', '🥰', '💯', '👏']);

const MAX_WORDS = 8;
const EMOJI = /\p{Extended_Pictographic}/gu;
const EMOJI_JOINERS = /\u200D|\uFE0E|\uFE0F|\p{Emoji_Modifier}/gu;
const QUESTION = /[?؟]/;
const DIGIT = /[0-9٠-٩۰-۹]/;

function normalizeWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/(.)\1{2,}/gu, '$1')
    .replace(/[\p{P}\p{S}]/gu, ' ');
}

/**
 * Verb stems that ask the customer to do something; an "ok" or "done" after them is an answer.
 * They are matched anywhere in a word, so prefixed forms (تبعتلي، هأكدلك، تحول) count too; a
 * stray match only sends the turn to the model.
 */
const ARABIC_REQUEST_STEMS = [
  'بعت', 'حول', 'قول', 'كتب', 'رسل', 'ختار', 'اكد', 'دفع', 'بلغ', 'عرفني', 'كلمني', 'جرب', 'حجز',
  // the nouns of the same requests ("برجاء تأكيد الطلب")
  'تاكيد', 'ارسال', 'تحويل', 'سداد',
];
/** Words that open an offer or a question even without a question mark ("تحب نحجزلك ميعاد"). */
const ARABIC_OFFER_OPENERS = new Set([
  'تحب', 'تحبي', 'تحبوا', 'حابب', 'حابه', 'عايز', 'عايزه', 'عاوز', 'عاوزه', 'ممكن', 'هل', 'تفضل', 'تبغي', 'تبي', 'ودك', 'نفسك',
  'نقدر', 'اقدر', 'تقدر', 'ينفع', 'يناسبك', 'يناسبكم', 'محتاج', 'محتاجه', 'محتاجين', 'لو',
  // polite request markers
  'برجاء', 'رجاء', 'الرجاء', 'يرجي', 'فضلك', 'فضلكم', 'سمحت', 'سمحتي',
]);
/** A placeholder for content the agent cannot read back, such as a template send or a photo. */
const PLACEHOLDER = /^\s*(?:\p{Extended_Pictographic}\uFE0F?\s*)?\[[^\]]*\]\s*$/mu;
const ENGLISH_REQUESTS = new Set([
  'send', 'share', 'confirm', 'reply', 'choose', 'pick', 'transfer', 'pay', 'tell', 'let', 'please', 'try',
  'would', 'shall', 'should', 'do', 'does', 'want', 'can', 'could', 'may', 'need',
]);
/** Bad news from the agent; a short "ok" after it is often disappointment, which the model should answer. */
const BAD_NEWS_WORDS = new Set(['للاسف', 'ناسف', 'نعتذر', 'اسفين', 'اسف', 'خلص', 'خلصت', 'نفد', 'نفدت', 'نفذ', 'متوفرش', 'sorry', 'unfortunately', 'unavailable']);
const BAD_NEWS_PHRASES = ['مش متوفر', 'غير متوفر', 'out of stock', 'sold out'];
/**
 * A price, an offer or a list of choices waits for the customer's decision, so an "ok" after it
 * is an answer. Any digit counts too (amounts, sizes, dates).
 */
const DECISION_WORDS = new Set([
  'سعر', 'السعر', 'بسعر', 'اسعار', 'الاسعار', 'عرض', 'العرض', 'عروض', 'خصم', 'الخصم', 'متاح', 'متاحه', 'المتاح', 'المتاحه',
  'جنيه', 'ريال', 'درهم', 'دينار', 'مقاس', 'المقاس', 'مقاسات', 'المقاسات', 'لون', 'الوان', 'باقه', 'الباقه',
  'price', 'prices', 'costs', 'cost', 'offer', 'discount', 'available', 'egp', 'sar', 'aed', 'usd', 'size', 'sizes',
]);

function asksOrBringsBadNews(agentTurn: string): boolean {
  if (QUESTION.test(agentTurn) || DIGIT.test(agentTurn) || PLACEHOLDER.test(agentTurn) || mentionsTrouble(agentTurn)) return true;
  const normalized = normalizeWords(agentTurn);
  if (BAD_NEWS_PHRASES.some((phrase) => normalized.includes(phrase))) return true;
  return normalized.split(/\s+/).some((word) => {
    const bare = word.replace(/^[وف](?=\p{L}{3})/u, '');
    return BAD_NEWS_WORDS.has(word) || DECISION_WORDS.has(bare) || ENGLISH_REQUESTS.has(word) || ARABIC_OFFER_OPENERS.has(bare) ||
      ARABIC_REQUEST_STEMS.some((request) => word.includes(request));
  });
}

/**
 * The kind of closing message, or null when the turn needs the model. `lastAgentTurn` is every
 * message the agent or the owner sent after the customer's previous message.
 */
export function detectClosingTurn(text: string, lastAgentTurn: string | undefined): ClosingKind | null {
  if (!lastAgentTurn?.trim() || asksOrBringsBadNews(lastAgentTurn)) return null;
  if (!text.trim() || QUESTION.test(text) || DIGIT.test(text) || isIdentityQuestion(text)) return null;

  const emoji = text.replace(EMOJI_JOINERS, '').match(EMOJI) ?? [];
  if (emoji.some((symbol) => !FRIENDLY_EMOJI.has(symbol))) return null;

  const words = normalizeWords(text.replace(EMOJI_JOINERS, '').replace(EMOJI, ' ')).split(/\s+/).filter(Boolean);
  if (words.length === 0) return emoji.length > 0 ? 'emoji_only' : null;
  if (words.length > MAX_WORDS) return null;

  const roles = new Set<WordRole>();
  for (const word of words) {
    const role = ROLE_OF.get(word);
    if (!role) return null;
    roles.add(role);
  }
  if (roles.has('hold')) return 'hold';
  if (roles.has('thanks')) return 'thanks';
  if (roles.has('ok')) return 'ok';
  return null;
}

type Dialect = 'egyptian' | 'gulf' | 'msa' | 'english';

/** At most four words and never a question, so the reply cannot restart the thread. */
const SHORT_TEXT: Record<Dialect, Record<ClosingKind, string>> = {
  egyptian: { thanks: 'العفو يا فندم', ok: 'تمام', hold: 'براحتك خالص', emoji_only: 'تحت أمرك' },
  gulf: { thanks: 'العفو', ok: 'تمام', hold: 'خذ راحتك', emoji_only: 'حاضرين' },
  msa: { thanks: 'عفوًا', ok: 'حسنًا', hold: 'خذ وقتك', emoji_only: 'في الخدمة' },
  english: { thanks: "You're welcome", ok: 'Great', hold: 'No rush', emoji_only: 'Anytime' },
};

const GULF_LANGUAGES = new Set(['ar-sa', 'ar-ae', 'ar-kw', 'ar-qa', 'ar-bh', 'ar-om']);

/** Like the disclosure text, every persona language is Arabic unless it names English. */
function dialectOf(language: string): Dialect {
  const normalized = language.trim().toLowerCase().replace(/_/g, '-');
  if (normalized.startsWith('en')) return 'english';
  if (normalized === 'ar-eg' || /egypt|مصر/.test(normalized)) return 'egyptian';
  if (GULF_LANGUAGES.has(normalized) || /gulf|saudi|خليج|سعود/.test(normalized)) return 'gulf';
  return 'msa';
}

const HOLD_TEXTS = new Set(Object.values(SHORT_TEXT).map((texts) => texts.hold));
const CLOSING_TEXTS = new Set(Object.values(SHORT_TEXT).flatMap((texts) => [texts.thanks, texts.ok, texts.emoji_only]));

/**
 * Which of its own short acknowledgements the agent's last message was: 'closed' after thanks, ok
 * or an emoji, 'hold' after "براحتك خالص", or null for anything else. The caller removes the
 * owner's disclosure line first. Only the whole last message counts: "تمام" is also a common first
 * bubble or first line of a full reply.
 */
export function ownAcknowledgement(agentTurn: readonly string[]): 'closed' | 'hold' | null {
  const text = agentTurn.at(-1)?.trim();
  if (!text) return null;
  if (HOLD_TEXTS.has(text)) return 'hold';
  return CLOSING_TEXTS.has(text) ? 'closed' : null;
}

const REACTION: Record<Exclude<ClosingKind, 'emoji_only'>, string> = { thanks: '🙏', ok: '👍', hold: '👍' };

/** An emoji-only message gets its own emoji back when the agent may send it, otherwise 👍. */
function reactionFor(kind: ClosingKind, inboundText: string): string {
  if (kind !== 'emoji_only') return REACTION[kind];
  const sent = inboundText.replace(/[\uFE0E\uFE0F]/g, '');
  return DEFAULT_ALLOWED_REACTIONS.find((allowed) => sent.includes(allowed.replace(/[\uFE0E\uFE0F]/g, ''))) ?? '👍';
}

const ARABIC_LETTER = /\p{Script=Arabic}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

/**
 * The chat's language decides, as it does for the model: the agent's last turn first, then the
 * customer's letters, then the persona. "ok" and "thanks" in Latin letters are common in Arabic
 * chats, so an Arabic agent turn keeps the reply Arabic, in the persona dialect when it has one.
 */
function chatDialect(agentTurn: string, inboundText: string, language: string): Dialect {
  const persona = dialectOf(language);
  const arabic = persona === 'english' ? 'msa' : persona;
  for (const text of [agentTurn, inboundText]) {
    if (ARABIC_LETTER.test(text)) return arabic;
    if (LATIN_LETTER.test(text)) return 'english';
  }
  return persona;
}

export interface AcknowledgementPlan {
  kind: ClosingKind;
  mode: 'reaction' | 'short_text';
  reaction?: string;
  /** The short text; with a reaction it is the fallback when the reaction cannot be delivered. */
  text: string;
}

/**
 * The answer to a closing turn under the owner's preference. A reaction the reaction guard would
 * not send, or reactions turned off, falls back to the short text.
 */
export function planAcknowledgement(input: {
  kind: ClosingKind;
  inboundText: string;
  preference: Exclude<AcknowledgementPreference, 'off'>;
  reactionsEnabled: boolean;
  language: string;
  /** The agent's last turn, whose language the short text follows. */
  agentTurn: string;
}): AcknowledgementPlan {
  const text = SHORT_TEXT[chatDialect(input.agentTurn, input.inboundText, input.language)][input.kind];
  if (input.preference === 'reaction_preferred') {
    const verdict = selectReaction({
      proposal: { emoji: reactionFor(input.kind, input.inboundText), fit: 'clear', reason: 'closing turn' },
      inboundText: input.inboundText,
      enabled: input.reactionsEnabled,
    });
    if ('emoji' in verdict) return { kind: input.kind, mode: 'reaction', reaction: verdict.emoji, text };
  }
  return { kind: input.kind, mode: 'short_text', text };
}
