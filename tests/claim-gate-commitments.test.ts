import { describe, expect, it } from 'bun:test';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { evidenceFromToolResults, isOfficialHarnessTool, type TurnToolResult } from '../src/domain/commercial-evidence';

describe('unscoped terms do not authorize commercial commitments (#320)', () => {
  for (const terms of [
    { free_shipping: true }, { delivery_fee: 0 }, { warranty_months: 12 },
    { refund_policy: 'contact the store for review' }, { same_day: 'not available today' },
  ]) {
    it(`does not infer a promise from ${Object.keys(terms).join(', ')}`, () => {
      const answer: TurnToolResult = {
        namespacedName: 'sales.catalog_search', trust: 'official', ok: true, content: {
          items: [{ sku: 'SKU-A', priceCents: 10_000, currency: 'EGP', stockCount: 4, active: true, ...terms }]
        }
      };
      const { evidence } = evidenceFromToolResults([answer]);
      expect(evidence.commitments).toEqual([]);
      expect(commercialClaimGate('SKU-A costs 100 EGP with free shipping and a one-year warranty', evidence).unverified)
        .toEqual(['free shipping', 'warranty']);
    });
  }

  it('holds every promise when the turn produced no evidence at all', () => {
    expect(commercialClaimGate('الشحن مجاني').unverified).toEqual(['مجاني']);
  });
});

describe('a tool that declares its trust is believed (#320)', () => {
  it('does not let a name prefix overrule an untrusted manifest', () => {
    // Sourcery's "Tool trust is misclassified": a tool that says it is untrusted was still treated as
    // official because its name began with catalog_.
    expect(isOfficialHarnessTool({ name: 'catalog_get_price', trust: 'untrusted' })).toBe(false);
    expect(isOfficialHarnessTool({ name: 'brand_facts', trust: 'untrusted' })).toBe(false);
  });

  it('believes a manifest that declares itself official, whatever its name', () => {
    expect(isOfficialHarnessTool({ name: 'get_product', trust: 'official' })).toBe(true);
  });

  it('does not infer trust from a name prefix when the manifest says nothing', () => {
    expect(isOfficialHarnessTool({ name: 'catalog_get_price' })).toBe(false);
    expect(isOfficialHarnessTool({ name: 'inventory_check' })).toBe(false);
    expect(isOfficialHarnessTool({ name: 'brand_lookup' })).toBe(false);
    expect(isOfficialHarnessTool({ name: 'web_scrape' })).toBe(false);
  });

  it('preserves declared trust in ToolRegistry.listManifests()', () => {
    const journal = new ActionJournal({ dbPath: ':memory:' });
    try {
      const registry = new ToolRegistry(journal);
      registry.register('default', {
        name: 'catalog_untrusted_feed',
        kind: 'read',
        scope: 'sales',
        trust: 'untrusted',
        validate: (v): v is Record<string, unknown> => typeof v === 'object' && v !== null,
        execute: async () => ({ price: 100, currency: 'EGP' })
      });
      registry.register('default', {
        name: 'erp_price_lookup',
        kind: 'read',
        scope: 'sales',
        trust: 'official',
        validate: (v): v is Record<string, unknown> => typeof v === 'object' && v !== null,
        execute: async () => ({ price: 5000, currency: 'EGP' })
      });
      const manifests = registry.listManifests('default');
      const untrusted = manifests.find((m) => m.name === 'catalog_untrusted_feed');
      const officialTool = manifests.find((m) => m.name === 'erp_price_lookup');
      expect(untrusted?.trust).toBe('untrusted');
      expect(untrusted && isOfficialHarnessTool(untrusted)).toBe(false);
      expect(officialTool?.trust).toBe('official');
      expect(officialTool && isOfficialHarnessTool(officialTool)).toBe(true);
    } finally {
      journal.close();
    }
  });
});
