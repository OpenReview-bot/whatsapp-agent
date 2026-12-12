import { defaultArabicNormalizer } from '../../domain/arabic-normalizer';
import { EGYPTIAN_PACK } from './eg';
import { ENGLISH_PACK } from './en';
import { GULF_PACK } from './gulf';
import { MSA_PACK } from './msa';
import { INTENT_THRESHOLDS } from './thresholds';
import {
  INTENT_CUES,
  type DialectPack,
  type IntentCue,
  type IntentEvidence,
  type IntentLabel,
  type IntentThresholds,
  type LexiconDialect
} from './types';

export { INTENT_CUES } from './types';
export type { DialectPack, IntentCue, IntentEvidence, IntentLabel, IntentThresholds, LexiconDialect } from './types';
export { INTENT_THRESHOLDS } from './thresholds';

export const DIALECT_PACKS: readonly DialectPack[] = [EGYPTIAN_PACK, GULF_PACK, MSA_PACK, ENGLISH_PACK];

interface CueWeight {
  readonly label: IntentEvidence['label'];
  readonly weight: number;
  readonly sign: 1 | -1;
}

/**
 * What one cue adds to, or takes from, each label. A cue can support one
 * label and count against the other: an exit lowers buy as well as raising
 * churn, and an order lowers churn.
 */
const CUE_WEIGHTS: Readonly<Record<IntentCue, readonly CueWeight[]>> = {
  purchase_intent: [{ label: 'buy', weight: 0.48, sign: 1 }, { label: 'churn', weight: 0.2, sign: -1 }],
  price_inquiry: [{ label: 'buy', weight: 0.25, sign: 1 }],
  urgency: [{ label: 'buy', weight: 0.18, sign: 1 }],
  evaluation: [{ label: 'buy', weight: 0.12, sign: 1 }],
  assurance: [{ label: 'buy', weight: 0.12, sign: 1 }, { label: 'churn', weight: 0.1, sign: -1 }],
  soft_exit: [{ label: 'churn', weight: 0.4, sign: 1 }, { label: 'buy', weight: 0.25, sign: -1 }],
  deferral: [{ label: 'churn', weight: 0.3, sign: 1 }, { label: 'buy', weight: 0.15, sign: -1 }],
  price_objection: [{ label: 'churn', weight: 0.3, sign: 1 }, { label: 'buy', weight: 0.25, sign: -1 }],
  complaint: [{ label: 'churn', weight: 0.45, sign: 1 }],
  trust_concern: [{ label: 'churn', weight: 0.45, sign: 1 }, { label: 'buy', weight: 0.1, sign: -1 }],
  cancellation: [{ label: 'churn', weight: 0.55, sign: 1 }, { label: 'buy', weight: 0.35, sign: -1 }],
  competitor: [{ label: 'churn', weight: 0.3, sign: 1 }, { label: 'buy', weight: 0.15, sign: -1 }]
};

/** Cues that only count next to another buying cue in the same message ("today" alone is small talk). */
const AMPLIFIER_CUES: ReadonlySet<IntentCue> = new Set(['urgency']);
/** A negation before these turns the order into a withdrawal ("مش عايز اطلب"). */
const FLIP_ON_NEGATION: ReadonlySet<IntentCue> = new Set(['purchase_intent']);
/** A negation before these cancels them ("مش غالي", "not a scam", "I don't want to cancel"). */
const DROP_ON_NEGATION: ReadonlySet<IntentCue> = new Set([
  'urgency', 'evaluation', 'price_objection', 'complaint', 'trust_concern', 'competitor', 'deferral', 'cancellation'
]);
const CONCERN_CUES: ReadonlySet<IntentCue> = new Set(['complaint', 'trust_concern', 'cancellation']);

