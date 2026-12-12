import { defaultArabicNormalizer } from '../domain/arabic-normalizer';

/**
 * What a customer's message does to the follow-ups already planned for them
 * (#291). Deterministic and model-free: it runs on every inbound message.
 *
 * Phrases are written in their natural spelling and normalized like the
 * message. A token ending in `*` also matches longer words that start with it.
 */

const DAY_MS = 86_400_000;
/** A requested delay never pushes a follow-up more than this far out. */
export const MAX_RESCHEDULE_DAYS = 30;
/** "Later" with no time ("كلمني بعدين") waits this long. */
export const VAGUE_LATER_DAYS = 3;

export type ReplyDisposition =
  | { kind: 'opt_out'; phrase: string }
  | { kind: 'withdraw'; reason: 'purchase_completed' | 'not_interested' | 'resolved' | 'cancel_keyword'; phrase: string }
  | { kind: 'reschedule'; reason: 'customer_requested_later'; dueAt: number; phrase: string }
  | { kind: 'keep_cancelled'; reason: 'customer_replied' };

/** A whole message that is only one of these (plus politeness) is an opt-out: "stop", "STOP please". */
const OPT_OUT_WORDS = [
  'stop', 'stopall', 'unsubscribe', 'optout', 'opt out', 'cancel updates', 'berhenti', 'توقف', 'ايقاف', 'الغاء الاشتراك'
];
/**
 * The standard keywords that also mean other things in a shop chat ("Cancel
 * please" about an order): an opt-out only when they are the whole message.
 */
const STANDALONE_OPT_OUT_WORDS = ['cancel', 'end', 'quit', 'batal', 'keluar', 'الغاء', 'وقف', 'وقفوا'];
/** Words that may sit around a one-word opt-out without changing it. */
const POLITENESS = new Set([
  'please', 'pls', 'plz', 'now', 'thanks', 'thank', 'you', 'thx', 'ok', 'okay',
  'لو', 'سمحت', 'سمحتو', 'من', 'فضلك', 'فضلكم', 'شكرا', 'الحين', 'دلوقتي', 'حالا', 'يا', 'ريت', 'خلاص'
]);
/** Phrases that opt out wherever they stand in the message. */
const OPT_OUT_PHRASES = [
  'stop messaging', 'stop sending', 'stop texting', 'stop contacting', 'stop the messages', 'unsubscribe me',
  'opt me out', 'remove me from your list', 'remove me from the list', 'remove me from your contacts', 'remove my number',
  'dont message me', 'dont text me', 'dont contact me', 'do not message me', 'do not contact me', 'do not text me',
  'no more messages', 'take me off your list', 'take me off the list',
  'الغاء الاشتراك', 'وقف الرسايل', 'وقف الرسائل', 'اوقف الرسايل', 'اوقف الرسائل', 'وقفوا الرسايل', 'وقفوا الرسائل',
  'بطلوا تبعت*', 'بطلوا ترسل*', 'بطل تبعت*', 'متبعتليش', 'متبعتوليش', 'ما تبعتليش', 'ما تبعتوليش', 'متبعتوش',
  'لا ترسل لي', 'لا ترسلوا لي', 'لا ترسلون لي', 'لا ترسل رسائل', 'لا ترسل رسايل', 'لا ترسلوا رسائل', 'لا تراسلني', 'لا تراسلوني', 'ما ترسلون*', 'ما ابي رسايل', 'ما ابغى رسايل', 'ما ابي رسائل',
  'مش عايز رسايل', 'مش عاوز رسايل', 'لا اريد رسائل', 'لا اريد رسايل', 'شيلوا رقمي', 'شيل رقمي',
  'امسحوا رقمي', 'امسح رقمي', 'احذفوا رقمي', 'احذف رقمي'
];
const PURCHASE_COMPLETED = [
  'اشتريت*', 'شريت*', 'شريته*', 'اشتريناه*', 'تم الشراء', 'جبته من', 'جبتها من', 'خدته من', 'خدتها من',
  'already bought', 'i bought', 'bought it', 'bought one', 'already purchased', 'i purchased', 'got one elsewhere'
];
const NOT_INTERESTED = [
  'مش مهتم*', 'مو مهتم*', 'غير مهتم*', 'لست مهتم*', 'لا يهمني', 'مش محتاج*', 'ما احتاج*', 'مبقتش محتاج*',
  'ما عاد احتاج*', 'لا شكرا', 'not interested', 'no longer interested', 'no thanks', 'dont need it'
];
const RESOLVED = [
  'استلمت*', 'وصلني الطلب', 'وصلني الاوردر', 'الطلب وصلني', 'الطلب وصل', 'الاوردر وصل', 'وصل الطلب', 'وصلت الشحنه',
  'الشحنه وصلت', 'اتحلت', 'اتحل', 'انحلت', 'تم الحل', 'received it', 'received the order', 'it arrived',
  'order arrived', 'problem solved', 'all sorted'
];
/** Asking to be contacted. A time alone ("هبعتلك بكرة", the customer's own promise) is no ask. */
const CONTACT_ASK = [
  'كلمني', 'كلموني', 'تكلموني', 'تكلمني', 'ابعتلي', 'ابعتولي', 'راسلني', 'راسلوني', 'تواصل معي', 'تواصلوا معي',
  'ذكرني', 'فكرني', 'ارجعلي', 'ارجعولي', 'call me', 'text me', 'message me', 'contact me', 'remind me',
  'get back to me', 'reach out to me', 'ping me', 'follow up with me'
];
/** Fixed delays, in days. */
const LATER_TIMES: ReadonlyArray<{ phrases: readonly string[]; days: number }> = [
  { phrases: ['بعد بكره', 'بعد بكرا', 'day after tomorrow', 'after tomorrow'], days: 2 },
  { phrases: ['بكره', 'بكرا', 'باكر', 'غدا', 'tomorrow'], days: 1 },
  { phrases: ['بعد يومين', 'in two days', 'in a couple of days', 'in a couple days'], days: 2 },
  { phrases: ['بعد اسبوعين', 'in two weeks', 'in a couple of weeks'], days: 14 },
  { phrases: ['الاسبوع الجاي', 'الاسبوع القادم', 'الاسبوع الياي', 'الاسبوع اللي جاي', 'بعد اسبوع', 'next week', 'in a week'], days: 7 },
  { phrases: ['الشهر الجاي', 'الشهر القادم', 'الشهر الياي', 'الشهر اللي جاي', 'بعد شهر', 'next month', 'in a month'], days: 30 }
];
const VAGUE_LATER = ['بعدين', 'لاحقا', 'وقت تاني', 'وقت ثاني', 'later', 'another time'];
const NEGATORS = new Set(['مش', 'مو', 'ما', 'لا', 'لم', 'لسه', 'not', 'dont', 'didnt', 'havent', 'hasnt', 'never', 'no']);
/** Words that mark a question about the messages, not a request ("why did you stop sending?"). */
const QUESTION_WORDS = new Set(['why', 'when', 'how', 'did', 'ليه', 'ليش', 'لماذا', 'امتى', 'متى', 'هل']);
/** Reported speech: the phrase is quoted, not asked ("I never said stop messaging"). */
const REPORTING_VERBS = new Set(['said', 'say', 'asked', 'ask', 'told', 'tell', 'قلت', 'قولت', 'طلبت']);
const REPORTED_NEGATIONS = new Set(['مقلتش', 'ماقلتش', 'ماقلت', 'مطلبتش']);
/**
 * Words after an opt-out phrase that show it is about something else, an
 * order or a document ("stop sending me the wrong size", "remove my number
 * from the invoice").
 */
