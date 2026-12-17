import type { ClaimEvidence } from './commercial-claims';
import { isRecord } from './sqlite-values';

export const CATALOG_EVIDENCE_TOOL = 'sales.catalog_search';
const CATALOG_SKU = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;
const CURRENCY = /^(EGP|SAR|AED|QAR|USD|EUR|GBP)$/;
const MAX_CATALOG_AGE_MS = 24 * 3_600_000;
const RESULT_LIMIT = 20;

export interface TurnToolResult {
  namespacedName: string;
  trust: 'official' | 'untrusted';
  ok: boolean;
  content: unknown;
}

export interface TurnClaimEvidence {
  evidence: ClaimEvidence;
  labels: string[];
}

export function isOfficialHarnessTool(manifest: { name: string; trust?: 'official' | 'untrusted' }): boolean {
  return manifest.trust === 'official';
}

function readPrice(value: unknown, now: number): { sku: string; currency: string; value: number } | null {
  if (!isRecord(value) || typeof value.sku !== 'string' || typeof value.currency !== 'string' ||
      typeof value.priceCents !== 'number' || !Number.isSafeInteger(value.priceCents) || value.priceCents < 0 ||
      typeof value.stockCount !== 'number' || !Number.isSafeInteger(value.stockCount) || value.stockCount <= 0 ||
      value.active !== true) return null;
  const sku = value.sku.trim().toUpperCase();
  const currency = value.currency.trim().toUpperCase();
  if (!CATALOG_SKU.test(sku) || !CURRENCY.test(currency)) return null;
  if (value.source !== 'manual' && value.source !== undefined) {
    if (value.source !== 'feed' && value.source !== 'store') return null;
    if (typeof value.syncedAt !== 'number' || !Number.isSafeInteger(value.syncedAt) ||
        value.syncedAt <= 0 || value.syncedAt > now || now - value.syncedAt > MAX_CATALOG_AGE_MS) return null;
  }
  return { sku, currency, value: value.priceCents / 100 };
}

/** Only the built-in catalog's current-turn typed rows can back a price. */
export function evidenceFromToolResults(results: readonly TurnToolResult[], now = Date.now()): TurnClaimEvidence {
  const prices = new Map<string, { value: number; currency: string } | null>();
  for (const result of results) {
    if (!result.ok || result.trust !== 'official' || result.namespacedName !== CATALOG_EVIDENCE_TOOL ||
        !isRecord(result.content) || !Array.isArray(result.content.items)) continue;
    for (const entry of result.content.items.slice(0, RESULT_LIMIT)) {
      const price = readPrice(entry, now);
      if (!price) continue;
      const previous = prices.get(price.sku);
      if (previous !== undefined && (previous === null || previous.value !== price.value || previous.currency !== price.currency)) {
        prices.set(price.sku, null);
      } else {
        prices.set(price.sku, { value: price.value, currency: price.currency });
      }
    }
  }
  const amounts: ClaimEvidence['amounts'] = [];
  const labels: string[] = [];
  const bySku: NonNullable<ClaimEvidence['bySku']> = Object.create(null);
  for (const [sku, price] of prices) {
    if (!price) continue;
    amounts.push(price);
    bySku[sku] = { amounts: [price], percents: [] };
    labels.push(`${CATALOG_EVIDENCE_TOOL}: ${sku} ${price.value} ${price.currency}`);
  }
  return { evidence: { amounts, percents: [], commitments: [], bySku, requireSku: true }, labels };
}
