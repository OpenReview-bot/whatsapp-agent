import { describe, expect, it } from 'bun:test';
import { commercialClaimGate, type ClaimEvidence } from '../src/domain/commercial-claims';
import { evidenceFromBrandFacts, evidenceFromToolResults, CATALOG_EVIDENCE_TOOL, type BrandFactInput } from '../src/domain/commercial-evidence';
import { evidenceFromRules, parseRuleText, ruleTextValuesIssue, selectRules } from '../src/domain/conditional-rules';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';

const NOW = 1_800_000_000_000;
const fact = (text: string, fields: Partial<BrandFactInput> = {}): BrandFactInput => ({
  sourceId: 'src-delivery', versionId: 'v3', authority: 'official', current: true, lastChecked: NOW - 1000, text, ...fields,
});
const catalog = (items: Array<{ sku: string; priceCents: number; currency?: string }>): ClaimEvidence =>
  evidenceFromToolResults([{
    namespacedName: CATALOG_EVIDENCE_TOOL, trust: 'official', ok: true,
    content: { items: items.map((item) => ({ currency: 'EGP', active: true, stockCount: 2, source: 'manual', ...item })) },
  }], NOW).evidence;

describe('BrandBrain official-fact evidence (#320 remainder)', () => {
  it('backs a price an approved current official fact states, with a sourced record', () => {
    const { evidence, labels } = evidenceFromBrandFacts([fact('رسوم التوصيل 50 جنيه داخل القاهرة')], NOW);
    expect(labels).toEqual(['brandbrain src-delivery@v3: 50 EGP']);
    const gate = commercialClaimGate('التوصيل هيبقى 50 جنيه', evidence);
    expect(gate.unverified).toEqual([]);
    expect(gate.records).toEqual([expect.objectContaining({
      claim: '50 جنيه', kind: 'amount', verdict: 'verified', source: 'brandbrain:src-delivery@v3',
    })]);
  });

  it('holds near-miss prices and currency tricks against a fact', () => {
    const { evidence } = evidenceFromBrandFacts([fact('رسوم التوصيل 50 جنيه')], NOW);
    expect(commercialClaimGate('التوصيل 55 جنيه', evidence).unverified).toEqual(['55 جنيه']);
    expect(commercialClaimGate('التوصيل 50 ريال', evidence).unverified).toEqual(['50 ريال']);
    expect(commercialClaimGate('Delivery is 50 USD', evidence).unverified).toEqual(['50 USD']);
  });

  it('fails closed on stale, superseded, retired and unapproved facts', () => {
    for (const fields of [
      { current: false }, { retired: true }, { authority: 'working' as const }, { authority: 'external' as const },
      { lastChecked: NOW + 60_000 }, { versionId: '' }, { sourceId: ' ' },
    ]) {
      const { evidence } = evidenceFromBrandFacts([fact('رسوم التوصيل 50 جنيه', fields)], NOW);
      expect(commercialClaimGate('التوصيل 50 جنيه', evidence).unverified).toEqual(['50 جنيه']);
    }
  });

  it('a currency-less fact amount backs only a currency-less claim', () => {
    const { evidence } = evidenceFromBrandFacts([fact('التركيب سعره 200')], NOW);
    expect(commercialClaimGate('التركيب بـ200 جنيه', evidence).unverified).toEqual(['200 جنيه']);
    expect(commercialClaimGate('التركيب سعره 200', evidence).unverified).toEqual([]);
  });

  it('a fact naming a SKU backs only claims scoped to that SKU', () => {
    const { evidence } = evidenceFromBrandFacts([fact('SKU-GOLD سعره 5000 جنيه')], NOW);
    const merged: ClaimEvidence = { ...catalog([{ sku: 'SKU-BASIC', priceCents: 500_000 }]), ...evidence };
    expect(commercialClaimGate('SKU-GOLD costs 5000 EGP', merged).unverified).toEqual([]);
    expect(commercialClaimGate('SKU-BASIC costs 5000 EGP', merged).unverified).toEqual([]);
    const factOnly = commercialClaimGate('SKU-BASIC costs 5000 EGP', evidence);
    expect(factOnly.unverified).toEqual(['5000 EGP']);
  });

  it('withholds conflicting amounts two current official facts state for one SKU', () => {
    const { evidence } = evidenceFromBrandFacts([
      fact('SKU-GOLD سعره 5000 جنيه'),
      fact('SKU-GOLD سعره 4500 جنيه', { sourceId: 'src-promo', versionId: 'v1' }),
    ], NOW);
    expect(commercialClaimGate('SKU-GOLD costs 5000 EGP', evidence).unverified).toEqual(['5000 EGP']);
    expect(commercialClaimGate('SKU-GOLD costs 4500 EGP', evidence).unverified).toEqual(['4500 EGP']);
  });

  it('backs a discount percent an official fact states', () => {
    const { evidence } = evidenceFromBrandFacts([fact('خصم 15% على أول طلب')], NOW);
    expect(commercialClaimGate('عليك خصم 15%', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('عليك خصم 20%', evidence).unverified).toEqual(['20%']);
  });
});

const two = () => catalog([{ sku: 'SKU-GOLD', priceCents: 500_000 }, { sku: 'SKU-BASIC', priceCents: 250_000 }]);

describe('multi-item bundle totals (#320 remainder)', () => {

  it('sends a bundle total that equals the sum of the documented lines', () => {
    const gate = commercialClaimGate('SKU-GOLD وSKU-BASIC مع بعض الإجمالي 7500 جنيه', two());
    expect(gate.unverified).toEqual([]);
    expect(gate.records).toContainEqual(expect.objectContaining({
      claim: '7500 جنيه', verdict: 'verified', source: 'bundle:SKU-BASIC+SKU-GOLD',
    }));
  });

  it('holds a bundle total that does not equal the sum, and partial sums', () => {
    expect(commercialClaimGate('SKU-GOLD وSKU-BASIC الإجمالي 7000 جنيه', two()).unverified).toEqual(['7000 جنيه']);
    expect(commercialClaimGate('SKU-GOLD وSKU-BASIC الإجمالي 5000 جنيه', two()).unverified).toEqual(['5000 جنيه']);
  });

  it('keeps per-line scoping: swapped line prices still hold', () => {
    expect(commercialClaimGate('SKU-GOLD costs 2500 EGP; SKU-BASIC costs 5000 EGP', two()).unverified)
      .toEqual(['2500 EGP', '5000 EGP']);
    expect(commercialClaimGate('SKU-GOLD costs 5000 EGP; SKU-BASIC costs 2500 EGP; total 7500 EGP', two()).unverified)
      .toEqual([]);
  });

  it('a bundle total in another currency holds', () => {
    expect(commercialClaimGate('SKU-GOLD وSKU-BASIC الإجمالي 7500 ريال', two()).unverified).toEqual(['7500 ريال']);
  });

  it('backs a computed offer total only when its lines compose atomically', () => {
    const evidence: ClaimEvidence = {
      ...two(),
      bundle: {
        skus: ['SKU-GOLD', 'SKU-BASIC'], currency: 'EGP',
        lines: [{ sku: 'SKU-GOLD', value: 5000 }, { sku: 'SKU-BASIC', value: 2500 }],
        subtotal: 7500, total: 6750, discountPct: 10,
      },
    };
    expect(commercialClaimGate('الإجمالي بعد خصم 10% بقى 6750 جنيه', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('الإجمالي 6750 جنيه', evidence).unverified).toEqual([]);
    const bundle = {
      skus: ['SKU-GOLD', 'SKU-BASIC'], currency: 'EGP',
      lines: [{ sku: 'SKU-GOLD', value: 5000 }, { sku: 'SKU-BASIC', value: 2500 }],
      subtotal: 7500, total: 6750, discountPct: 10,
    };
    const broken: ClaimEvidence = { ...evidence, bundle: { ...bundle, total: 6000 } };
    expect(commercialClaimGate('الإجمالي 6000 جنيه', broken).unverified).toEqual(['6000 جنيه']);
    const partial: ClaimEvidence = { ...evidence, bundle: { ...bundle, skus: ['SKU-GOLD', 'SKU-BASIC', 'SKU-EXTRA'] } };
    expect(commercialClaimGate('SKU-GOLD وSKU-BASIC الإجمالي 6750 جنيه', partial).unverified).toEqual(['6750 جنيه']);
  });
});

describe('scoped commitment sources (#320 remainder)', () => {
  it('a promise an official fact makes sends; the same promise unbacked holds', () => {
    const { evidence } = evidenceFromBrandFacts([fact('التوصيل مجاني داخل القاهرة، واسترجاع خلال 14 يوم')], NOW);
    const gate = commercialClaimGate('التوصيل مجاني واسترجاع متاح', evidence);
    expect(gate.unverified).toEqual([]);
    expect(gate.records).toContainEqual(expect.objectContaining({ kind: 'commitment', verdict: 'verified', source: 'brandbrain:src-delivery@v3' }));
    expect(commercialClaimGate('فيه ضمان سنة', evidence).unverified).toEqual(['ضمان']);
    expect(commercialClaimGate('التوصيل مجاني', catalog([{ sku: 'SKU-GOLD', priceCents: 100 }])).unverified).toEqual(['مجاني']);
  });

  it('a denied promise in a fact backs nothing', () => {
    const { evidence } = evidenceFromBrandFacts([fact('التوصيل مش مجاني، الرسوم 50 جنيه')], NOW);
    expect(commercialClaimGate('التوصيل مجاني', evidence).unverified).toEqual(['مجاني']);
  });

  it('an owner rule [allows:] marker backs only the named promises', () => {
    const rule = parseRuleText('[allows: free, refund] وعد العميل بالتوصيل المجاني عند الطلب', 'r-free');
    expect(rule.commitments).toEqual(['free', 'refund']);
    const selection = selectRules([rule], { text: 'عايز أطلب' });
    const ruleEvidence = evidenceFromRules([rule], selection);
    expect(ruleEvidence.commitments).toEqual([
      { commitment: 'free', source: 'owner-rule:r-free' },
      { commitment: 'refund', source: 'owner-rule:r-free' },
    ]);
    const gate = commercialClaimGate('التوصيل مجاني', { amounts: [], percents: [], commitmentSources: ruleEvidence.commitments });
    expect(gate.unverified).toEqual([]);
    expect(gate.records).toContainEqual(expect.objectContaining({ kind: 'commitment', verdict: 'verified', source: 'owner-rule:r-free' }));
    expect(commercialClaimGate('فيه ضمان', { amounts: [], percents: [], commitmentSources: ruleEvidence.commitments }).unverified).toEqual(['ضمان']);
  });

  it('an unreadable [allows:] marker is an owner-surface issue and backs nothing', () => {
    expect(ruleTextValuesIssue('[allows: everything] وعد')).toContain('[allows:]');
    const rule = parseRuleText('[allows: everything] وعد', 'r-bad');
    expect(rule.commitments).toBeUndefined();
  });
});

describe('BrandKnowledgeStore gate facts (#320 remainder)', () => {
  it('returns only pinned, current, official facts with their version ids', async () => {
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    const official = await store.ingest({ brandId: 'b1', type: 'text', locator: 'delivery', content: 'رسوم التوصيل 50 جنيه', authority: 'official' });
    await store.ingest({ brandId: 'b1', type: 'text', locator: 'draft', content: 'رسوم التوصيل 10 جنيه', authority: 'working' });
    const read = store.readCustomerFactEvidence({
      brandId: 'b1', question: 'التوصيل بكام؟',
      sourceVersions: [{ sourceId: official.sourceId, versionId: official.versionId }],
    });
    expect(read.available).toBe(true);
    expect(read.facts).toEqual([expect.objectContaining({ sourceId: official.sourceId, versionId: official.versionId, authority: 'official', current: true })]);
    expect(read.facts[0]?.text).toContain('50 جنيه');

    const stalePin = store.readCustomerFactEvidence({
      brandId: 'b1', question: 'التوصيل بكام؟',
      sourceVersions: [{ sourceId: official.sourceId, versionId: 'superseded-version' }],
    });
    expect(stalePin.facts).toEqual([]);

    const updated = await store.ingest({ brandId: 'b1', type: 'text', locator: 'delivery', content: 'رسوم التوصيل 60 جنيه', authority: 'official' });
    const afterUpdate = store.readCustomerFactEvidence({
      brandId: 'b1', question: 'التوصيل بكام؟',
      sourceVersions: [{ sourceId: official.sourceId, versionId: official.versionId }],
    });
    expect(afterUpdate.facts).toEqual([]);
    const repinned = store.readCustomerFactEvidence({
      brandId: 'b1', question: 'التوصيل بكام؟',
      sourceVersions: [{ sourceId: updated.sourceId, versionId: updated.versionId }],
    });
    expect(repinned.facts[0]?.text).toContain('60 جنيه');
    store.close();
  });
});
