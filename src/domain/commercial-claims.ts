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
  ownerAmounts?: Array<{ value: number; currency?: string }>;
  ownerPercents?: number[];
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
      claims.push({ kind: 'percent', value, text: text.slice(start, end + percent[0].length).trim() });
      continue;
    }
    const currency = currencyAfter(normalized.slice(end));
    if (currency) {
      claims.push({ kind: 'amount', value, currency: currency.code, text: text.slice(start, end + currency.length).trim() });
      continue;
    }
    const pounds = POUNDS_AFTER.exec(normalized.slice(end));
    if (pounds) {
      claims.push({ kind: 'amount', value, text: text.slice(start, end + pounds[0].length).trim() });
      continue;
    }
    const currencyBefore = CURRENCY_BEFORE.exec(before);
    if (currencyBefore?.[1]) {
      claims.push({
        kind: 'amount', value, currency: currencyCode(currencyBefore[1]),
        text: text.slice(start - currencyBefore[0].length, end).trim(),
      });
      continue;
    }
    if (DISCOUNT_WORD_BEFORE.test(before) && value <= 100) {
      claims.push({ kind: 'percent', value, text: text.slice(start, end).trim() });
      continue;
    }
    if (OFF_AFTER.test(normalized.slice(end)) || (PRICE_WORD_BEFORE.test(before) && !UNIT_AFTER.test(normalized.slice(end)))) {
      claims.push({ kind: 'amount', value, text: text.slice(start, end).trim() });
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

/**
 * When a reply names one or more SKUs and SKU-scoped evidence is present, restrict amount and
 * percent matching to only the named SKU(s) so another product's price cannot back the reply.
 */
function scopeEvidenceForReply(replyText: string, evidence: ClaimEvidence): ClaimEvidence {
  const bySku = evidence.bySku;
  if (!bySku) return evidence;
  const knownSkus = Object.keys(bySku);
  if (knownSkus.length === 0) return evidence.requireSku ? { amounts: [], percents: [] } : evidence;

  const mentioned = new Set<string>();
  for (const match of replyText.matchAll(SKU_TOKEN)) {
    mentioned.add(match[0].toUpperCase());
  }
  for (const sku of knownSkus) {
    if (mentioned.has(sku)) continue;
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(sku)}(?![A-Za-z0-9_-])`, 'i');
    if (pattern.test(replyText)) mentioned.add(sku);
  }
  if (mentioned.size === 0 && !evidence.requireSku && knownSkus.length === 1) return evidence;
  if (mentioned.size !== 1) return { amounts: [], percents: [], commitments: evidence.commitments };
  const [sku] = mentioned;
  const scoped = sku && Object.hasOwn(bySku, sku) ? bySku[sku] : undefined;
  // Untyped numbers in minor/major units or an ambiguous currency never meet the moderated quote.
  const ambiguousCurrency = evidence.requireSku && extractCommercialClaims(replyText)
    .some((claim) => claim.kind === 'amount' && !claim.currency);
  const amounts = ambiguousCurrency ? [] : scoped?.amounts ?? [];
  return { amounts, percents: scoped?.percents ?? [], commitments: evidence.commitments };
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
  if (claims.length === 0) return { claims: [], unverified: [], evidence: [] };
  const scopedEvidence = evidence ? scopeEvidenceForReply(replyText, evidence) : undefined;
  // A promise is backed only by an official fact or an owner rule that allows that kind of promise this
  // turn; every other promise, and every price with no evidence, waits for the owner.
  const allowed = new Set(scopedEvidence?.commitments ?? []);
  const heldPromises = promises.filter((promise) => !allowed.has(promise.commitment)).map((promise) => promise.text);
  // #321: a value the owner approved in a rule that fired backs the claim it names exactly, beside
  // (never instead of) the turn's catalog evidence; anything else still waits.
  const ownerEvidence: ClaimEvidence = {
    amounts: (evidence?.ownerAmounts ?? []).map((amount) => ({ value: amount.value, currency: amount.currency ?? '' })),
    percents: evidence?.ownerPercents ?? []
  };
  const backedByOwner = (claim: CommercialClaim): boolean => claim.kind === 'percent'
    ? ownerEvidence.percents.includes(claim.value)
    : ownerEvidence.amounts.some((amount) => sameAmount(amount.value, claim.value) &&
        (!amount.currency || !claim.currency || claim.currency === amount.currency.toUpperCase()));
  const unverified = scopedEvidence
    ? [...verifyCommercialClaims(amounts, scopedEvidence).filter((claim) => !backedByOwner(claim)).map((claim) => claim.text), ...(inWords ? [inWords] : []), ...heldPromises]
    : claims;
  return {
    claims,
    unverified,
    evidence: scopedEvidence
      ? [
          ...scopedEvidence.amounts.map((amount) => `${amount.value} ${amount.currency}`),
          ...scopedEvidence.percents.map((percent) => `${percent}%`),
          ...ownerEvidence.amounts.map((amount) => `owner-approved: ${amount.value}${amount.currency ? ` ${amount.currency}` : ''}`),
          ...ownerEvidence.percents.map((percent) => `owner-approved: ${percent}%`),
          ...[...allowed].map((commitment) => `${commitment} allowed`)
        ]
      : [],
  };
}
