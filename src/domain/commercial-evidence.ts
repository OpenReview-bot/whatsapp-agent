import type { ClaimEvidence } from './commercial-claims';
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

const PRICE_KEY = /(price|amount|total|subtotal|cost|anchor|discount|percent|pct)/i;
const PERCENT_KEY = /(percent|pct|discount_pct|discount_percent)/i;
const CENT_KEY = /_cents$/i;
const CURRENCY_KEY = /^(currency|currency_code|currencyCode)$/;
const CURRENCY_CODES = /^(EGP|SAR|AED|QAR|USD|EUR|GBP)$/i;

const EMPTY: TurnClaimEvidence = { evidence: { amounts: [], percents: [] }, labels: [] };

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

function collect(value: unknown, currency: string | undefined, found: Array<{ key: string; value: number; currency?: string }>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collect(entry, currency, found);
    return;
  }
  if (!isRecord(value)) return;
  const record = value;
  // A currency on the same object applies to the amounts beside it.
  const sibling = Object.entries(record).find(([key, field]) => CURRENCY_KEY.test(key) && typeof field === 'string' && CURRENCY_CODES.test(field))?.[1];
  const scope = typeof sibling === 'string' ? sibling.toUpperCase() : currency;
  for (const [key, field] of Object.entries(record)) {
    if (typeof field === 'number' && Number.isFinite(field) && PRICE_KEY.test(key)) {
      found.push({ key, value: field, ...(scope ? { currency: scope } : {}) });
      continue;
    }
    if (typeof field === 'string' && PRICE_KEY.test(key) && CURRENCY_CODES.test(field)) continue;
    // An MCP server answers with content parts, so the structured result sits in a text field.
    if (typeof field === 'string') {
      const nested = maybeJson(field);
      if (nested !== undefined) {
        collect(nested, scope, found);
        continue;
      }
    }
    collect(field, scope, found);
  }
}

/**
 * The amounts and percentages an official tool returned this turn, with the tool named for each one.
 * An untrusted tool, a failed call and a tool result with no structured numbers add nothing.
 */
export function evidenceFromToolResults(results: readonly TurnToolResult[]): TurnClaimEvidence {
  const amounts: ClaimEvidence['amounts'] = [];
  const percents: number[] = [];
  const labels: string[] = [];
  for (const result of results) {
    if (!result.ok || result.trust !== 'official') continue;
    const parsed = parseContent(result.content);
    if (parsed === undefined) continue;
    const found: Array<{ key: string; value: number; currency?: string }> = [];
    collect(parsed, undefined, found);
    for (const entry of found) {
      if (PERCENT_KEY.test(entry.key)) {
        if (entry.value < 0 || entry.value > 100) continue;
        percents.push(entry.value);
        labels.push(`${result.namespacedName}: ${entry.value}%`);
        continue;
      }
      // A `_cents` field is the smallest unit; the reply states major units.
      const amount = CENT_KEY.test(entry.key) ? Math.round(entry.value) / 100 : entry.value;
      amounts.push({ value: amount, currency: entry.currency ?? '' });
      labels.push(`${result.namespacedName}: ${amount}${entry.currency ? ` ${entry.currency}` : ''}`);
    }
  }
  if (amounts.length === 0 && percents.length === 0) return EMPTY;
  return { evidence: { amounts, percents }, labels };
}
