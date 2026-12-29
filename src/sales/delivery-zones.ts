/**
 * #969: the delivery fee for an area comes from the owner's zone table, matched by code. A name
 * the table does not hold, or one that fits two zones equally, gets no fee, never a guess.
 */
export interface DeliveryZone {
  id: string;
  name: string;
  aliases: string[];
  /** Minor units (piastres, halalas). */
  feeMinor: number;
  currency: string;
  /** Orders at or above this total ship free, when set. */
  freeAboveMinor?: number;
  estimatedMinutes?: number;
}

export type DeliveryQuote =
  | {
    outcome: 'quote';
    zoneId: string;
    zoneName: string;
    feeMinor: number;
    currency: string;
    freeAboveMinor?: number;
    estimatedMinutes?: number;
  }
  | { outcome: 'ambiguous'; candidates: string[] }
  | { outcome: 'unknown_area' };

const ARABIC_MARKS = /[\u064B-\u065F\u0670\u0640]/gu;
const LATIN_MARKS = /[\u0300-\u036F]/gu;
const NOT_WORD = /[^\p{L}\p{N}]+/gu;

/** One spelling for a place name: case, diacritics, Arabic letter variants and spacing folded. */
export function normalizeAreaName(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(LATIN_MARKS, '')
    .replace(ARABIC_MARKS, '')
    .replace(/[أإآٱ]/gu, 'ا')
    .replace(/ى/gu, 'ي')
    .replace(/ة/gu, 'ه')
    .replace(/ؤ/gu, 'و')
    .replace(/ئ/gu, 'ي')
    .toLocaleLowerCase('en')
    .replace(NOT_WORD, ' ')
    .split(' ')
    .filter(Boolean)
    // The Arabic article does not change the place: "المعادي" and "معادي" are one area.
    .map((word) => (word.length > 3 && word.startsWith('ال') ? word.slice(2) : word))
    .join(' ');
}

function keysOf(zone: DeliveryZone): string[] {
  return [...new Set([zone.name, ...zone.aliases].map(normalizeAreaName).filter(Boolean))];
}

const containsPhrase = (text: string, phrase: string): boolean => ` ${text} `.includes(` ${phrase} `);

/** A word without the one-letter Arabic prefix that rides on it: "لمدينة", "للمعادي", "بالزمالك". */
function withoutProclitic(word: string): string {
  if (word.startsWith('لل') && word.length > 4) return word.slice(2);
  if (/^[وبلفك]ال/u.test(word) && word.length > 5) return word.slice(3);
  if (/^[وبلفك]/u.test(word) && word.length > 4) return word.slice(1);
  return word;
}

/** The text as written and with prefixes dropped; a zone matches either reading. */
function readingsOf(text: string): string[] {
  const stripped = text.split(' ').map(withoutProclitic).join(' ');
  return stripped === text ? [text] : [text, stripped];
}

function quoteOf(zone: DeliveryZone): DeliveryQuote {
  return {
    outcome: 'quote',
    zoneId: zone.id,
    zoneName: zone.name,
    feeMinor: zone.feeMinor,
    currency: zone.currency,
    ...(zone.freeAboveMinor !== undefined ? { freeAboveMinor: zone.freeAboveMinor } : {}),
    ...(zone.estimatedMinutes !== undefined ? { estimatedMinutes: zone.estimatedMinutes } : {}),
  };
}

/**
 * The quote for what the customer wrote. An exact name or alias wins. Otherwise the zones whose
 * name appears in the text are candidates: one candidate, or one whose name holds every other
 * candidate's ("Nasr City" over "Nasr"), quotes; two that stand apart are ambiguous.
 */
export function quoteDeliveryFee(zones: readonly DeliveryZone[], area: string): DeliveryQuote {
  const text = normalizeAreaName(area);
  if (!text) return { outcome: 'unknown_area' };
  const readings = readingsOf(text);
  const exact = zones.filter((zone) => keysOf(zone).some((key) => readings.includes(key)));
  if (exact.length === 1 && exact[0]) return quoteOf(exact[0]);
  if (exact.length > 1) return { outcome: 'ambiguous', candidates: exact.map((zone) => zone.name) };

  const matched = zones
    .map((zone) => ({ zone, key: keysOf(zone).filter((key) => readings.some((reading) => containsPhrase(reading, key))).toSorted((a, b) => b.length - a.length)[0] }))
    .filter((entry): entry is { zone: DeliveryZone; key: string } => entry.key !== undefined);
  if (matched.length === 0) return { outcome: 'unknown_area' };
  const longest = matched.reduce((best, entry) => (entry.key.length > best.key.length ? entry : best));
  const coversAll = matched.every((entry) => entry === longest || (entry.key.length < longest.key.length && containsPhrase(longest.key, entry.key)));
  if (coversAll) return quoteOf(longest.zone);
  return { outcome: 'ambiguous', candidates: matched.map((entry) => entry.zone.name) };
}
