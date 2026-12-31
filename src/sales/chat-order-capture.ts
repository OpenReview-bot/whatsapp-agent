import { normalizeAlif, normalizeNumerals, normalizeTaaMarbuta, normalizeYaa, removeDiacritics } from '../domain/arabic-normalizer';
import type { CatalogItem, SalesDialect } from './types';

/**
 * #945: a customer who wants to buy can place a cash-on-delivery order in the chat. The flow is a
 * fixed state machine, never the model: pick one catalog item, a quantity, an exact yes to a summary
 * priced from the catalog, then a name and an address. Stock is only checked, never reserved, and no
 * delivery date is ever promised. Inspired by FareedKhan-dev/agentic-whatsapp-ai (MIT).
 */
export type CaptureStep = 'item' | 'quantity' | 'confirm' | 'name' | 'address';

export interface CaptureState {
  readonly step: CaptureStep;
  /** The item being ordered; absent only while the customer picks among candidates. */
  readonly sku?: string;
  readonly candidates?: readonly string[];
  readonly quantity?: number;
  /** The unit price and currency the last summary showed; the yes accepts exactly these. */
  readonly quotedUnitCents?: number;
  readonly quotedCurrency?: string;
  readonly customerName?: string;
  /** Replies in a row the current step could not read; the capture stops after MAX_MISSES. */
  readonly misses: number;
  readonly startedAt: number;
  readonly updatedAt: number;
}

export interface CapturedOrder {
  readonly sku: string;
  readonly itemName: string;
  readonly quantity: number;
  readonly unitCents: number;
  readonly totalCents: number;
  readonly currency: string;
  readonly customerName: string;
  readonly address: string;
}

export interface CaptureCatalog {
  /** Active catalog rows that match the customer's words, best first. */
  search(text: string): readonly CatalogItem[];
  get(sku: string): CatalogItem | undefined;
}

export interface CaptureStepResult {
  /** The state to keep; null ends the capture (done, declined, refused or abandoned). */
  readonly state: CaptureState | null;
  readonly reply: string;
  readonly order?: CapturedOrder;
}

export const CAPTURE_TTL_MS = 30 * 60_000;
export const MAX_QUANTITY = 20;
export const MAX_MISSES = 3;
export const MAX_CANDIDATES = 3;
const NAME_CHARS = { min: 2, max: 80 };
const ADDRESS_CHARS = { min: 10, max: 300 };

const fold = (text: string): string =>
  normalizeTaaMarbuta(normalizeYaa(normalizeAlif(removeDiacritics(normalizeNumerals(text))))).toLowerCase().replace(/\s+/g, ' ').trim();
const EDGE = new Set(['.', '!', '?', ',', '؟', '،', '؛', ' ']);
/** The folded reply without punctuation at either end, trimmed by index so long runs stay linear. */
function bare(text: string): string {
  const folded = fold(text);
  let start = 0;
  let end = folded.length;
  while (start < end && EDGE.has(folded.charAt(start))) start += 1;
  while (end > start && EDGE.has(folded.charAt(end - 1))) end -= 1;
  return folded.slice(start, end);
}

