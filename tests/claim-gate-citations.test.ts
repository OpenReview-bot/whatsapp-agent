import { describe, expect, it } from 'bun:test';
import { commercialClaimGate, type ClaimEvidence } from '../src/domain/commercial-claims';
import { claimCitationsEnabled, evidenceFromBrandFacts, evidenceFromToolResults, CATALOG_EVIDENCE_TOOL, type BrandFactInput } from '../src/domain/commercial-evidence';
import { decodeClaimGate } from '../src/domain/db-decoders';

const NOW = 1_800_000_000_000;
const fact = (text: string, fields: Partial<BrandFactInput> = {}): BrandFactInput => ({
  sourceId: 'src-pricing', versionId: 'v3', authority: 'official', current: true, lastChecked: NOW - 1000, text, ...fields,
});

describe('claim citations (#1078)', () => {
  it('is off unless the flag says otherwise', () => {
    expect(claimCitationsEnabled({})).toBe(false);
    expect(claimCitationsEnabled({ WA_CLAIM_CITATIONS: '0' })).toBe(false);
    expect(claimCitationsEnabled({ WA_CLAIM_CITATIONS: 'off' })).toBe(false);
    expect(claimCitationsEnabled({ WA_CLAIM_CITATIONS: '1' })).toBe(true);
    expect(claimCitationsEnabled({ WA_CLAIM_CITATIONS: ' ON ' })).toBe(true);
  });

  it('carries no excerpt with the flag off, so a stored draft reads as it does today', () => {
    const { evidence } = evidenceFromBrandFacts([fact('رسوم التوصيل 50 جنيه داخل القاهرة', { location: 'delivery.md#fees' })], NOW);
    const record = commercialClaimGate('التوصيل هيبقى 50 جنيه', evidence).records?.[0];
    expect(record).toEqual(expect.objectContaining({
      claim: '50 جنيه', kind: 'amount', verdict: 'verified', source: 'brandbrain:src-pricing@v3',
    }));
    expect(record?.excerpt).toBeUndefined();
    expect(record?.location).toBeUndefined();
  });

  it('cites the fact line and where it sits with the flag on', () => {
    const { evidence } = evidenceFromBrandFacts(
      [fact('رسوم التوصيل 50 جنيه داخل القاهرة', { location: 'delivery.md#fees' })], NOW, { citations: true },
    );
    expect(commercialClaimGate('التوصيل هيبقى 50 جنيه', evidence).records?.[0]).toEqual(expect.objectContaining({
      claim: '50 جنيه', verdict: 'verified', source: 'brandbrain:src-pricing@v3',
      excerpt: 'رسوم التوصيل 50 جنيه داخل القاهرة', location: 'delivery.md#fees',
    }));
  });

  it('shows the excerpt with no location when the store recorded none, and never invents one', () => {
    const { evidence } = evidenceFromBrandFacts([fact('Delivery is 50 EGP inside Cairo')], NOW, { citations: true });
    const record = commercialClaimGate('Delivery is 50 EGP', evidence).records?.[0];
    expect(record?.excerpt).toBe('Delivery is 50 EGP inside Cairo');
    expect(record && 'location' in record).toBe(false);
  });

  it('windows a long fact around its claim, on word boundaries', () => {
    const long = 'Intro. ' + 'x'.repeat(400) + ' Delivery inside Cairo is 50 EGP for the first zone. ' + 'y'.repeat(400) + ' Outro.';
    const { evidence } = evidenceFromBrandFacts([fact(long)], NOW, { citations: true });
    const excerpt = commercialClaimGate('Delivery inside Cairo is 50 EGP', evidence).records?.[0]?.excerpt ?? '';
    expect(excerpt.length).toBeLessThanOrEqual(242);
    expect(excerpt).toContain('Delivery inside Cairo is 50 EGP');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt).not.toMatch(/x{40,}/);
  });

  it('cites the promise a fact allows and nothing the fact does not back', () => {
    const { evidence } = evidenceFromBrandFacts([fact('الشحن مجاني لكل الطلبات', { location: 'shipping.md' })], NOW, { citations: true });
    const gate = commercialClaimGate('الشحن مجاني والتوصيل 99 جنيه', evidence);
    const promise = gate.records?.find((record) => record.kind === 'commitment');
    expect(promise).toEqual(expect.objectContaining({ verdict: 'verified', location: 'shipping.md' }));
    expect(promise?.excerpt).toContain('مجاني');
    expect(gate.unverified).toContain('99 جنيه');
    const unbacked = gate.records?.find((record) => record.claim === '99 جنيه');
    expect(unbacked?.excerpt).toBeUndefined();
    expect(unbacked?.location).toBeUndefined();
  });

  it('gives a catalog row and an owner rule their label and no citation', () => {
    const catalog: ClaimEvidence = evidenceFromToolResults([{
      namespacedName: CATALOG_EVIDENCE_TOOL, trust: 'official', ok: true,
      content: { items: [{ sku: 'SKU-GOLD', currency: 'EGP', priceCents: 500_000, stockCount: 2, source: 'manual', active: true }] },
    }], NOW).evidence;
    const fromCatalog = commercialClaimGate('SKU-GOLD costs 5000 EGP', catalog).records?.[0];
    expect(fromCatalog).toEqual(expect.objectContaining({ verdict: 'verified', source: 'catalog:SKU-GOLD' }));
    expect(fromCatalog?.excerpt).toBeUndefined();

    const ownerRule: ClaimEvidence = { amounts: [], percents: [], ownerAmounts: [{ value: 5000, currency: 'EGP', source: 'owner-rule:rule-1' }] };
    const fromRule = commercialClaimGate('السعر 5000 EGP', ownerRule).records?.[0];
    expect(fromRule).toEqual(expect.objectContaining({ verdict: 'verified', source: 'owner-rule:rule-1' }));
    expect(fromRule?.excerpt).toBeUndefined();
  });

  it('round-trips a citation through the stored gate and drops only a malformed one', () => {
    const stored = {
      claims: ['50 جنيه'], unverified: [], evidence: [],
      records: [{ claim: '50 جنيه', kind: 'amount', value: 50, verdict: 'verified', source: 'brandbrain:src-pricing@v3', excerpt: 'التوصيل 50 جنيه', location: 'delivery.md#fees' }],
    };
    expect(decodeClaimGate(stored)?.records?.[0]).toEqual(expect.objectContaining({
      claim: '50 جنيه', verdict: 'verified', excerpt: 'التوصيل 50 جنيه', location: 'delivery.md#fees',
    }));
    const malformed = decodeClaimGate({ ...stored, records: [{ ...stored.records[0], excerpt: 42, location: {} }] });
    expect(malformed?.records?.[0]).toEqual(expect.objectContaining({ claim: '50 جنيه', verdict: 'verified', source: 'brandbrain:src-pricing@v3' }));
    expect(malformed?.records?.[0]?.excerpt).toBeUndefined();
    expect(malformed?.records?.[0]?.location).toBeUndefined();
  });
});