const OTHER_OBJECTS = new Set([
  'wrong', 'size', 'order', 'orders', 'invoice', 'bill', 'receipt', 'waitlist', 'item', 'items', 'product', 'package', 'parcel',
  'delivery', 'طلب', 'الطلب', 'اوردر', 'الاوردر', 'فاتوره', 'الفاتوره', 'مقاس', 'المقاس', 'منتج', 'المنتج', 'شحنه', 'الشحنه'
]);
/** Before a contact ask these turn it down ("no need to call me", "مش لازم تكلمني"). */
const ASK_REFUSALS = ['no need to', 'dont need to', 'مش لازم', 'مو لازم', 'مفيش داعي', 'ما في داعي', 'لا داعي'];
/** "لا" and "no" before a phrase are usually the word "no" ("لا، وقفوا الرسايل"), not its negation. */
const INTERJECTIONS = new Set(['لا', 'no']);
/** Clause punctuation stays as this token, so nothing reaches across it. */
const BOUNDARY = ',';
const ARABIC_NUMBERS: Readonly<Record<string, number>> = {
  واحد: 1, اتنين: 2, اثنين: 2, تلات: 3, تلاته: 3, ثلاث: 3, ثلاثه: 3, اربع: 4, اربعه: 4, خمس: 5, خمسه: 5,
  سته: 6, ست: 6, سبع: 7, سبعه: 7, عشر: 10, عشره: 10, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10
};

