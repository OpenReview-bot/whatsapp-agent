import { describe, expect, it } from 'bun:test';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { CATALOG_EVIDENCE_TOOL, evidenceFromToolResults, isOfficialHarnessTool, type TurnToolResult } from '../src/domain/commercial-evidence';

const NOW = 1_800_000_000_000;
const catalogItem = (sku = 'SKU-GOLD', priceCents = 500_000) => ({
  sku, priceCents, currency: 'EGP', active: true, stockCount: 3, source: 'manual',
});
const result = (content: unknown, fields: Partial<TurnToolResult> = {}): TurnToolResult => ({
  namespacedName: CATALOG_EVIDENCE_TOOL, trust: 'official', ok: true, content, ...fields,
});
const read = (content: unknown) => evidenceFromToolResults([result(content)], NOW);

describe('current-turn commercial evidence (#320)', () => {
  it('backs only the known item price and exact currency in a canonical catalog row', () => {
    const { evidence, labels } = read({ items: [catalogItem()] });
    expect(labels).toEqual(['sales.catalog_search: SKU-GOLD 5000 EGP']);
    expect(commercialClaimGate('SKU-GOLD costs 5000 EGP', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('SKU-GOLD costs 5000 SAR', evidence).unverified).toEqual(['5000 SAR']);
    expect(commercialClaimGate('SKU-GOLD costs 5000', evidence).unverified).toEqual(['5000']);
    expect(commercialClaimGate('The price is 5000 EGP', evidence).unverified).toEqual(['5000 EGP']);
  });

  it('does not pool prices across named subjects or accept another item as evidence', () => {
    const { evidence } = read({ items: [catalogItem('SKU-GOLD'), catalogItem('SKU-BASIC', 250_000)] });
    expect(commercialClaimGate('SKU-GOLD costs 2500 EGP', evidence).unverified).toEqual(['2500 EGP']);
    expect(commercialClaimGate('SKU-UNKNOWN costs 5000 EGP', evidence).unverified).toEqual(['5000 EGP']);
    expect(commercialClaimGate('SKU-GOLD costs 2500 EGP; SKU-BASIC costs 5000 EGP', evidence).unverified)
      .toEqual(['2500 EGP', '5000 EGP']);
  });

  it('rejects out-of-stock, inactive and stale or future feed rows', () => {
    for (const changes of [
      { stockCount: 0 }, { active: false }, { source: 'feed', syncedAt: NOW - 2 * 86_400_000 },
      { source: 'store', syncedAt: NOW + 1000 }, { source: 'feed' }
    ]) {
      expect(read({ items: [{ ...catalogItem(), ...changes }] }).evidence.amounts).toEqual([]);
    }
    expect(read({ items: [{ ...catalogItem(), source: 'feed', syncedAt: NOW - 1000 }] }).evidence.amounts)
      .toEqual([{ value: 5000, currency: 'EGP' }]);
  });

  it('does not attest to a tool through naming or mine text, unrelated successes, or failed calls', () => {
    const typed = { items: [catalogItem()] };
    const { evidence } = evidenceFromToolResults([
      result(typed, { trust: 'untrusted' }), result(typed, { ok: false }),
      result(typed, { namespacedName: 'catalog_lookup' }), result(JSON.stringify(typed)),
      result([{ type: 'text', text: JSON.stringify(typed) }]), result({ other: typed }),
    ], NOW);
    expect(evidence.amounts).toEqual([]);
    expect(isOfficialHarnessTool({ name: 'catalog_lookup' })).toBe(false);
  });

  it('withholds conflicting same-SKU values, unrelated discounts and general promises', () => {
    const { evidence } = read({ items: [catalogItem(), catalogItem('SKU-GOLD', 250_000)], discountPct: 20, freeShipping: true });
    expect(evidence.amounts).toEqual([]);
    expect(commercialClaimGate('SKU-GOLD has a 20% discount and free shipping', evidence).unverified).toEqual(['20%', 'free shipping']);
  });
});
