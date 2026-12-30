/**
 * #318 / #320: prices and discounts stated in a reply, checked against the turn's evidence
 * before an automatic send. The extractor errs towards finding a claim: a false positive
 * holds a reply for the owner, a false negative sends a wrong price.
 */
import type { ClaimGateTrace } from './types';

export interface CommercialClaim {
  kind: 'amount' | 'percent';
  /** Amounts in major units (5000 for 5,000 EGP); percents as 0 to 100. */
  value: number;
  /** ISO code when the reply names a currency next to the amount. */
  currency?: string;
  /** The words in the reply that state the claim, for the owner to see. */
  text: string;
  /** Where the claim starts in the reply, so it can be scoped to the SKU it is stated about. */
  index: number;
}

export interface SkuEvidence {
  amounts: Array<{ value: number; currency: string }>;
  percents: number[];
}

export interface ClaimEvidence {
  requireSku?: boolean;
  amounts: Array<{ value: number; currency: string }>;
  percents: number[];
  /**
   * Optional per-SKU evidence keyed by uppercased SKU. When a reply names one or more SKUs,
   * amounts and percents must match the named SKU's evidence rather than another product's.
   */
  bySku?: Record<string, SkuEvidence>;
  /**
   * The promises an official fact or an owner rule allows this turn: a reply may make these without
   * waiting for the owner. Anything else still waits, so an empty list holds every promise.
   */
  commitments?: Commitment[];
  /**
   * Values the owner approved in advance in a rule that fired this turn (#321). They are not
   * SKU-scoped catalog facts, so SKU scoping never empties them; a claim they back exactly
   * (amount and currency, or percent) does not wait for the owner.
   */
  ownerAmounts?: Array<{ value: number; currency?: string; source?: string }>;
  ownerPercents?: Array<number | { value: number; source?: string }>;
  /**
   * #320: official BrandBrain facts the owner pinned for customer use, each already checked
   * current and official by its builder. A fact amount backs a claim only exactly, and a
   * currency-less fact amount backs only a currency-less claim; a fact naming a SKU backs
   * only claims stated about that SKU.
   */
  facts?: FactEvidence[];
  /**
   * #320: the turn's computed multi-item offer. Its total backs a claim only when the lines
   * compose atomically (they sum to the subtotal, and the discount yields the total) and the
   * reply's named SKUs cover every line.
   */
  bundle?: BundleEvidence;
  /** #320: promises backed by a named source: an official fact or an owner rule that fired. */
  commitmentSources?: Array<{ commitment: Commitment; source: string }>;
}

/** One approved official fact's commercial content, labelled with its source and version. */
export interface FactEvidence {
  /** `brandbrain:<sourceId>@<versionId>` */
  source: string;
  /** The SKU the fact is about, when it names one; scoped facts back only that SKU's claims. */
  sku?: string;
  amounts: Array<{ value: number; currency?: string }>;
  percents: number[];
  commitments: Commitment[];
  /** #1078: the fact's own text, carried only when citations are on, so a claim can quote it. */
  excerpt?: string;
  /** #1078: where in the source that text sits; absent when the store recorded none. */
  location?: string;
}

/** A computed bundle offer: documented lines, their subtotal, and the discounted total. */
export interface BundleEvidence {
  skus: string[];
  currency: string;
  lines: Array<{ sku: string; value: number }>;
  subtotal?: number;
  total: number;
  discountPct?: number;
}