function normalize(text: string): string {
  return defaultArabicNormalizer
    .normalizeForSearch(text)
    .replace(/['’]/g, '')
    .replace(/(\p{L})\1{2,}/gu, '$1')
    .replace(/\?+/g, ' ? ')
    .replace(/[.,!;:\n]+/g, ` ${BOUNDARY} `)
    .replace(/[^\p{L}\p{N},?]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One regex for a phrase list; an Arabic word may carry "and/so" in front (وبطلوا). */
function compile(phrases: readonly string[]): RegExp {
  const alternatives = phrases
    .map((phrase) =>
      phrase
        .split(' ')
        .map((token) => (token.endsWith('*') ? `${escapeRegExp(normalize(token.slice(0, -1)))}\\S*` : escapeRegExp(normalize(token))))
        .join(' ')
    )
    .toSorted((a, b) => b.length - a.length)
    .join('|');
  return new RegExp(`(?<=^| )[وف]?(?:${alternatives})(?= |$)`, 'gu');
}

const OPT_OUT_WORDS_SET = new Set(OPT_OUT_WORDS.map(normalize));
const STANDALONE_SET = new Set(STANDALONE_OPT_OUT_WORDS.map(normalize));
const OPT_OUT_RE = compile(OPT_OUT_PHRASES);
const PURCHASE_RE = compile(PURCHASE_COMPLETED);
const NOT_INTERESTED_RE = compile(NOT_INTERESTED);
const RESOLVED_RE = compile(RESOLVED);
const CONTACT_RE = compile(CONTACT_ASK);
const LATER_RES = LATER_TIMES.map(({ phrases, days }) => ({ pattern: compile(phrases), days }));
const VAGUE_RE = compile(VAGUE_LATER);
const IN_DAYS_RE = /(?<=^| )(?:بعد|in) ([^\s,]+) (?:يوم|ايام|days?)(?= |$)/u;

function startsWithNegator(phrase: string): boolean {
  return NEGATORS.has((phrase.split(' ')[0] ?? '').replace(/^[وف]/u, ''));
}

/** The first match not negated by the word right before it ("don't stop messaging"), within its clause. */
function firstMatch(normalized: string, pattern: RegExp): string | undefined {
  for (const match of normalized.matchAll(pattern)) {
    if (startsWithNegator(match[0])) return match[0];
    const previous = normalized.slice(0, match.index).trim().split(' ').at(-1) ?? '';
    if (NEGATORS.has(previous) && !INTERJECTIONS.has(previous)) continue;
    return match[0];
  }
  return undefined;
}

/**
 * "stop", "Stop please", "STOP STOP": an opt-out word with nothing but
 * politeness and repeats around it; "CANCEL" or "end" only on its own.
 */
function bareOptOut(normalized: string): string | undefined {
  const words = normalized.split(' ').filter((word) => word && word !== BOUNDARY && word !== '?');
  const whole = [...new Set(words)].join(' ');
  if (STANDALONE_SET.has(whole)) return whole;
  const polite = [...new Set(words.filter((word) => !POLITENESS.has(word)))].join(' ');
  return OPT_OUT_WORDS_SET.has(polite) ? polite : undefined;
}

function isEdge(word: string): boolean {
  return word === BOUNDARY || word === '?';
}

/** The words of the clause around a match: before it and after it, up to the clause edges. */
function clauseAround(normalized: string, start: number, end: number): { before: string[]; after: string[]; question: boolean } {
  const before = normalized.slice(0, start).trim().split(' ').filter(Boolean);
  const after = normalized.slice(end).trim().split(' ').filter(Boolean);
  const head = before.slice(before.findLastIndex(isEdge) + 1);
  const tailEnd = after.findIndex(isEdge);
  const tail = tailEnd === -1 ? after : after.slice(0, tailEnd);
  const question = after[tailEnd] === '?' || [...head, ...tail].some((word) => QUESTION_WORDS.has(word));
  return { before: head, after: tail, question };
}

function isReported(before: readonly string[]): boolean {
  return before.some((word, index) =>
    REPORTED_NEGATIONS.has(word) || (NEGATORS.has(word) && REPORTING_VERBS.has(before[index + 1] ?? '')));
}

/** A phrase opt-out that is a request about the messages themselves, not a question, a quote or another object. */
function phraseOptOut(normalized: string): string | undefined {
  for (const match of normalized.matchAll(OPT_OUT_RE)) {
    const phrase = match[0];
    const { before, after, question } = clauseAround(normalized, match.index, match.index + phrase.length);
    if (question || isReported(before)) continue;
    const previous = before.at(-1) ?? '';
    if (!startsWithNegator(phrase) && NEGATORS.has(previous) && !INTERJECTIONS.has(previous)) continue;
    if (after.some((word) => OTHER_OBJECTS.has(word))) continue;
    return phrase;
  }
  return undefined;
}

/** First match of `pattern` within the clause [start, end) of `normalized`. */
function matchInClause(normalized: string, pattern: RegExp, start: number, end: number): RegExpMatchArray | undefined {
  for (const match of normalized.matchAll(pattern)) {
    if (match.index >= start && match.index + match[0].length <= end) return match;
  }
  return undefined;
}

/** The [start, end) character span of the clause holding position `index`. */
function clauseSpan(normalized: string, index: number): { start: number; end: number } {
  let start = 0;
  let end = normalized.length;
  for (const edge of normalized.matchAll(/(?<=^| )[,?](?= |$)/g)) {
    if (edge.index < index) start = edge.index + 1;
    else { end = edge.index; break; }
  }
  return { start, end };
}

/**
 * The opt-out in a message, or null. Shared with the compliance guard.
 * `standalone` marks a keyword such as "CANCEL" that is an opt-out only as
 * the whole message and also means "cancel my order" in a shop chat.
 */
export function detectOptOut(text: string): { phrase: string; standalone: boolean } | null {
  const normalized = normalize(text);
  if (!normalized) return null;
  const bare = bareOptOut(normalized);
  if (bare) return { phrase: bare, standalone: STANDALONE_SET.has(bare) };
  const phrase = phraseOptOut(normalized);
  return phrase ? { phrase, standalone: false } : null;
}

/** The time asked for in one clause, if any. */
function timeInClause(normalized: string, start: number, end: number): { days: number; phrase: string } | undefined {
  const clause = normalized.slice(start, end);
  const counted = IN_DAYS_RE.exec(clause);
  if (counted?.[1]) {
    const raw = counted[1];
    const days = /^\d+$/u.test(raw) ? Number.parseInt(raw, 10) : ARABIC_NUMBERS[raw];
    if (days && days > 0) return { days, phrase: counted[0] };
  }
  for (const { pattern, days } of LATER_RES) {
    const match = matchInClause(normalized, pattern, start, end);
    if (match) return { days, phrase: match[0] };
  }
  const vague = matchInClause(normalized, VAGUE_RE, start, end);
  return vague ? { days: VAGUE_LATER_DAYS, phrase: vague[0] } : undefined;
}

/**
 * A request to be contacted at a later time: a contact ask that nothing
 * turns down ("لا تكلمني", "no need to call me"), with a time in its own
 * clause ("don't call me tomorrow, call me next week" asks for next week).
 */
function requestedDays(normalized: string): { days: number; phrase: string } | undefined {
  for (const ask of normalized.matchAll(CONTACT_RE)) {
    const { start, end } = clauseSpan(normalized, ask.index);
    const before = normalized.slice(start, ask.index).trim();
    const previous = before.split(' ').at(-1) ?? '';
    if (NEGATORS.has(previous) || ASK_REFUSALS.some((refusal) => before.endsWith(normalize(refusal)) || before.includes(`${normalize(refusal)} `))) continue;
    const time = timeInClause(normalized, start, end);
    if (time) return time;
  }
  return undefined;
}

/**
 * One disposition for every follow-up planned for the contact: opt out first,
 * then a request to be contacted at a later time, then a finished purchase,
 * lost interest or a resolved topic. Anything else keeps today's cancel.
 */
export function classifyReplyForPendingActions(text: string, now: number): ReplyDisposition {
  const optOut = detectOptOut(text);
  // A bare "الغاء" here is most likely about an order: it ends the plan, not all future contact.
  if (optOut) return optOut.standalone ? { kind: 'withdraw', reason: 'cancel_keyword', phrase: optOut.phrase } : { kind: 'opt_out', phrase: optOut.phrase };
  const normalized = normalize(text);
  // An explicit ask to be contacted later wins over a decline in the same message ("no thanks, but call me tomorrow").
  const later = requestedDays(normalized);
  if (later) {
    const days = Math.min(later.days, MAX_RESCHEDULE_DAYS);
    return { kind: 'reschedule', reason: 'customer_requested_later', dueAt: now + days * DAY_MS, phrase: later.phrase };
  }
  const withdrawals = [
    ['purchase_completed', PURCHASE_RE],
    ['not_interested', NOT_INTERESTED_RE],
    ['resolved', RESOLVED_RE]
  ] as const;
  for (const [reason, pattern] of withdrawals) {
    const phrase = firstMatch(normalized, pattern);
    if (!phrase) continue;
    // "وصل الطلب؟" asks; it does not tell.
    const index = normalized.indexOf(phrase);
    if (clauseAround(normalized, index, index + phrase.length).question) continue;
    return { kind: 'withdraw', reason, phrase };
  }
  return { kind: 'keep_cancelled', reason: 'customer_replied' };
}
