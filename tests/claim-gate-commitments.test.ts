import { describe, expect, it } from 'bun:test';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { commercialClaimGate } from '../src/domain/commercial-claims';
import { evidenceFromToolResults, isOfficialHarnessTool, type TurnToolResult } from '../src/domain/commercial-evidence';

// #320, from Sourcery's "Promises always held": a promise waits for the owner unless an official fact
// from this turn allows it. Before this, every promise was held however well the turn backed it, so a
// reply that only restated the catalog's own free delivery or refund window still never sent.

const official = (content: unknown, name = 'catalog.get_product'): TurnToolResult => ({
  namespacedName: name,
  trust: 'official',
  ok: true,
  content
});

describe('commitment evidence from official facts (#320)', () => {
  it('reads a free-delivery fact from the catalog result', () => {
    const { evidence, labels } = evidenceFromToolResults([official({ free_shipping: true })]);
    expect(evidence.commitments).toEqual(['free']);
    expect(labels.join(' ')).toContain('free');
  });

  it('reads a refund window and a warranty as facts', () => {
    const { evidence } = evidenceFromToolResults([official({ refund_days: 14, warranty_months: 12 })]);
    expect(evidence.commitments).toContain('refund');
    expect(evidence.commitments).toContain('guarantee');
  });

  it('treats a zero delivery fee as free and a real fee as not free', () => {
    expect(evidenceFromToolResults([official({ delivery_fee: 0 })]).evidence.commitments).toEqual(['free']);
    expect(evidenceFromToolResults([official({ delivery_fee: 45 })]).evidence.commitments).toEqual([]);
  });

  it('does not read a fact that denies the promise', () => {
    expect(evidenceFromToolResults([official({ refund_policy: 'no refunds' })]).evidence.commitments).toEqual([]);
    expect(evidenceFromToolResults([official({ free_shipping: false })]).evidence.commitments).toEqual([]);
  });

  it('takes commitments from an untrusted tool, a failed call or a non-JSON body as nothing', () => {
    const untrusted: TurnToolResult = { namespacedName: 'web.scrape', trust: 'untrusted', ok: true, content: { free_shipping: true } };
    const failed: TurnToolResult = { namespacedName: 'catalog.get_product', trust: 'official', ok: false, content: { free_shipping: true } };
    expect(evidenceFromToolResults([untrusted, failed]).evidence.commitments).toEqual([]);
  });
});

describe('a promise backed by an official fact is not held (#320)', () => {
  it('sends a free-delivery promise the catalog backs', () => {
    const { evidence } = evidenceFromToolResults([official({ free_shipping: true })]);
    const gate = commercialClaimGate('الشحن مجاني على الطلب ده', evidence);
    expect(gate.claims.length).toBeGreaterThan(0);
    expect(gate.unverified).toEqual([]);
  });

  it('still holds a promise the turn does not back', () => {
    const { evidence } = evidenceFromToolResults([official({ free_shipping: true })]);
    const gate = commercialClaimGate('الشحن مجاني وضمان سنة كاملة', evidence);
    expect(gate.unverified.length).toBeGreaterThan(0);
    expect(gate.unverified.join(' ')).not.toContain('مجاني');
  });

  it('holds every promise when the turn produced no evidence at all', () => {
    const gate = commercialClaimGate('الشحن مجاني');
    expect(gate.unverified).toEqual(['مجاني']);
  });

  it('names the allowed commitment in the trace the owner reads', () => {
    const { evidence } = evidenceFromToolResults([official({ free_shipping: true })]);
    const gate = commercialClaimGate('الشحن مجاني', evidence);
    expect(gate.evidence.join(' ')).toContain('free');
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

  it('falls back to the name prefix only when the manifest says nothing', () => {
    expect(isOfficialHarnessTool({ name: 'catalog_get_price' })).toBe(true);
    expect(isOfficialHarnessTool({ name: 'inventory_check' })).toBe(true);
    expect(isOfficialHarnessTool({ name: 'brand_lookup' })).toBe(true);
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