const NUMBER = /(\d{1,3}(?:[,٬]\d{3})+|\d+)(?:[.٫](\d+))?/g;
const MULTIPLIER = /^\s*(k|K|ألف|الف|آلاف|الاف|ألاف|مليون|ملايين)(?![\p{L}\p{N}])/u;
const PERCENT_AFTER = /^\s*(?:%|٪|في\s*ال(?:مية|مئة|مائة|ميه)|بالمية|(?:percent|per\s*cent|pct)(?![\p{L}]))/iu;
/** Currency words and codes, longest first, with the ISO code each one means. */
const CURRENCIES: Array<[RegExp, string]> = [
  [/^(?:جنيه(?:ات|ا)?|جنية|ج\.م|جم|ج|EGP|L\.?E)/iu, 'EGP'],
  [/^(?:ريال(?:ات)?\s*قطري|ر\.ق|QAR)/iu, 'QAR'],
  [/^(?:ريال(?:ات)?|ر\.س|SAR)/iu, 'SAR'],
  [/^(?:دراهم|درهم|AED)/iu, 'AED'],
  [/^(?:دولار(?:ات)?|USD|\$)/iu, 'USD'],
  [/^(?:يورو|euros?|EUR|€)/iu, 'EUR'],
  [/^(?:GBP|£|sterling)/iu, 'GBP'],
];
const CURRENCY_BEFORE = /(\$|€|£|EGP|SAR|AED|QAR|USD|EUR|GBP)\s*$/iu;
const PRICE_WORD_BEFORE = /(?:بكام|بسعر|سعر\S*|السعر|الإجمالي|الاجمالي|الصافي|التكلفة|تكلفت\S*|هيكلف\S*|هتدفع\S*|ميزاني\S*|(?:^|\s)و?(?:بقت|بقى|هتبقى|هتبقي|هيبقى|بدل)|(?:^|\s)بـ?|(?<![\p{L}])(?:price|total|cost|budget)s?(?:\s+(?:is|are|will\s+be|of))?(?:\s+(?:only|just))?|(?<![\p{L}])(?:will\s+be|cost\s+you|for|pay)|['’]ll\s+(?:cost\s+you|be))\s*[:：]?\s*$/iu;
const DISCOUNT_WORD_BEFORE = /(?:خصم|تخفيض|discount)(?:\s+(?:بنسبة|قدره|قيمته|حوالي|of))?\s*$/iu;
const WORD_END = /^(?![\p{L}\p{N}])/u;
/** A count or a length after the number ("for 2 people", "بعد 3 أيام") is not a price. */
const UNIT_AFTER = /^\s*(?:people|persons?|guests?|days?|hours?|minutes?|weeks?|months?|years?|items?|pieces?|أيام|ايام|يوم|ساع[ةه]|ساعات|دقيق[ةه]|دقايق|دقائق|أسبوع|اسبوع|أسابيع|شهر|شهور|سن[ةه]|سنين|أشخاص|اشخاص|شخص|نفر|أفراد|افراد|قطع[ةه]?)(?![\p{L}])/iu;
/** "20 off" names an amount taken off. */
const OFF_AFTER = /^\s*off(?![\p{L}])/iu;
/** "pounds" names Egyptian and British pounds alike, so it marks an amount without saying which. */
const POUNDS_AFTER = /^\s*pounds?(?![\p{L}])/iu;

/** The currency named right after an amount, as an ISO code and the matched length. */
function currencyAfter(rest: string): { code: string; length: number } | undefined {
  const lead = /^\s*/.exec(rest)?.[0].length ?? 0;
  for (const [pattern, code] of CURRENCIES) {
    const match = pattern.exec(rest.slice(lead));
    if (match && WORD_END.test(rest.slice(lead + match[0].length))) return { code, length: lead + match[0].length };
  }
  return undefined;
}

function currencyCode(token: string): string {
  return CURRENCIES.find(([pattern]) => pattern.test(token))?.[1] ?? token.toUpperCase();
}
const BEFORE_WINDOW = 16;

const MULTIPLIER_VALUE: Record<string, number> = {
  k: 1_000, K: 1_000, ألف: 1_000, الف: 1_000, آلاف: 1_000, الاف: 1_000, ألاف: 1_000, مليون: 1_000_000, ملايين: 1_000_000,
};

/** Arabic-Indic and Persian digits become ASCII; each is one character, so positions stay the same. */
function asciiDigits(text: string): string {
  return text.replace(/[٠-٩۰-۹]/g, (digit) => String((digit.codePointAt(0) ?? 0) & 0xf));
}

function numberValue(whole: string, fraction: string | undefined): number {
  return Number(`${whole.replace(/[,٬]/g, '')}${fraction ? `.${fraction}` : ''}`);
}

export function extractCommercialClaims(text: string): CommercialClaim[] {
  const normalized = asciiDigits(text);
  const claims: CommercialClaim[] = [];
  for (const match of normalized.matchAll(NUMBER)) {
    const start = match.index;
    let end = start + match[0].length;
    const before = normalized.slice(Math.max(0, start - BEFORE_WINDOW), start);
    let value = numberValue(match[1] ?? '0', match[2]);

    const multiplier = MULTIPLIER.exec(normalized.slice(end));
    if (multiplier?.[1]) {
      value *= MULTIPLIER_VALUE[multiplier[1]] ?? 1;
      end += multiplier[0].length;
    }

    const percent = PERCENT_AFTER.exec(normalized.slice(end));
    if (percent) {
      claims.push({ kind: 'percent', value, text: text.slice(start, end + percent[0].length).trim(), index: start });
      continue;
    }
    const currency = currencyAfter(normalized.slice(end));
    if (currency) {
      claims.push({ kind: 'amount', value, currency: currency.code, text: text.slice(start, end + currency.length).trim(), index: start });
      continue;
    }
    const pounds = POUNDS_AFTER.exec(normalized.slice(end));
    if (pounds) {
      claims.push({ kind: 'amount', value, text: text.slice(start, end + pounds[0].length).trim(), index: start });
      continue;
    }
    const currencyBefore = CURRENCY_BEFORE.exec(before);
    if (currencyBefore?.[1]) {
      claims.push({
        kind: 'amount', value, currency: currencyCode(currencyBefore[1]),
        text: text.slice(start - currencyBefore[0].length, end).trim(), index: start,
      });
      continue;
    }
    if (DISCOUNT_WORD_BEFORE.test(before) && value <= 100) {
      claims.push({ kind: 'percent', value, text: text.slice(start, end).trim(), index: start });
      continue;
    }
    if (OFF_AFTER.test(normalized.slice(end)) || (PRICE_WORD_BEFORE.test(before) && !UNIT_AFTER.test(normalized.slice(end)))) {
      claims.push({ kind: 'amount', value, text: text.slice(start, end).trim(), index: start });
    }
  }
  return claims;
}

const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.005;

/**
 * The claims the evidence does not hold. Matching is exact (to the cent for amounts), and an
 * amount that names a currency must name the evidence's currency.
 */
export function verifyCommercialClaims(claims: CommercialClaim[], evidence: ClaimEvidence): CommercialClaim[] {
  return claims.filter((claim) => claim.kind === 'percent'
    ? !evidence.percents.includes(claim.value)
    : !evidence.amounts.some((amount) => sameAmount(amount.value, claim.value) &&
      (!claim.currency || claim.currency === amount.currency.toUpperCase())));
}

/** #320: a promise in a reply that costs the business something if it is not true. */
export type Commitment = 'free' | 'guarantee' | 'refund' | 'same_day';

const COMMITMENTS: Array<[Commitment, RegExp]> = [
  // English "free" counts next to what is given away or as "X is free", so "feel free", "free to choose"
  // and "sugar-free" do not.
  ['free', /مجان(?:ي|ا|اً|ًا|ية|يه)?(?![\p{L}])|ببلاش|(?:بدون|من\s+غير)\s+(?:مقابل|فلوس)|(?:مفيش|مافيش)\s+(?:أي\s+|اي\s+)?(?:مصاريف|رسوم|تكلف[ةه])|مش\s+هتدفع(?:ي|وا)?\s+(?:أي\s+|اي\s+)?(?:حاج[ةه]|مليم|فلوس)|(?:won't|will\s+not|doesn't|does\s+not)\s+cost\s+(?:you\s+)?(?:anything|a\s+(?:thing|penny|cent))|nothing\s+extra|(?:^|[.!?،,]\s*)free\s*(?:[!.]|$)|(?:بدون|من\s+غير)\s+(?:أي\s+|اي\s+)?(?:مصاريف|تكلف[ةه]|رسوم)|(?<![\p{L}-])free\s+(?:shipping|delivery|trial|gift|installation|consultation|session|returns?|exchanges?|of\s+charge|for\s+you)|for\s+free|(?:(?<![\p{L}])(?:is|are|it\s+is|will\s+be)|['’]s)\s+(?:totally\s+|completely\s+)?free(?![\p{L}-])(?!\s+to\s)|without\s+(?:any\s+)?(?:extra\s+|additional\s+)?(?:cost|charge|fee)s?(?![\p{L}])|on\s+the\s+house|(?<![\p{L}])on\s+us(?![\p{L}])|(?<![\p{L}])free\s+with(?![\p{L}])|(?<![\p{L}])get\s+(?:it|them)\s+(?:for\s+)?free(?![\p{L}])|(?<![\p{L}])zero\s+(?:\S+\s+)?(?:fees?|cost|charges?)(?![\p{L}])|(?<![\p{L}])waived(?![\p{L}])|(?:won't|will\s+not|don't|do\s+not)\s+charge\s+(?:you\s+)?(?:for|anything)|(?:التوصيل|الشحن|التركيب|توصيل|شحن|تركيب)\s+علينا|(?<![\p{L}])complimentary(?![\p{L}])|(?:at\s+)?no\s+(?:extra\s+|additional\s+)?(?:cost|charge)s?(?![\p{L}])/giu],
  // "ضمانك" (your assurance) is not a warranty, so the word must end at "ضمان" or "ضمانة"; up to two prefix
  // letters ("للضمان", "وبالضمان"). A bare "ضمن" means "within" or "includes", so the verb needs a prefix.
  ['guarantee', /(?<![\p{L}])[وفبل]{0,2}(?:ال)?ضمان(?:[ةه]|ات)?(?![\p{L}])|(?<![\p{L}])مضمون(?:ة|ه)?(?![\p{L}])|(?<![\p{L}])ضامن(?:ين|ة|ه)?(?![\p{L}])|(?<![\p{L}])(?:ب|ه)?[يت]ضمن\s*(?:لك|لكم|لكو)(?![\p{L}])|(?<![\p{L}])(?:ب[اأن]|ه[اأن]?|[اأن])ضمن(?:لك|لكم|لكو|ك)?(?![\p{L}])|(?<![\p{L}])(?:guarantee[ds]?|warrant(?:y|ies))(?![\p{L}])/giu],
  ['refund', /استرجاع|استرداد|(?<![\p{L}])(?:refund(?:s|ed)?|reimburse(?:s|d|ment)?)(?![\p{L}])|money[- ]back|فلوسك\s+(?:هت|ه)?ت?رجع|(?:هن|ن|هت|ت)رجع(?:لك|لكم|ك)\s+(?:ال)?(?:فلوس|مبلغ)/giu],
  // "النهاردة" and "اليوم" alone are too common; each counts with a delivery word next to it.
  ['same_day', /(?<![\p{L}])same[- ]day(?![\p{L}])|في\s+نفس\s+اليوم|(?:هت|هي|هن|ت|ي|ن)وصل\S*\s+(?:\S+\s+)?(?:ا?لنهارد[هةا]|انهارد[هةا]|اليوم(?![\p{L}]))|توصيل\s+(?:ا?لنهارد[هةا]|انهارد[هةا]|اليوم(?![\p{L}]))|(?<![\p{L}])(?:deliver(?:ed|s|y)?|ship(?:ped|s)?|dispatch(?:ed|es)?|arrives?|reach(?:es)?|get|have)\s+(?:\S+\s+){0,2}today(?![\p{L}])/giu],
];
/**
 * A promise right after one of these words is denied ("التوصيل مش مجاني", "there are no refunds"). "لا",
 * "no" and "not" deny only inside a sentence: opening a reply, alone or repeated, they answer the customer
 * ("لا لا مجاني" and "No it's free" mean "no, it's free"), so there they hold the reply for the owner.
 */
const NEGATION_BEFORE = /(?:(?:^|[\s،,.])(?:مش|مفيش|مافيش|ما\s*في|بدون|ليس|مو|non|without|isn't|aren't|can't|cannot|won't|don't|doesn't)|[\p{L}\p{N}](?<!(?:^|[\s،,.])(?:لا|no|not))\s+(?:لا|no|not)|[,،]\s*(?:no|not))\s+$/iu;
const NEGATION_WINDOW = 12;

/**
 * The promises a reply makes, once per kind, with the words that make each one. A kind counts when any
 * of its mentions is not denied: "الشحن مش مجاني بس التركيب مجاني" still promises something free.
 */
export function extractCommitments(text: string): Array<{ commitment: Commitment; text: string }> {
  // "مجانى" is the same word as "مجاني"; the swap keeps every position the same.
  const normalized = text.replace(/ى/g, 'ي');
  return COMMITMENTS.flatMap(([commitment, pattern]) => {
    for (const match of normalized.matchAll(pattern)) {
      if (!NEGATION_BEFORE.test(normalized.slice(Math.max(0, match.index - NEGATION_WINDOW), match.index))) {
        return [{ commitment, text: text.slice(match.index, match.index + match[0].length) }];
      }
    }
    return [];
  });
}

/** A currency word in a reply; with no digit-written amount it names a price in words ("بألفين جنيه"). */
const CURRENCY_WORD = /\S*\s*(?<![\p{L}])(?:جنيه(?:ات|ا)?|جنية|ريال(?:ات)?|دراهم|درهم|دولار(?:ات)?|يورو|EGP|SAR|AED|QAR|USD|EUR|GBP|pounds?|euros?|dollars?)(?![\p{L}])/iu;

/** "100%" without discount wording means "fully" ("أصلي 100%", "100% cotton"), not a price. */
const DISCOUNT_WORDING = /خصم|تخفيض|discount|(?<![\p{L}])off(?![\p{L}])/iu;

/**
 * #320: what a reply states commercially that nothing in the turn backs up. The moderator path has no
 * owner-approved prices yet, so every amount, every percentage and every promise (free, guarantee,
 * refund, same-day) needs the owner. A number the customer wrote backs nothing: a reply that repeats a
 * budget reads, and often acts, as a price the owner never set.
 */
export function unbackedCommercialClaims(replyText: string): string[] {
  return commercialClaimGate(replyText).unverified;
}

const SKU_TOKEN = /\bSKU[-_][A-Za-z0-9_-]{1,80}\b/gi;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface SkuMention {
  sku: string;
  start: number;
  end: number;
}

/** Every SKU the reply names, with positions: catalog SKUs the turn knows and SKU-shaped tokens. */
function skuMentions(replyText: string, knownSkus: string[]): SkuMention[] {
  const mentions: SkuMention[] = [];
  for (const match of replyText.matchAll(SKU_TOKEN)) {
    mentions.push({ sku: match[0].toUpperCase(), start: match.index, end: match.index + match[0].length });
  }
  for (const sku of knownSkus) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(sku)}(?![A-Za-z0-9_-])`, 'gi');
    for (const match of replyText.matchAll(pattern)) {
      if (!mentions.some((mention) => mention.start === match.index)) {
        mentions.push({ sku, start: match.index, end: match.index + match[0].length });
      }
    }
  }
  return mentions.toSorted((a, b) => a.start - b.start);
}

const SENTENCE_BREAK = /[.!?؟;\n،]/;

/**
 * The SKU a claim is stated about: the last SKU named before it in the same sentence, or the
 * first named after it in the same sentence ("5000 EGP for SKU-GOLD"). A claim with no SKU in
 * its sentence is unscoped, so a price stated about one product never backs another's.
 */
function claimScope(replyText: string, claim: CommercialClaim, mentions: SkuMention[]): string | undefined {
  let scoped: string | undefined;
  for (const mention of mentions) {
    if (mention.end > claim.index) break;
    if (!SENTENCE_BREAK.test(replyText.slice(mention.end, claim.index))) scoped = mention.sku;
  }
  if (scoped) return scoped;
  const claimEnd = claim.index + claim.text.length;
  for (const mention of mentions) {
    if (mention.start < claimEnd) continue;
    if (!SENTENCE_BREAK.test(replyText.slice(claimEnd, mention.start))) return mention.sku;
    break;
  }
  return undefined;
}

/** Candidate bundle totals: one documented amount per named SKU, all in one currency. */
function composedTotals(skus: string[], bySku: Record<string, SkuEvidence>): Array<{ value: number; currency: string }> {
  const currencies = new Set(skus.flatMap((sku) => (bySku[sku]?.amounts ?? []).map((amount) => amount.currency.toUpperCase())));
  const totals: Array<{ value: number; currency: string }> = [];
  for (const currency of currencies) {
    const choices = skus.map((sku) => (bySku[sku]?.amounts ?? []).filter((amount) => amount.currency.toUpperCase() === currency));
    if (choices.some((options) => options.length === 0)) continue;
    if (choices.reduce((count, options) => count * options.length, 1) > 128) continue;
    let sums = [0];
    for (const options of choices) sums = sums.flatMap((sum) => options.map((option) => sum + option.value));
    for (const value of sums) totals.push({ value, currency });
  }
  return totals;
}

/**
 * The turn's computed offer, checked before it may back anything: every line names a bundle
 * SKU, the lines sum to the subtotal, and the discount yields the total to the cent. A bundle
 * that does not compose atomically backs nothing.
 */
function soundBundle(bundle: BundleEvidence | undefined, bySku: Record<string, SkuEvidence> | undefined): BundleEvidence | undefined {
  if (!bundle || bundle.skus.length === 0 || bundle.lines.length !== bundle.skus.length) return undefined;
  const skus = bundle.skus.map((sku) => sku.trim().toUpperCase());
  if (new Set(skus).size !== skus.length) return undefined;
  const lines = bundle.lines.map((line) => ({ sku: line.sku.trim().toUpperCase(), value: line.value }));
  if (lines.some((line) => !skus.includes(line.sku) || !Number.isFinite(line.value) || line.value < 0)) return undefined;
  if (bySku && lines.some((line) => !(bySku[line.sku]?.amounts ?? []).some(
    (amount) => sameAmount(amount.value, line.value) && amount.currency.toUpperCase() === bundle.currency.toUpperCase()))) return undefined;
  const subtotal = lines.reduce((sum, line) => sum + line.value, 0);
  if (bundle.subtotal !== undefined && !sameAmount(bundle.subtotal, subtotal)) return undefined;
  const discount = bundle.discountPct ?? 0;
  if (discount < 0 || discount > 100) return undefined;
  if (!sameAmount(bundle.total, Math.round(subtotal * (1 - discount / 100) * 100) / 100)) return undefined;
  return { ...bundle, skus, lines, subtotal };
}

const CITATION_CHARS = 240;

/**
 * #1078: the part of a backing fact around the claim it backs, so the owner reads the line rather
 * than the whole document. Boundaries fall on whitespace, so no word is cut in half.
 */
function citationWindow(text: string, claim: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= CITATION_CHARS) return flat;
  const at = flat.toLowerCase().indexOf(claim.toLowerCase());
  if (at < 0) return `${flat.slice(0, CITATION_CHARS).trimEnd()}…`;
  let start = Math.max(0, at - Math.floor((CITATION_CHARS - claim.length) / 2));
  let end = Math.min(flat.length, start + CITATION_CHARS);
  start = Math.max(0, end - CITATION_CHARS);
  if (start > 0) {
    const forward = flat.indexOf(' ', start);
    const back = flat.lastIndexOf(' ', start);
    start = forward >= 0 && forward < at ? forward + 1 : back >= 0 ? back + 1 : start;
  }
  if (end < flat.length) {
    const space = flat.lastIndexOf(' ', end);
    if (space > at + claim.length) end = space;
  }
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

/**
 * #320: the same check, keeping both halves so the owner can see what was read and what held it.
 * The moderator path has no owner-approved values yet, so it passes no evidence and every claim is
 * unverified; a caller that holds catalog or offer evidence passes it and only the rest is held.
 */
export function commercialClaimGate(replyText: string, evidence?: ClaimEvidence): ClaimGateTrace {
  const discounting = DISCOUNT_WORDING.test(replyText);
  const amounts = extractCommercialClaims(replyText)
    .filter((claim) => claim.kind === 'amount' || claim.value !== 100 || discounting);
  const inWords = amounts.some((claim) => claim.kind === 'amount') ? undefined : CURRENCY_WORD.exec(replyText)?.[0].trim();
  const promises = extractCommitments(replyText);
  const claims = [...amounts.map((claim) => claim.text), ...(inWords ? [inWords] : []), ...promises.map((promise) => promise.text)];
  if (claims.length === 0) return { claims: [], unverified: [], evidence: [], records: [] };
  if (!evidence) {
    return {
      claims, unverified: claims, evidence: [],
      records: [
        ...amounts.map((claim) => ({
          claim: claim.text, kind: claim.kind, value: claim.value,
          ...(claim.currency ? { currency: claim.currency } : {}), verdict: 'unverified' as const,
        })),
        ...(inWords ? [{ claim: inWords, kind: 'words' as const, verdict: 'unverified' as const }] : []),
        ...promises.map((promise) => ({ claim: promise.text, kind: 'commitment' as const, verdict: 'unverified' as const })),
      ],
    };
  }

  const bySku = evidence.bySku;
  const knownSkus = bySku ? Object.keys(bySku) : [];
  const mentions = skuMentions(replyText, knownSkus);
  const mentionedKnown = [...new Set(mentions.map((mention) => mention.sku).filter((sku) => knownSkus.includes(sku)))];
  const bundle = soundBundle(evidence.bundle, bySku);
  // A bundle backs a total only when the reply names every line, or names none (the turn's own
  // offer stated as a total); naming some lines and stating the whole total is a partial bundle.
  const bundleCovered = bundle !== undefined &&
    (mentionedKnown.length === 0 || bundle.skus.every((sku) => mentionedKnown.includes(sku)));
  const bundleSource = bundle ? `bundle:${[...bundle.skus].toSorted().join('+')}` : undefined;
  const composed = mentionedKnown.length >= 2 && bySku ? composedTotals(mentionedKnown, bySku) : [];
  const composedSource = `bundle:${[...mentionedKnown].toSorted().join('+')}`;

  const catalogSource = (claim: CommercialClaim): string | undefined => {
    // Untyped numbers in minor/major units or an ambiguous currency never meet the moderated quote.
    if (evidence.requireSku && claim.kind === 'amount' && !claim.currency) return undefined;
    const matches = (scopedAmounts: Array<{ value: number; currency: string }>, scopedPercents: number[]): boolean => claim.kind === 'percent'
      ? scopedPercents.includes(claim.value)
      : scopedAmounts.some((amount) => sameAmount(amount.value, claim.value) &&
          (!claim.currency || claim.currency === amount.currency.toUpperCase()));
    if (!bySku) return matches(evidence.amounts, evidence.percents) ? 'catalog' : undefined;
    const scope = claimScope(replyText, claim, mentions);
    if (scope) {
      const scoped = Object.hasOwn(bySku, scope) ? bySku[scope] : undefined;
      return scoped && matches(scoped.amounts, scoped.percents) ? `catalog:${scope}` : undefined;
    }
    if (mentionedKnown.length === 1) {
      const [sku] = mentionedKnown;
      const scoped = sku ? bySku[sku] : undefined;
      return scoped && matches(scoped.amounts, scoped.percents) ? `catalog:${sku}` : undefined;
    }
    if (mentionedKnown.length === 0 && !evidence.requireSku && knownSkus.length === 1) {
      const [sku] = knownSkus;
      const scoped = sku ? bySku[sku] : undefined;
      return scoped && matches(scoped.amounts, scoped.percents) ? `catalog:${sku}` : undefined;
    }
    return undefined;
  };

  const bundleBacking = (claim: CommercialClaim): string | undefined => {
    if (claim.kind === 'percent') {
      return bundle && bundleCovered && bundle.discountPct !== undefined && bundle.discountPct === claim.value
        ? bundleSource : undefined;
    }
    if (evidence.requireSku && !claim.currency) return undefined;
    if (bundle && bundleCovered) {
      const currencyMatches = !claim.currency || claim.currency === bundle.currency.toUpperCase();
      if (currencyMatches && (sameAmount(claim.value, bundle.total) || sameAmount(claim.value, bundle.subtotal ?? -1))) {
        return bundleSource;
      }
    }
    return composed.some((total) => sameAmount(total.value, claim.value) &&
      (!claim.currency || claim.currency === total.currency)) ? composedSource : undefined;
  };

  const factBacking = (claim: CommercialClaim): string | undefined => {
    const scope = claimScope(replyText, claim, mentions);
    for (const fact of evidence.facts ?? []) {
      if (fact.sku && scope !== fact.sku) continue;
      const backed = claim.kind === 'percent'
        ? fact.percents.includes(claim.value)
        : fact.amounts.some((amount) => sameAmount(amount.value, claim.value) &&
            (amount.currency
              ? !claim.currency || claim.currency === amount.currency.toUpperCase()
              : !claim.currency));
      if (backed) return fact.source;
    }
    return undefined;
  };

  // #321: a value the owner approved in a rule that fired backs the claim it names exactly, beside
  // (never instead of) the turn's catalog evidence; anything else still waits.
  const ownerBacking = (claim: CommercialClaim): string | undefined => {
    if (claim.kind === 'percent') {
      for (const entry of evidence.ownerPercents ?? []) {
        const value = typeof entry === 'number' ? entry : entry.value;
        if (value === claim.value) return (typeof entry === 'number' ? undefined : entry.source) ?? 'owner-approved';
      }
      return undefined;
    }
    const match = (evidence.ownerAmounts ?? []).find((amount) => sameAmount(amount.value, claim.value) &&
      (!amount.currency || !claim.currency || claim.currency === amount.currency.toUpperCase()));
    return match ? match.source ?? 'owner-approved' : undefined;
  };

  // A promise is backed only by an official fact or an owner rule that allows that kind of promise
  // this turn; every other promise, and every price with no evidence, waits for the owner.
  const commitmentBacking = new Map<Commitment, string>();
  for (const commitment of evidence.commitments ?? []) commitmentBacking.set(commitment, 'official-fact');
  for (const fact of evidence.facts ?? []) {
    for (const commitment of fact.commitments) if (!commitmentBacking.has(commitment)) commitmentBacking.set(commitment, fact.source);
  }
  for (const entry of evidence.commitmentSources ?? []) commitmentBacking.set(entry.commitment, entry.source);

  // #1078: only a BrandBrain fact carries a document excerpt and a location; a catalog row, a
  // composed bundle and an owner rule keep their label, and nothing is invented for them.
  const citationFor = (source: string | undefined, claim: string): { excerpt?: string; location?: string } => {
    if (!source?.startsWith('brandbrain:')) return {};
    const fact = (evidence.facts ?? []).find((entry) => entry.source === source);
    if (!fact?.excerpt?.trim()) return {};
    return { excerpt: citationWindow(fact.excerpt, claim), ...(fact.location ? { location: fact.location } : {}) };
  };
  const records: NonNullable<ClaimGateTrace['records']> = [];
  const unverified: string[] = [];
  for (const claim of amounts) {
    const source = catalogSource(claim) ?? bundleBacking(claim) ?? factBacking(claim) ?? ownerBacking(claim);
    records.push({
      claim: claim.text, kind: claim.kind, value: claim.value,
      ...(claim.currency ? { currency: claim.currency } : {}),
      verdict: source ? 'verified' : 'unverified', ...(source ? { source } : {}),
      ...citationFor(source, claim.text),
    });
    if (!source) unverified.push(claim.text);
  }
  if (inWords) {
    records.push({ claim: inWords, kind: 'words', verdict: 'unverified' });
    unverified.push(inWords);
  }
  for (const promise of promises) {
    const source = commitmentBacking.get(promise.commitment);
    records.push({
      claim: promise.text, kind: 'commitment',
      verdict: source ? 'verified' : 'unverified', ...(source ? { source } : {}),
      ...citationFor(source, promise.text),
    });
    if (!source) unverified.push(promise.text);
  }

  const scopedSkus = mentionedKnown.length > 0 ? mentionedKnown : knownSkus.length === 1 && !evidence.requireSku ? knownSkus : [];
  const evidenceLabels: string[] = [];
  if (bySku) {
    for (const sku of scopedSkus) {
      for (const amount of bySku[sku]?.amounts ?? []) evidenceLabels.push(`${amount.value} ${amount.currency}`);
      for (const percent of bySku[sku]?.percents ?? []) evidenceLabels.push(`${percent}%`);
    }
  } else {
    for (const amount of evidence.amounts) evidenceLabels.push(`${amount.value} ${amount.currency}`);
    for (const percent of evidence.percents) evidenceLabels.push(`${percent}%`);
  }
  if (bundle && bundleCovered) evidenceLabels.push(`${bundleSource}: ${bundle.total} ${bundle.currency}`);
  for (const total of composed) evidenceLabels.push(`${composedSource}: ${total.value} ${total.currency}`);
  for (const fact of evidence.facts ?? []) {
    for (const amount of fact.amounts) evidenceLabels.push(`${fact.source}: ${amount.value}${amount.currency ? ` ${amount.currency}` : ''}`);
    for (const percent of fact.percents) evidenceLabels.push(`${fact.source}: ${percent}%`);
  }
  for (const amount of evidence.ownerAmounts ?? []) evidenceLabels.push(`owner-approved: ${amount.value}${amount.currency ? ` ${amount.currency}` : ''}`);
  for (const entry of evidence.ownerPercents ?? []) evidenceLabels.push(`owner-approved: ${typeof entry === 'number' ? entry : entry.value}%`);
  for (const commitment of commitmentBacking.keys()) evidenceLabels.push(`${commitment} allowed`);
  return { claims, unverified, records, evidence: evidenceLabels };
}

/** #320: the one-line verdict a surface shows beside a sent reply: how many claims the evidence
 * held, how many it blocked, which kinds of evidence backed the held ones, and whether a bundle
 * total composed atomically (a `bundle:` record exists only when every named line documented). */
export interface ClaimGateSummary {
  verified: number;
  blocked: number;
  evidenceKinds: string[];
  bundleAtomic: boolean;
}

export function summarizeClaimGate(trace: ClaimGateTrace): ClaimGateSummary {
  const records = trace.records ?? [];
  if (records.length === 0) {
    return {
      verified: trace.claims.length - trace.unverified.length,
      blocked: trace.unverified.length,
      evidenceKinds: [],
      bundleAtomic: false,
    };
  }
  const kinds = new Set<string>();
  let verified = 0;
  let blocked = 0;
  for (const record of records) {
    if (record.verdict === 'verified') {
      verified += 1;
      const kind = (record.source ?? '').split(':')[0];
      if (kind) kinds.add(kind);
    } else {
      blocked += 1;
    }
  }
  return { verified, blocked, evidenceKinds: [...kinds].toSorted(), bundleAtomic: kinds.has('bundle') };
}
