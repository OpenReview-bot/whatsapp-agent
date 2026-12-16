import { describe, expect, it } from 'bun:test';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { evidenceFromToolResults, type TurnToolResult } from '../src/domain/commercial-evidence';

// #320 item 1: a claim may be backed only by what an official tool returned in this turn.
const CATALOG = 'catalog_lookup';

function toolResult(content: unknown, overrides: Partial<TurnToolResult> = {}): TurnToolResult {
  return { namespacedName: CATALOG, trust: 'official', ok: true, content, ...overrides };
}

describe('turn evidence from tool results (#320)', () => {
  it('reads catalog prices in the smallest unit and names the tool that returned them', () => {
    const { evidence, labels } = evidenceFromToolResults([
      toolResult(JSON.stringify({ items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP', anchor_price_cents: 600_000 }] })),
    ]);

    expect(evidence.amounts).toEqual([{ value: 5000, currency: 'EGP' }, { value: 6000, currency: 'EGP' }]);
    expect(labels).toEqual([`${CATALOG}: 5000 EGP`, `${CATALOG}: 6000 EGP`]);
  });

  it('reads a discount percentage the tool returned, and ignores one outside 0-100', () => {
    const { evidence } = evidenceFromToolResults([
      toolResult({ offer: { discount_pct: 10, total: 4500, currency: 'EGP' } }),
      toolResult({ offer: { discount_percent: 140 } }),
    ]);

    expect(evidence.percents).toEqual([10]);
    expect(evidence.amounts).toEqual([{ value: 4500, currency: 'EGP' }]);
  });

  it('takes nothing from an untrusted tool, a failed call, or a result with no structured numbers', () => {
    const { evidence, labels } = evidenceFromToolResults([
      toolResult({ price: 5000, currency: 'EGP' }, { trust: 'untrusted' }),
      toolResult({ price: 5000, currency: 'EGP' }, { ok: false }),
      toolResult('Your package is 5000 EGP, ask me anything else'),
      toolResult({ note: 'prices on request' }),
    ]);

    expect(evidence.amounts).toEqual([]);
    expect(evidence.percents).toEqual([]);
    expect(labels).toEqual([]);
  });

  it('reads the catalog values inside an MCP content part, not only bare JSON text', () => {
    // A real MCP server answers with parts: the structured result arrives as JSON inside a text part.
    const { evidence, labels } = evidenceFromToolResults([
      toolResult([{ type: 'text', text: JSON.stringify({ items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] }) }]),
    ]);

    expect(evidence.amounts).toEqual([{ value: 5000, currency: 'EGP' }]);
    expect(labels).toEqual([`${CATALOG}: 5000 EGP`]);
    expect(commercialClaimGate('الباقة الذهبية بـ 5000 جنيه', evidence).unverified).toEqual([]);
  });

  it('backs a price the catalog returned and still holds one it did not', () => {
    const { evidence } = evidenceFromToolResults([
      toolResult({ items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] }),
    ]);

    expect(commercialClaimGate('الباقة الذهبية بـ 5000 جنيه', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('الباقة الذهبية بخصم 40%', evidence).unverified).toEqual(['40%']);
    expect(commercialClaimGate('الباقة الذهبية بـ 3000 جنيه', evidence).unverified).toEqual(['3000 جنيه']);
  });

  it('rejects price evidence from non-catalog official tools and non-price amount keys', () => {
    const nonCatalog = evidenceFromToolResults([
      toolResult({ total: 5000, amount: 5000, currency: 'EGP' }, { namespacedName: 'crm_customer_profile' }),
    ]);
    expect(nonCatalog.evidence.amounts).toEqual([]);

    const nonPriceFields = evidenceFromToolResults([
      toolResult({ budget_amount: 4500, discount_amount: 500, discount_cents: 50_000, shipping_cost: 75, currency: 'EGP' }),
    ]);
    expect(nonPriceFields.evidence.amounts).toEqual([]);
    expect(commercialClaimGate('السعر 4500 جنيه', nonPriceFields.evidence).unverified).toEqual(['4500 جنيه']);
    expect(commercialClaimGate('السعر 500 جنيه', nonPriceFields.evidence).unverified).toEqual(['500 جنيه']);
  });

  it('scopes SKU prices so another product cannot back a named SKU price', () => {
    const { evidence } = evidenceFromToolResults([
      toolResult({
        items: [
          { sku: 'SKU-GOLD', price_cents: 500_000, currency: 'EGP' },
          { sku: 'SKU-BASIC', price_cents: 250_000, currency: 'EGP' },
        ]
      }),
    ]);

    expect(commercialClaimGate('SKU-GOLD costs 5000 EGP', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('SKU-GOLD costs 2500 EGP', evidence).unverified).toEqual(['2500 EGP']);
    expect(commercialClaimGate('SKU-UNKNOWN costs 5000 EGP', evidence).unverified).toEqual(['5000 EGP']);
  });
});

describe('how many held replies the evidence frees (#320)', () => {
  // A small, representative corpus of the priced replies the moderator currently holds, each with the
  // catalog result a real turn would have produced for it.
  const corpus: Array<{ reply: string; catalog: unknown }> = [
    { reply: 'الباقة الذهبية بـ 5000 جنيه', catalog: { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] } },
    { reply: 'الباقة الأساسية بـ 2500 جنيه', catalog: { items: [{ sku: 'basic', price_cents: 250_000, currency: 'EGP' }] } },
    { reply: 'سعر الباقة 3000 EGP', catalog: { items: [{ sku: 'plus', price_cents: 300_000, currency: 'EGP' }] } },
    { reply: 'الباقة السنوية بـ 50000 جنيه', catalog: { items: [{ sku: 'annual', price_cents: 5_000_000, currency: 'EGP' }] } },
    { reply: 'الإجمالي 7500 ريال', catalog: { total: 7500, currency: 'SAR' } },
    { reply: 'الباقة الذهبية بخصم 10%', catalog: { offer: { discount_pct: 10, total_cents: 450_000, currency: 'EGP' } } },
    { reply: 'الباقة بـ 5000 جنيه بخصم 40%', catalog: { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] } },
    { reply: 'الباقة بـ 3000 جنيه', catalog: { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] } },
    { reply: 'التوصيل مجاني', catalog: { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] } },
    { reply: 'الباقة بـ 5000 جنيه والتوصيل مجاني', catalog: { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] } },
    { reply: 'الباقة بألفين جنيه', catalog: { items: [{ sku: 'mini', price_cents: 200_000, currency: 'EGP' }] } },
    { reply: 'عندنا ضمان سنة كاملة', catalog: { items: [{ sku: 'gold', price_cents: 500_000, currency: 'EGP' }] } },
  ];

  it('reports the share of held replies the turn evidence frees, and sends only those', () => {
    let freed = 0;
    const stillHeld: string[] = [];
    for (const entry of corpus) {
      const { evidence } = evidenceFromToolResults([toolResult(JSON.stringify(entry.catalog))]);
      const gate = commercialClaimGate(entry.reply, evidence);
      if (gate.unverified.length === 0) freed += 1;
      else stillHeld.push(`${entry.reply} → ${gate.unverified.join(', ')}`);
    }
    // The number the owner needs: how much of the draft queue this turns back into sends.
    console.log(`claim gate evidence: ${freed}/${corpus.length} held replies now pass; still held: ${stillHeld.length ? stillHeld.join(' | ') : 'none'}`);

    // Prices the catalog returned pass; a discount it did not return, a promise, and a price it
    // never returned stay held.
    expect(freed).toBe(6);
    expect(stillHeld).toContain('الباقة بـ 5000 جنيه بخصم 40% → 40%');
    expect(stillHeld).toContain('التوصيل مجاني → مجاني');
    expect(stillHeld).toContain('الباقة بـ 3000 جنيه → 3000 جنيه');
    expect(stillHeld).toContain('عندنا ضمان سنة كاملة → ضمان');
    // A price written in words has no structured value to match against, so it stays held.
    expect(stillHeld).toContain('الباقة بألفين جنيه → بألفين جنيه');
  });
});
