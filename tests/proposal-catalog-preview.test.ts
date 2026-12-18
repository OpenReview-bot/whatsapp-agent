import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { previewProposalCatalog } from '../src/sales/proposal-catalog-preview';
import { ProposalStore } from '../src/sales/proposal-store';
import type { CatalogItem } from '../src/sales/types';

const brand = 'quote-fixture';
const chatId = '201000000001@s.whatsapp.net';
const now = 1770000000000;
const item = (sku: string, options: Partial<CatalogItem> = {}): CatalogItem => ({
  sku, name: sku, category: 'fixture', benefits: [], priceCents: 1000, currency: 'EGP', stockCount: 5, ...options,
});

test('the preview uses exact scoped SKUs and current availability, not duplicate line-by-line stock reads', () => {
  const store = new ProposalStore({ dbPath: ':memory:' });
  try {
    const quote = store.createDraft({ brandId: brand, chatId, currency: 'EGP', now, items: [
      { sku: 'repeat', description: 'A1', quantity: 3 },
      { sku: 'repeat', description: 'A2', quantity: 3 },
      { sku: 'stale', description: 'B', quantity: 1 },
      { sku: 'mismatch', description: 'C', quantity: 1 },
      { sku: 'other-brand-only', description: 'D', quantity: 1, unitPriceCents: 904 },
      { sku: 'catalog-price', description: 'E', quantity: 1 },
      { sku: 'changed', description: 'F', quantity: 1, unitPriceCents: 800 },
      { description: 'Manual quote', quantity: 1, unitPriceCents: 500 },
    ] });
    const items = new Map([
      ['repeat', item('repeat')], ['stale', item('stale', { source: 'feed', syncedAt: now - 86_400_000 })],
      ['mismatch', item('mismatch', { currency: 'USD' })], ['catalog-price', item('catalog-price')],
      ['changed', item('changed')],
    ]);
    const seen: string[] = [];
    const result = previewProposalCatalog(quote, (receivedBrand, sku) => {
      expect(receivedBrand).toBe(brand);
      seen.push(sku);
      return items.get(sku) ?? null;
    }, now);
    expect(result).toMatchObject({ currency: 'EGP', mode: 'preview_only' });
    expect(result.lines.map(line => line.status)).toEqual([
      'insufficient_stock', 'insufficient_stock', 'stale_stock_or_price', 'currency_mismatch',
      'unknown_item', 'catalog_price_available', 'price_changed', 'manual_review',
    ]);
    expect(result.lines.filter(line => 'catalogUnitCents' in line)).toMatchObject([{ catalogUnitCents: 1000 }, { catalogUnitCents: 1000 }]);
    expect(seen.filter(sku => sku === 'repeat')).toHaveLength(1);
    expect(store.getProposal(brand, quote.id)).toEqual(quote);
  } finally {
    store.close();
  }
});

test('owner catalog preview cannot be read for another brand and has no write route', async () => {
  const caps = createCapabilities(':memory:');
  try {
    caps.salesCatalog.upsertItem(brand, item('catalog-only'));
    const quote = caps.proposals.createDraft({
      brandId: brand, chatId, currency: 'EGP',
      items: [{ sku: 'catalog-only', description: 'Line', quantity: 1 }],
    });
    const app = new Hono();
    registerCapabilityRoutes(app, caps, 'fixture-owner', brand);
    const path = `/api/brands/${brand}/sales/proposals/${quote.id}/catalog-preview`;
    const headers = { 'x-agent-owner-token': 'fixture-owner' };
    expect((await app.request(path)).status).toBe(401);
    expect((await app.request(path.replace(brand, 'outside-brand'), { headers })).status).toBe(404);
    expect((await app.request(path, { method: 'POST', headers })).status).toBe(404);
    const response = await app.request(path, { headers });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ mode: 'preview_only', lines: [{ catalogUnitCents: 1000 }] });
    expect(caps.proposals.getProposal(brand, quote.id)?.pricingStatus).toBe('unpriced');
  } finally {
    caps.close();
  }
});

test('invalid clocks cannot make a synchronized price appear current', () => {
  const store = new ProposalStore({ dbPath: ':memory:' });
  try {
    const quote = store.createDraft({ brandId: brand, chatId, currency: 'EGP', now, items: [
      { sku: 'item', description: 'Line', quantity: 1 },
    ] });
    for (const time of [NaN, Infinity, 0, -1, now + 0.5]) {
      expect(() => previewProposalCatalog(quote, () => item('item', { source: 'store', syncedAt: now }), time))
        .toThrow('Invalid catalog preview time');
    }
    for (const syncedAt of [0, -1, now + 1]) {
      expect(previewProposalCatalog(quote, () => item('item', { source: 'store', syncedAt }), now).lines[0]?.status)
        .toBe('stale_stock_or_price');
    }
  } finally {
    store.close();
  }
});
