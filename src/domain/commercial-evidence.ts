import type { ClaimEvidence, Commitment } from './commercial-claims';
import { isRecord } from './sqlite-values';

/**
 * #320: the commercial evidence a turn actually produced. Only things that happened in the turn count:
 * a successful call to an official tool, and the structured values it returned. A model's own sentence
 * is never evidence for its own claim, and neither is a number the customer wrote.
 */
export interface TurnToolResult {
  namespacedName: string;
  trust: 'official' | 'untrusted';
  ok: boolean;
  content: unknown;
}

export interface TurnClaimEvidence {
  evidence: ClaimEvidence;
  /** One line per value, naming the tool it came from, for the owner reading the draft. */
  labels: string[];
}

// Only canonical catalog/quote price fields back price claims; generic amounts (budget_amount,
// discount_amount, shipping_cost, tax_amount) are excluded so non-price numbers never clear the gate.
const CATALOG_PRICE_KEY = /^(?:price|unit_price|sale_price|list_price|anchor_price|offer_price|quote_price|base_price|final_price|total|subtotal|final_total|quote_total|offer_total|grand_total)(?:_cents)?$/i;
const PERCENT_KEY = /^(?:discount_pct|discount_percent|applied_discount_pct|max_discount_pct|percent|pct)$/i;
const CENT_KEY = /_cents$/i;
const CURRENCY_KEY = /^(currency|currency_code|currencyCode)$/;
const SKU_KEY = /^(sku|product_sku|item_sku)$/i;
const CURRENCY_CODES = /^(EGP|SAR|AED|QAR|USD|EUR|GBP)$/i;
/** Official tools whose structured output is canonical catalog/offer/pricing evidence. */
const CATALOG_EVIDENCE_TOOL = /(?:^|[:_./-])(catalog|offer|pricing|price|inventory|product|sku|sales|quote)/i;

const EMPTY: TurnClaimEvidence = { evidence: { amounts: [], percents: [], commitments: [] }, labels: [] };

/**
 * #320: a fact that allows a promise. `allows` is deliberately strict - it only passes a value that
 * affirms the promise, so "no refunds" or a non-zero delivery fee back nothing. A promise this misses
 * waits for the owner, which is the safe direction.
 */
const COMMITMENT_FACTS: Array<{ kind: Commitment; key: RegExp; allows: (value: unknown) => boolean }> = [
  {
    kind: 'free',
    key: /(free|no_?charge|waived|shipping_?fee|delivery_?fee|shipping_?cost|delivery_?cost)/i,
    allows: (value) => value === true || value === 0 || (typeof value === 'string' && /^(free|no charge|0|٠)$/i.test(value.trim()))
  },
  { kind: 'guarantee', key: /(warrant|guarantee)/i, allows: affirms },
  { kind: 'refund', key: /(refund|return|money_?back)/i, allows: affirms },
  {
    kind: 'same_day',
    key: /(same_?day|delivery_?today|today_?delivery)/i,
    allows: (value) => value === true || (typeof value === 'string' && /same|today|نفس|اليوم/i.test(value))
  }
];

/** A number above zero, true, or a value that says something without denying it. */
function affirms(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return text.length > 0 && !/^(no|none|never|false|not|لا|مفيش|مافيش|غير)/i.test(text);
}

/** The promises an official result states as a fact, read the same way amounts are read. */
function collectCommitments(value: unknown, found: Set<Commitment>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectCommitments(entry, found);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, field] of Object.entries(value)) {
    for (const fact of COMMITMENT_FACTS) {
      if (fact.key.test(key) && fact.allows(field)) found.add(fact.kind);
    }
    if (typeof field === 'string') {
      const nested = maybeJson(field);
      if (nested !== undefined) {
        collectCommitments(nested, found);
        continue;
      }
    }
    collectCommitments(field, found);
  }
}

/** Tool content arrives as JSON text, an already-parsed value, or a wrapper with a text part. */
function parseContent(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  return maybeJson(content);
}

/** JSON that a tool wrapped in a string: a bare body, or the text part of an MCP content array. */
function maybeJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

interface CollectedEntry {
  key: string;
  value: number;
  currency?: string;
  sku?: string;
}