const ORDER_INTENT = [
  /(عايز|عاوز|عايزه|عاوزه|محتاج|حابب|حاب|ابغى|ابغي|ودي)\s+(ا|أ)?(طلب|اطلب|اشتري|شتري|اخد|اجيب)/u,
  /(ممكن|عايز|عاوز)\s+(ا|أ)?طلب/u,
  /(اطلب|هطلب|حطلب)\s+(لي|ليا)?/u,
  /\b(i\s+)?(want|would\s+like|'d\s+like)\s+to\s+(order|buy|purchase)\b/i,
  /\b(can|could)\s+i\s+(order|buy)\b/i,
  /\bplace\s+(an\s+)?order\b/i,
];
// Asking about an existing order or cancelling one belongs to other lanes.
const NOT_NEW_ORDER = [
  /(فين|وصل|حال[هة]|الغ|إلغ|كنسل|رقم)\s*(ال)?(طلب|اوردر|أوردر)/u, /\b(cancel|track|where\s+is|status\s+of)\b/i,
  // "I don't want to order" is a refusal, whatever follows it.
  /(مش|مو|ما|مب)\s*(عايز|عاوز|عايزه|عاوزه|محتاج|حابب|حاب|ابغي|ابي)\s+(ا)?(طلب|اطلب|اشتري|شتري)/u,
  /\b(don'?t|do\s+not|doesn'?t|won'?t|wouldn'?t|never|not)\s+(want|need|like|going)\s+to\s+(order|buy|purchase)\b/i,
];

/** True when the customer asks to place a new order. */
export function detectOrderIntent(text: string): boolean {
  const folded = fold(text);
  if (!folded || NOT_NEW_ORDER.some((pattern) => pattern.test(folded))) return false;
  return ORDER_INTENT.some((pattern) => pattern.test(folded));
}

const NUMBER_WORDS: Record<string, number> = {
  واحد: 1, واحده: 1, حبه: 1, اتنين: 2, اثنين: 2, اثنان: 2, حبتين: 2, تلاته: 3, ثلاثه: 3, تلات: 3, ثلاث: 3,
  اربعه: 4, اربع: 4, خمسه: 5, خمس: 5, سته: 6, ست: 6, سبعه: 7, سبع: 7, تمانيه: 8, ثمانيه: 8, تمن: 8,
  تسعه: 9, تسع: 9, عشره: 10, عشر: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

// Words that start a number past ten; a reply with one is never read as its last unit ("twenty one" is not 1).
const LARGER_NUMBERS = /(^|[^\p{L}])(و|ب)?((عشر|ثلاث|تلات|اربع|خمس|ست|سبع|تمان|ثمان|تسع)(ين|ون)|ميه|مايه|مية|مائه|مئه|الف|احد\s+عشر|اثن[اي]\s+عشر|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|eleven|twelve|dozen|[a-z]+teen)([^\p{L}]|$)/u;

/** A quantity from 1 to MAX_QUANTITY, in digits or words; signs, fractions and two different numbers read as none. */
export function parseQuantity(text: string): number | undefined {
  const folded = fold(text).replace(/٫/gu, '.');
  if (LARGER_NUMBERS.test(folded) || /[-+−]\s*\d|\d\s*[.,]\s*\d/u.test(folded)) return undefined;
  const found = new Set<number>();
  for (const match of folded.matchAll(/\d+/g)) found.add(Number(match[0]));
  for (const word of folded.split(/[^\p{L}]+/u)) {
    const stem = word.replace(/^(و|ب|ال)/u, '');
    const value = NUMBER_WORDS[word] ?? NUMBER_WORDS[stem];
    if (value !== undefined) found.add(value);
  }
  if (found.size !== 1) return undefined;
  const [value] = [...found];
  return value !== undefined && Number.isInteger(value) && value >= 1 && value <= MAX_QUANTITY ? value : undefined;
}

/** The reply with an item's own name taken out, so "Model 2 bag" never reads as two of it. */
const withoutName = (text: string, name: string): string => fold(text).split(fold(name)).join(' ');

const YES = new Set(['ايوه', 'ايوا', 'ايو', 'اه', 'ااه', 'نعم', 'تمام', 'اكد', 'اكيد', 'موافق', 'اوكي', 'ok', 'okay', 'yes', 'yep', 'yeah', 'confirm', 'confirmed', 'sure']);
const NO = new Set(['لا', 'لأ', 'لاء', 'لا شكرا', 'مش عايز', 'مش عاوز', 'بلاش', 'no', 'nope', 'no thanks']);
const STOP = [/^(خلاص|الغ[يى]|الغي?ه|كنسل|سيبك|انس[يى]|مش عايز|مش عاوز|بلاش|stop|cancel|never ?mind|forget it)(?![\p{L}])/u];

/** An exact yes: the whole reply is one of the yes words, so "yes but change the size" is not one. */
export const isExactYes = (text: string): boolean => YES.has(bare(text));
const isNo = (text: string): boolean => NO.has(bare(text));
const isStop = (text: string): boolean => STOP.some((pattern) => pattern.test(bare(text)));

const money = (cents: number, currency: string): string => `${(cents / 100).toFixed(2)} ${currency}`;
const inStock = (item: CatalogItem): boolean => item.active !== false && item.stockCount > 0;

type Words = (ar: string, en: string) => string;
const wordsFor = (dialect: SalesDialect): Words => (ar, en) => (dialect === 'en' ? en : ar);

function summary(item: CatalogItem, quantity: number, t: Words): string {
  const total = money(item.priceCents * quantity, item.currency);
  return t(
    `${quantity} × ${item.name} = ${total}، والدفع كاش عند الاستلام. أأكد الطلب؟ رد بـ "أيوه" أو "لا".`,
    `${quantity} × ${item.name} = ${total}, cash on delivery. Shall I confirm the order? Reply "yes" or "no".`,
  );
}

const outOfStock = (item: CatalogItem, t: Words): string =>
  t(`${item.name} مش متوفر دلوقتي، فمش هقدر أسجّل الطلب. تحب أشوفلك حاجة تانية؟`,
    `${item.name} is out of stock right now, so I can't take the order. Want me to suggest something else?`);

const quoteOf = (item: CatalogItem) => ({ quotedUnitCents: item.priceCents, quotedCurrency: item.currency });

/** #1130: the most this item can be ordered in one capture: the stock on hand, at most MAX_QUANTITY. */
const mostOf = (item: CatalogItem): number => Math.min(MAX_QUANTITY, Math.max(0, Math.floor(item.stockCount)));

const onlyAvailable = (item: CatalogItem, t: Words): string => {
  const most = mostOf(item);
  return most === 1
    ? t(`المتاح من ${item.name} دلوقتي حبة واحدة بس. أسجّلها؟ ابعت 1.`, `Only 1 ${item.name} is available right now. Send 1 to order it.`)
    : t(`المتاح من ${item.name} دلوقتي ${most} بس. تحب كام؟ ابعت رقم من 1 لـ ${most}.`,
      `Only ${most} of ${item.name} are available right now. How many would you like? Send a number from 1 to ${most}.`);
};

/** Back to the quantity step with the count on hand; the capture goes on instead of ending. */
function askSmaller(state: Pick<CaptureState, 'startedAt'>, item: CatalogItem, ctx: StepContext): CaptureStepResult {
  return { state: { sku: item.sku, step: 'quantity', misses: 0, startedAt: state.startedAt, updatedAt: ctx.now }, reply: onlyAvailable(item, ctx.t) };
}

interface StepContext { readonly text: string; readonly now: number; readonly catalog: CaptureCatalog; readonly t: Words }

function begin(item: CatalogItem, quantity: number | undefined, ctx: StepContext, startedAt = ctx.now): CaptureStepResult {
  if (!inStock(item)) return { state: null, reply: outOfStock(item, ctx.t) };
  const base = { sku: item.sku, misses: 0, startedAt, updatedAt: ctx.now };
  if (quantity === undefined) {
    return { state: { ...base, step: 'quantity' }, reply: ctx.t(`كام حبة من ${item.name}؟`, `How many of ${item.name} would you like?`) };
  }
  if (quantity > mostOf(item)) return askSmaller({ startedAt }, item, ctx);
  return { state: { ...base, step: 'confirm', quantity, ...quoteOf(item) }, reply: summary(item, quantity, ctx.t) };
}

/** Starts a capture from an order request, or returns null when no catalog item fits it. */
export function startCapture(text: string, now: number, catalog: CaptureCatalog, dialect: SalesDialect): CaptureStepResult | null {
  const ctx: StepContext = { text, now, catalog, t: wordsFor(dialect) };
  const matches = catalog.search(text).filter((item) => item.active !== false);
  const [first] = matches;
  if (!first) return null;
  if (matches.length === 1) return begin(first, parseQuantity(withoutName(text, first.name)), ctx);
  const candidates = matches.slice(0, MAX_CANDIDATES);
  const list = candidates.map((item, index) => `${index + 1}. ${item.name} (${money(item.priceCents, item.currency)})`).join('\n');
  return {
    state: { step: 'item', candidates: candidates.map((item) => item.sku), misses: 0, startedAt: now, updatedAt: now },
    reply: ctx.t(`تقصد أنهي واحد؟ رد بالرقم:\n${list}`, `Which one do you mean? Reply with the number:\n${list}`),
  };
}

function miss(state: CaptureState, ctx: StepContext, ask: string): CaptureStepResult {
  if (state.misses + 1 >= MAX_MISSES) {
    return { state: null, reply: ctx.t('وقفت الطلب دلوقتي. لو حابب تطلب تاني ابعتلي في أي وقت.', "I've stopped the order for now. Message me any time to order again.") };
  }
  return { state: { ...state, misses: state.misses + 1, updatedAt: ctx.now }, reply: ask };
}

/** A reply that is only a list number ("2", "رقم 2", "the 2nd"), never a number inside a name. */
const listNumber = (text: string): number | undefined =>
  /^(رقم\s*|no\.?\s*|number\s*|#\s*)?\d+(st|nd|rd|th)?$/u.test(bare(text)) ? Number(bare(text).replace(/\D+/g, '')) : undefined;

function pickItem(state: CaptureState, ctx: StepContext): CaptureStepResult {
  const candidates = (state.candidates ?? []).flatMap((sku) => {
    const item = ctx.catalog.get(sku);
    return item ? [item] : [];
  });
  const reply = bare(ctx.text);
  const exact = candidates.filter((item) => fold(item.name) === reply);
  const number = listNumber(ctx.text);
  // Among names inside the reply, the longest wins when it holds the others ("bag large" over "bag").
  const inside = candidates.filter((item) => reply.includes(fold(item.name))).toSorted((a, b) => b.name.length - a.name.length);
  const [longest] = inside;
  const byName = longest && inside.every((other) => fold(longest.name).includes(fold(other.name))) ? longest : undefined;
  const item = exact.length === 1 ? exact[0] : number !== undefined ? candidates[number - 1] : byName;
  if (!item) return miss(state, ctx, ctx.t('رد برقم الصنف من القايمة.', 'Please reply with the item number from the list.'));
  return begin(item, undefined, ctx, state.startedAt);
}

function confirmOrder(state: CaptureState, item: CatalogItem, ctx: StepContext): CaptureStepResult {
  const quantity = state.quantity ?? 1;
  // Every summary shown is the one a later yes accepts, so the quote moves with it.
  if (!isExactYes(ctx.text)) {
    const asked = miss(state, ctx, summary(item, quantity, ctx.t));
    return asked.state ? { ...asked, state: { ...asked.state, ...quoteOf(item) } } : asked;
  }
  if (!inStock(item)) return { state: null, reply: outOfStock(item, ctx.t) };
  if (quantity > mostOf(item)) return askSmaller(state, item, ctx);
  // The price or currency moved since the summary: show the new one and ask again, never confirm the old one.
  if (item.priceCents !== state.quotedUnitCents || item.currency !== state.quotedCurrency) {
    return { state: { ...state, ...quoteOf(item), misses: 0, updatedAt: ctx.now }, reply: summary(item, quantity, ctx.t) };
  }
  return { state: { ...state, step: 'name', misses: 0, updatedAt: ctx.now }, reply: ctx.t('تمام. الاسم اللي هيستلم الطلب إيه؟', "Great. What name should the order be under?") };
}

const letters = (text: string): number => (text.match(/\p{L}/gu) ?? []).length;

function takeName(state: CaptureState, ctx: StepContext): CaptureStepResult {
  const name = ctx.text.replace(/\s+/g, ' ').trim();
  if (letters(name) < NAME_CHARS.min || name.length > NAME_CHARS.max) {
    return miss(state, ctx, ctx.t('ابعتلي الاسم بس لو سمحت.', 'Please send just the name.'));
  }
  return { state: { ...state, step: 'address', customerName: name, misses: 0, updatedAt: ctx.now }, reply: ctx.t('والعنوان بالتفصيل؟ (المنطقة، الشارع، رقم العمارة والشقة)', 'And the full delivery address? (area, street, building and flat)') };
}

function takeAddress(state: CaptureState, item: CatalogItem, ctx: StepContext): CaptureStepResult {
  const address = ctx.text.replace(/\s+/g, ' ').trim();
  if (letters(address) < ADDRESS_CHARS.min || address.length > ADDRESS_CHARS.max) {
    return miss(state, ctx, ctx.t('محتاج العنوان بالتفصيل عشان التوصيل.', 'I need the full address for delivery.'));
  }
  const quantity = state.quantity ?? 1;
  // Stock is checked again on the fresh catalog row right before the order is recorded, never reserved.
  if (!inStock(item)) return { state: null, reply: outOfStock(item, ctx.t) };
  if (quantity > mostOf(item)) return askSmaller(state, item, ctx);
  // The order keeps the price and currency the customer said yes to, whatever the catalog says now.
  const unitCents = state.quotedUnitCents ?? item.priceCents;
  const currency = state.quotedCurrency ?? item.currency;
  const order: CapturedOrder = {
    sku: item.sku, itemName: item.name, quantity, unitCents, totalCents: unitCents * quantity, currency,
    customerName: state.customerName ?? '', address,
  };
  return {
    state: null,
    order,
    reply: ctx.t(
      `تمام، طلبك اتسجل: ${quantity} × ${item.name} بإجمالي ${money(order.totalCents, order.currency)} كاش عند الاستلام. هنكلمك نأكد معاك ميعاد التوصيل.`,
      `Done, your order is in: ${quantity} × ${item.name}, ${money(order.totalCents, order.currency)} cash on delivery. We'll be in touch to arrange delivery.`,
    ),
  };
}

/** True when a kept capture is too old to continue; the caller drops it and routes the turn normally. */
export const captureExpired = (state: CaptureState, now: number): boolean => now - state.updatedAt > CAPTURE_TTL_MS;

/** Moves a live capture one step with the customer's reply. */
export function advanceCapture(state: CaptureState, text: string, now: number, catalog: CaptureCatalog, dialect: SalesDialect): CaptureStepResult {
  const ctx: StepContext = { text, now, catalog, t: wordsFor(dialect) };
  if (isStop(text) || isNo(text)) return { state: null, reply: ctx.t('تمام، لغيت الطلب ومسجلتش حاجة.', "Okay, I've dropped the order and placed nothing.") };
  if (state.step === 'item') return pickItem(state, ctx);
  const item = state.sku ? catalog.get(state.sku) : undefined;
  if (!item || item.active === false) {
    return { state: null, reply: ctx.t('الصنف ده مبقاش متاح، فوقفت الطلب.', 'That item is no longer available, so I stopped the order.') };
  }
  if (state.step === 'quantity') {
    const quantity = parseQuantity(text);
    const most = Math.max(1, mostOf(item));
    if (quantity === undefined) return miss(state, ctx, ctx.t(`ابعتلي العدد برقم من 1 لـ ${most}.`, `Please send a number from 1 to ${most}.`));
    // Asking again for more than is on hand counts as a miss, so a capture cannot loop for ever.
    if (inStock(item) && quantity > mostOf(item)) return miss(state, ctx, onlyAvailable(item, ctx.t));
    return begin(item, quantity, ctx, state.startedAt);
  }
  if (state.step === 'confirm') return confirmOrder(state, item, ctx);
  if (state.step === 'name') return takeName(state, ctx);
  return takeAddress(state, item, ctx);
}