const NEGATORS: ReadonlySet<string> = new Set([
  'مش', 'مو', 'مب', 'ما', 'لا', 'لم', 'لن', 'ليس', 'مافي', 'مفيش', 'مافيش', 'مافيه', 'معنديش', 'ماعندي', 'ماعنديش',
  'not', 'dont', 'doesnt', 'didnt', 'wont', 'cant', 'cannot', 'isnt', 'arent', 'wasnt', 'werent', 'havent', 'hasnt',
  'wouldnt', 'shouldnt', 'couldnt', 'never', 'no'
]);
/**
 * Negations that can also reach past one more word before an order ("مش
 * هقدر اطلب"). The rest ("لا", "no") only negate what follows them, so "لا
 * خلاص عايز اطلب" stays an order.
 */
const WIDE_NEGATORS: ReadonlySet<string> = new Set(['مش', 'مو', 'مب', 'ما', 'لم', 'لن', 'ليس']);
/**
 * Words a negation reaches through: wanting, articles and intensifiers ("مش
 * عايز الغي", "don't want to cancel", "not a scam", "not too expensive").
 */
const PASS_THROUGH: ReadonlySet<string> = new Set([
  'عايز', 'عاوز', 'عايزه', 'عاوزه', 'حابب', 'ناوي', 'ابي', 'ابغى', 'ابغي', 'اريد', 'اود', 'عندي', 'اي',
  'want', 'wanna', 'to', 'need', 'a', 'an', 'the', 'too', 'so', 'very', 'really', 'that', 'be', 'going', 'have', 'any'
]);
/** Set phrases that only say "no problem"; they are cut out before matching. */
const NO_PROBLEM_PHRASES: readonly string[] = [
  'مفيش مشكله', 'مافيش مشكله', 'ما فيه مشكله', 'مافيه مشكله', 'ما في مشكله', 'مافي مشكله', 'لا مشكله',
  'لا توجد مشكله', 'لا يوجد مشكله', 'مش مشكله', 'مو مشكله', 'no problem', 'no problems', 'not a problem',
  'no worries', 'no prob'
];
/** Clause punctuation is kept as this token so a negation never reaches across it. */
const BOUNDARY = ',';
const QUESTION_OPENERS: ReadonlySet<string> = new Set([
  'هل', 'فيه', 'عليه', 'عندكم', 'ممكن', 'ينفع', 'يمديني', 'يصير', 'does', 'do', 'is', 'are', 'can', 'any'
]);

/**
 * The scorer's normal form: alef, yaa and taa marbuta folded, diacritics and
 * tatweel removed, Arabic question mark mapped to "?", apostrophes dropped
 * ("don't" -> "dont"), stretched letters cut to one ("تمااام" -> "تمام").
 */
