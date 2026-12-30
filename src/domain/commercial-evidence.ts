import { extractCommercialClaims, extractCommitments, type ClaimEvidence, type FactEvidence } from './commercial-claims';
import { isRecord } from './sqlite-values';

export const CATALOG_EVIDENCE_TOOL = 'sales.catalog_search';
/** #969: the owner's delivery zones; a found quote backs its own fee and free-above threshold. */
export const DELIVERY_QUOTE_TOOL = 'sales.delivery_quote';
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

const minorAmount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value / 100 : undefined;

/**
 * #969: this turn's found delivery quotes, as facts: the fee (and the free-above threshold) in the
 * quote's currency, and "free" only when the quote says the order ships free.
 */
function deliveryQuoteFacts(results: readonly TurnToolResult[]): FactEvidence[] {
  const facts: FactEvidence[] = [];
  for (const result of results) {
    if (!result.ok || result.trust !== 'official' || result.namespacedName !== DELIVERY_QUOTE_TOOL || !isRecord(result.content)) continue;
    const { found, zone, feeMinor, freeAboveMinor, currency, freeApplied } = result.content;
    const fee = minorAmount(feeMinor);
    if (found !== true || typeof zone !== 'string' || typeof currency !== 'string' || !CURRENCY.test(currency.toUpperCase()) || fee === undefined) continue;
    const threshold = minorAmount(freeAboveMinor);
    facts.push({
      source: `delivery:${zone}`,
      amounts: [{ value: fee, currency: currency.toUpperCase() }, ...(threshold !== undefined ? [{ value: threshold, currency: currency.toUpperCase() }] : [])],
      percents: [],
      commitments: freeApplied === true ? ['free'] : [],
    });
  }
  return facts;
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
  const facts = deliveryQuoteFacts(results);
  for (const fact of facts) labels.push(`${DELIVERY_QUOTE_TOOL}: ${fact.source}`);
  return { evidence: { amounts, percents: [], commitments: [], bySku, requireSku: true, ...(facts.length ? { facts } : {}) }, labels };
}

/** One BrandBrain document version offered as gate evidence, typed and versioned by its store. */
export interface BrandFactInput {
  sourceId: string;
  versionId: string;
  authority: 'official' | 'working' | 'external';
  /** True only while this version is the source's current version; a superseded version is stale. */
  current: boolean;
  retired?: boolean;
  lastChecked: number;
  text: string;
  /** #1078: where in the source this chunk sits, as the store recorded it; absent when the store has none. */
  location?: string;
}

const FACT_SKU = /\bSKU[-_][A-Za-z0-9_-]{1,80}\b/;
const MAX_FACT_TEXT = 4000;
const MAX_FACTS = 12;

/**
 * #1078: whether a verified claim carries the excerpt of the fact that backed it. Off unless
 * WA_CLAIM_CITATIONS is on, so a stored draft's claim gate is unchanged by default.
 */
export function claimCitationsEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = (env.WA_CLAIM_CITATIONS ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}

/**
 * #320: prices, discounts and promises an approved BrandBrain document states join the gate's
 * evidence set. Only official, current, unretired versions count: a stale (superseded),
 * retired, working or external fact backs nothing, and a fact whose check time is in the
 * future is not trusted either. Two current official facts stating different amounts for the
 * same SKU withhold both, the way conflicting catalog rows do.
 */
export function evidenceFromBrandFacts(
  facts: readonly BrandFactInput[],
  now = Date.now(),
  options: { citations?: boolean } = {},
): TurnClaimEvidence {
  const citations = options.citations ?? claimCitationsEnabled();
  const accepted: FactEvidence[] = [];
  const labels: string[] = [];
  for (const fact of facts.slice(0, MAX_FACTS)) {
    const sourceId = fact.sourceId.trim();
    const versionId = fact.versionId.trim();
    if (!sourceId || !versionId || fact.authority !== 'official' || !fact.current || fact.retired === true) continue;
    if (!Number.isSafeInteger(fact.lastChecked) || fact.lastChecked <= 0 || fact.lastChecked > now) continue;
    const text = fact.text.slice(0, MAX_FACT_TEXT);
    if (!text.trim()) continue;
    const location = fact.location?.trim().slice(0, 200) ?? '';
    const claims = extractCommercialClaims(text);
    const sku = FACT_SKU.exec(text)?.[0].toUpperCase();
    const amounts: FactEvidence['amounts'] = [];
    const percents: number[] = [];
    for (const claim of claims) {
      if (claim.kind === 'percent') percents.push(claim.value);
      else amounts.push(claim.currency ? { value: claim.value, currency: claim.currency } : { value: claim.value });
    }
    accepted.push({
      source: `brandbrain:${sourceId}@${versionId}`,
      ...(sku ? { sku } : {}),
      amounts,
      percents,
      commitments: extractCommitments(text).map((promise) => promise.commitment),
      // #1078: the text and location ride along only with the flag on; the gate then trims each
      // record's citation to the window around its own claim.
      ...(citations ? { excerpt: text, ...(location ? { location } : {}) } : {}),
    });
  }
  // Conflicting amounts for one SKU across current official facts: neither backs a claim.
  const bySkuAmounts = new Map<string, Set<string>>();
  for (const fact of accepted) {
    if (!fact.sku) continue;
    const seen = bySkuAmounts.get(fact.sku) ?? new Set<string>();
    for (const amount of fact.amounts) seen.add(`${amount.value}|${amount.currency ?? ''}`);
    bySkuAmounts.set(fact.sku, seen);
  }
  const conflicted = new Set([...bySkuAmounts].filter(([, values]) => values.size > 1).map(([sku]) => sku));
  const settled: FactEvidence[] = [];
  for (const fact of accepted) {
    settled.push(fact.sku && conflicted.has(fact.sku)
      ? { source: fact.source, sku: fact.sku, amounts: [], percents: fact.percents, commitments: fact.commitments }
      : fact);
  }
  for (const fact of settled) {
    for (const amount of fact.amounts) labels.push(`${fact.source.replace('brandbrain:', 'brandbrain ')}: ${amount.value}${amount.currency ? ` ${amount.currency}` : ''}`);
    for (const percent of fact.percents) labels.push(`${fact.source.replace('brandbrain:', 'brandbrain ')}: ${percent}%`);
    for (const commitment of fact.commitments) labels.push(`${fact.source.replace('brandbrain:', 'brandbrain ')}: ${commitment} allowed`);
  }
  return { evidence: { amounts: [], percents: [], facts: settled }, labels };
}