function collect(
  value: unknown,
  currency: string | undefined,
  sku: string | undefined,
  found: CollectedEntry[]
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collect(entry, currency, sku, found);
    return;
  }
  if (!isRecord(value)) return;
  const record = value;
  // A currency or SKU on the same object applies to the amounts beside it.
  const siblingCurrency = Object.entries(record).find(
    ([key, field]) => CURRENCY_KEY.test(key) && typeof field === 'string' && CURRENCY_CODES.test(field)
  )?.[1];
  const scopeCurrency = typeof siblingCurrency === 'string' ? siblingCurrency.toUpperCase() : currency;
  const siblingSku = Object.entries(record).find(
    ([key, field]) => SKU_KEY.test(key) && typeof field === 'string' && field.trim().length > 0
  )?.[1];
  const scopeSku = typeof siblingSku === 'string' ? siblingSku.trim().toUpperCase() : sku;
  for (const [key, field] of Object.entries(record)) {
    if (typeof field === 'number' && Number.isFinite(field) && (CATALOG_PRICE_KEY.test(key) || PERCENT_KEY.test(key))) {
      found.push({
        key,
        value: field,
        ...(scopeCurrency ? { currency: scopeCurrency } : {}),
        ...(scopeSku ? { sku: scopeSku } : {})
      });
      continue;
    }
    if (typeof field === 'string' && CATALOG_PRICE_KEY.test(key) && CURRENCY_CODES.test(field)) continue;
    // An MCP server answers with content parts, so the structured result sits in a text field.
    if (typeof field === 'string') {
      const nested = maybeJson(field);
      if (nested !== undefined) {
        collect(nested, scopeCurrency, scopeSku, found);
        continue;
      }
    }
    collect(field, scopeCurrency, scopeSku, found);
  }
}

/**
 * The amounts and percentages an official catalog/pricing tool returned this turn, with the tool
 * named for each one. Non-catalog tools, untrusted tools, failed calls and unstructured text add
 * no price evidence.
 */
export function evidenceFromToolResults(results: readonly TurnToolResult[]): TurnClaimEvidence {
  const amounts: ClaimEvidence['amounts'] = [];
  const percents: number[] = [];
  const bySku: NonNullable<ClaimEvidence['bySku']> = {};
  const commitments = new Set<Commitment>();
  const labels: string[] = [];
  for (const result of results) {
    if (!result.ok || result.trust !== 'official') continue;
    const parsed = parseContent(result.content);
    if (parsed === undefined) continue;
    const stated = new Set<Commitment>();
    collectCommitments(parsed, stated);
    for (const commitment of stated) {
      if (commitments.has(commitment)) continue;
      commitments.add(commitment);
      labels.push(`${result.namespacedName}: ${commitment} allowed`);
    }
    if (!CATALOG_EVIDENCE_TOOL.test(result.namespacedName)) continue;
    const found: CollectedEntry[] = [];
    collect(parsed, undefined, undefined, found);
    for (const entry of found) {
      const skuBucket = entry.sku ? (bySku[entry.sku] ??= { amounts: [], percents: [] }) : undefined;
      if (PERCENT_KEY.test(entry.key)) {
        if (entry.value < 0 || entry.value > 100) continue;
        percents.push(entry.value);
        skuBucket?.percents.push(entry.value);
        labels.push(`${result.namespacedName}: ${entry.value}%`);
        continue;
      }
      // A `_cents` field is the smallest unit; the reply states major units.
      const amount = CENT_KEY.test(entry.key) ? Math.round(entry.value) / 100 : entry.value;
      const amountEntry = { value: amount, currency: entry.currency ?? '' };
      amounts.push(amountEntry);
      skuBucket?.amounts.push(amountEntry);
      labels.push(`${result.namespacedName}: ${amount}${entry.currency ? ` ${entry.currency}` : ''}`);
    }
  }
  const hasSkuEvidence = Object.keys(bySku).length > 0;
  if (amounts.length === 0 && percents.length === 0 && commitments.size === 0) return EMPTY;
  return {
    evidence: {
      amounts,
      percents,
      ...(hasSkuEvidence ? { bySku } : {}),
      commitments: [...commitments]
    },
    labels
  };
}

/** Names that mark an older harness tool as official when its manifest does not say. */
const OFFICIAL_PREFIXES = ['catalog_', 'inventory_', 'brand_'];

/**
 * #320: whether a harness tool's results may back a commercial claim. A manifest that declares its
 * trust is believed; the name prefix is only a fallback for manifests written before trust existed.
 */
export function isOfficialHarnessTool(manifest: { name: string; trust?: 'official' | 'untrusted' }): boolean {
  if (manifest.trust !== undefined) return manifest.trust === 'official';
  return OFFICIAL_PREFIXES.some((prefix) => manifest.name.startsWith(prefix));
}