export function normalizeIntentText(text: string): string {
  return defaultArabicNormalizer
    // A line break ends a clause; the search normalizer would fold it into a space.
    .normalizeForSearch(text.replace(/[\r\n]+/g, ` ${BOUNDARY} `))
    .replace(/['’]/g, '')
    .replace(/(\p{L})\1{2,}/gu, '$1')
    .replace(/[.,!;:]+/g, ` ${BOUNDARY} `)
    .replace(/[^\p{L}\p{N}?,]+/gu, ' ')
    .replace(/\?/g, ' ? ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ARABIC_LETTER = /\p{Script=Arabic}/u;

/** Whether a word opens with the article; in الغي and الغاء the "ال" is part of the root. */
function hasArticle(word: string): boolean {
  return word.startsWith('ال') && !word.startsWith('الغ');
}

/**
 * Arabic words carry attached particles, so each Arabic token may take the
 * article (سعر also matches السعر), and the
 * first one may also take "and/so" plus "with/for" (والسعر, بالسعر, للطلب).
 * A phrase that starts with a negation takes only "and/so": "لما" is "when".
 */
function tokenPattern(token: string, position: number, negationFirst: boolean): string {
  const exact = token.startsWith('=');
  const bare = exact ? token.slice(1) : token;
  const open = bare.endsWith('*');
  const stem = normalizeIntentText(open ? bare.slice(0, -1) : bare);
  const body = open ? `${escapeRegExp(stem)}[^\\s?,]*` : escapeRegExp(stem);
  if (exact || !ARABIC_LETTER.test(stem)) return body;
  const article = hasArticle(stem) ? '' : '(?:ال)?';
  if (position > 0) return `${article}${body}`;
  if (negationFirst) return `[وف]?${body}`;
  // A short stem with a bare "with/for" glued on is usually another word (ارد -> بارد).
  if (stem.length <= 3) return `[وف]?(?:بال|لل|ال)?${body}`;
  return `[وف]?(?:بال|لل|ب|ل)?${article}${body}`;
}

function phrasePattern(phrase: string): string {
  const tokens = phrase.split(/\s+/).filter(Boolean);
  const negationFirst = NEGATORS.has(normalizeIntentText(tokens[0] ?? ''));
  return tokens.map((token, position) => tokenPattern(token, position, negationFirst)).join(' ');
}

interface CompiledCue {
  readonly dialect: LexiconDialect;
  readonly cue: IntentCue;
  readonly pattern: RegExp;
}

function compilePacks(packs: readonly DialectPack[]): CompiledCue[] {
  const compiled: CompiledCue[] = [];
  for (const pack of packs) {
    for (const cue of INTENT_CUES) {
      const phrases = pack.phrases[cue] ?? [];
      if (phrases.length === 0) continue;
      const alternatives = [...new Set(phrases.map(phrasePattern))]
        .toSorted((a, b) => b.length - a.length)
        .join('|');
      compiled.push({ dialect: pack.dialect, cue, pattern: new RegExp(`(?<=^| )(?:${alternatives})(?= |$)`, 'gu') });
    }
  }
  return compiled;
}

const COMPILED = compilePacks(DIALECT_PACKS);
const NO_PROBLEM = new RegExp(
  `(?<=^| )(?:${NO_PROBLEM_PHRASES.map((phrase) => escapeRegExp(normalizeIntentText(phrase))).join('|')})(?= |$)`,
  'gu'
);

/** Words after which "ما" means "before/until/whenever", not "not" ("قبل ما اطلب"). */
const MA_CONJUNCTIONS: ReadonlySet<string> = new Set(['قبل', 'بعد', 'لحد', 'لغايه', 'زي', 'كل', 'اول']);

interface Token {
  readonly text: string;
  readonly start: number;
}

/** "ومش", "فما": the negation with "and/so" attached. Returns "" for any other word. */
function bareNegator(token: string): string {
  if (NEGATORS.has(token)) return token;
  const stripped = token.replace(/^[وف]/u, '');
  return stripped !== token && NEGATORS.has(stripped) ? stripped : '';
}

/** Words after which "لا" is the interjection "no", not a negated verb ("لا انا عايز"). */
const LA_INTERJECTION_BEFORE: ReadonlySet<string> = new Set([
  'انا', 'احنا', 'انت', 'انتو', 'انتي', 'هو', 'هي', 'خلاص', 'يا', 'والله', 'طبعا', 'شكرا'
]);
const HYPOTHETICAL: ReadonlySet<string> = new Set(['لو', 'اذا', 'ان', 'بعدين', 'لاحقا', 'if', 'later', 'incase']);

function tokensOf(text: string, offset = 0): Token[] {
  return [...text.matchAll(/\S+/g)].map((match) => ({ text: match[0], start: match.index + offset }));
}

function isEdge(token: Token): boolean {
  return token.text === BOUNDARY || token.text === '?';
}

interface Clause {
  readonly words: readonly string[];
  readonly question: boolean;
}

/** The clause around `index`: from the last boundary before it to the first one after it. */
function clauseAt(normalized: string, index: number): Clause {
  const tokens = tokensOf(normalized);
  const start = tokens.findLastIndex((token) => token.start < index && isEdge(token)) + 1;
  const endIndex = tokens.findIndex((token) => token.start >= index && isEdge(token));
  const end = endIndex === -1 ? tokens.length : endIndex;
  const words = tokens.slice(start, end).map((token) => token.text);
  const question = tokens[end]?.text === '?' || QUESTION_OPENERS.has(words[0] ?? '');
  return { words, question };
}

/**
 * Whether the word at `position` negates what follows. For an order the bare
 * "no" never does, and "لا" only does before a verb ("لا اريد", not "لا عايز").
 * "ما" asks "what" when it opens a question or comes before a noun with the
 * article ("ما الفرق"), and means "before/until" after a conjunction.
 */
function isNegator(tokens: readonly Token[], position: number, next: string, question: boolean, forOrder: boolean): boolean {
  const token = bareNegator(tokens[position]?.text ?? '');
  if (!token) return false;
  if (forOrder && token === 'no') return false;
  if (forOrder && token === 'لا') return /^[اينت]/u.test(next) && !LA_INTERJECTION_BEFORE.has(next);
  if (token !== 'ما') return true;
  if (position === 0 && question) return false;
  if (hasArticle(next)) return false;
  return !MA_CONJUNCTIONS.has(tokens[position - 1]?.text ?? '');
}

/**
 * The negation that governs the match at `index`, if any: the word right
 * before it once wanting, articles and intensifiers are passed, or, for an
 * order, a wide negation one word further back. Never across a clause.
 */
function negationBefore(normalized: string, index: number, phrase: string, forOrder: boolean): Token | undefined {
  const tokens = tokensOf(normalized.slice(0, index));
  const clause = tokens.slice(tokens.findLastIndex(isEdge) + 1);
  const { question } = clauseAt(normalized, index);
  const nextAfter = (position: number): string => clause[position + 1]?.text ?? phrase.split(' ')[0] ?? '';
  let position = clause.length - 1;
  while (position >= 0 && PASS_THROUGH.has(clause[position]?.text ?? '')) position -= 1;
  if (position < 0) return undefined;
  if (isNegator(clause, position, nextAfter(position), question, forOrder)) return clause[position];
  const further = position - 1;
  if (
    forOrder &&
    further >= 0 &&
    WIDE_NEGATORS.has(bareNegator(clause[further]?.text ?? '')) &&
    isNegator(clause, further, nextAfter(further), question, forOrder)
  ) {
    return clause[further];
  }
  return undefined;
}

function startsWithNegator(phrase: string): boolean {
  return bareNegator(phrase.split(' ')[0] ?? '') !== '';
}

interface CueHit {
  readonly cue: IntentCue;
  readonly dialect: LexiconDialect;
  readonly phrase: string;
  readonly start: number;
}

function evidenceFor(hit: CueHit): IntentEvidence[] {
  return CUE_WEIGHTS[hit.cue].map(({ label, weight, sign }) => ({ label, weight, sign, cue: hit.cue, dialect: hit.dialect, phrase: hit.phrase }));
}

interface RawMatch {
  readonly cue: IntentCue;
  readonly dialect: LexiconDialect;
  readonly phrase: string;
  readonly start: number;
  readonly ownNegation: boolean;
  readonly negation?: Token;
}

/**
 * Signed evidence for one customer message. Each cue counts once per message,
 * through its longest matching phrase.
 */
export function extractIntentEvidence(text: string): IntentEvidence[] {
  const normalized = normalizeIntentText(text).replace(NO_PROBLEM, BOUNDARY);
  if (!normalized) return [];

  const matches: RawMatch[] = [];
  for (const { dialect, cue, pattern } of COMPILED) {
    for (const match of normalized.matchAll(pattern)) {
      const ownNegation = startsWithNegator(match[0]);
      const negation = ownNegation ? undefined : negationBefore(normalized, match.index, match[0], FLIP_ON_NEGATION.has(cue));
      matches.push({ cue, dialect, phrase: match[0], start: match.index, ownNegation, negation });
    }
  }
  // "مش عايز الغي": the negation belongs to the cancel, so "مش عايز" is no
  // withdrawal either, and "مش غالي عايز اطلب" keeps the order.
  const spentNegations = new Set(
    matches.filter((match) => match.negation && DROP_ON_NEGATION.has(match.cue)).map((match) => match.negation?.start)
  );
  const concerned = matches.some((match) => CONCERN_CUES.has(match.cue) && match.cue !== 'cancellation' && !match.negation);

  const hits = new Map<IntentCue, CueHit>();
  const record = (hit: CueHit): void => {
    const current = hits.get(hit.cue);
    // The longest phrase is the most specific one, and its pack names the dialect.
    if (!current || hit.phrase.length > current.phrase.length) hits.set(hit.cue, hit);
  };
  for (const match of matches) {
    const { cue, dialect, phrase, start } = match;
    if (cue === 'soft_exit' && match.ownNegation && spentNegations.has(start)) continue;
    const negation = FLIP_ON_NEGATION.has(cue) && spentNegations.has(match.negation?.start) ? undefined : match.negation;
    if (negation && DROP_ON_NEGATION.has(cue)) continue;
    if (negation && FLIP_ON_NEGATION.has(cue)) {
      record({ cue: 'soft_exit', dialect, phrase: `${negation.text} ${phrase}`, start: negation.start });
      continue;
    }
    if ((cue === 'cancellation' || cue === 'deferral') && !concerned) {
      // "can I cancel later if I need to?" asks about the policy before buying.
      const clause = clauseAt(normalized, start);
      if (clause.question && clause.words.some((word) => HYPOTHETICAL.has(word))) {
        if (cue === 'cancellation') record({ cue: 'evaluation', dialect, phrase, start });
        continue;
      }
    }
    record({ cue, dialect, phrase, start });
  }

  // Warranty and returns: a question is evaluation; next to a complaint it is a concern.
  const assurance = hits.get('assurance');
  if (assurance) {
    const concernHit = [...hits.keys()].some((cue) => CONCERN_CUES.has(cue));
    if (concernHit || !clauseAt(normalized, assurance.start).question) hits.delete('assurance');
  }

  const evidence = [...hits.values()].flatMap(evidenceFor);
  const hasBuyingCue = evidence.some((entry) => entry.label === 'buy' && entry.sign === 1 && !AMPLIFIER_CUES.has(entry.cue));
  return hasBuyingCue ? evidence : evidence.filter((entry) => !AMPLIFIER_CUES.has(entry.cue));
}

export interface IntentScore {
  readonly buy: number;
  readonly churn: number;
  readonly evidence: IntentEvidence[];
}

export function sumEvidence(evidence: readonly IntentEvidence[]): { buy: number; churn: number } {
  let buy = 0;
  let churn = 0;
  for (const entry of evidence) {
    const value = entry.sign * entry.weight;
    if (entry.label === 'buy') buy += value;
    else churn += value;
  }
  return { buy: Math.round(buy * 1000) / 1000, churn: Math.round(churn * 1000) / 1000 };
}

export function scoreIntent(text: string): IntentScore {
  const evidence = extractIntentEvidence(text);
  return { ...sumEvidence(evidence), evidence };
}

/**
 * Message-level label. The thresholds come from
 * `bun run eval:intent-lexicon --write` over tests/fixtures/intent-dialect.
 */
export function classifyIntent(score: { buy: number; churn: number }, thresholds: IntentThresholds = INTENT_THRESHOLDS): IntentLabel {
  if (score.churn >= thresholds.churn && score.churn > score.buy) return 'churn';
  if (score.buy >= thresholds.buy) return 'buy';
  return 'neutral';
}
