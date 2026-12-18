import { describe, expect, test } from 'bun:test';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import {
  MAX_FEED_ITEMS,
  buildFeedPlan,
  catalogItemStaleness,
  fetchCatalogFeed,
  parseCatalogFeed,
  syncCatalogFeed,
} from '../src/sales/catalog-feed';
import type { CatalogFeedSource } from '../src/sales/types';

function makeSource(catalog: SalesCatalogStore, overrides: Partial<CatalogFeedSource> = {}): CatalogFeedSource {
  return catalog.createFeedSource('default', {
    name: overrides.name ?? 'Main feed',
    url: overrides.url,
    format: overrides.format ?? 'auto',
    mapping: overrides.mapping ?? {},
    currency: overrides.currency ?? 'EGP',
    priceSwingThresholdPct: overrides.priceSwingThresholdPct ?? 30,
    syncIntervalMinutes: overrides.syncIntervalMinutes ?? 360,
    enabled: overrides.enabled ?? true,
  });
}

const JSON_FEED = JSON.stringify([
  { id: 'p1', name: 'حذاء رياضي', category: 'shoes', price: 1299.5, currency: 'EGP', stock: 7, images: ['https://cdn.example.com/p1.jpg', 'https://cdn.example.com/p1b.jpg'], benefits: ['خفيف', 'مريح'] },
  { id: 'p2', name: 'تيشيرت', price: '450', stock: 0, image: 'https://cdn.example.com/p2.jpg' },
]);

describe('catalog feed parsing (#464)', () => {
  test('parses JSON with major-unit prices, images capped at 5, and stock', () => {
    const parsed = parseCatalogFeed(JSON_FEED, { currency: 'EGP' });
    expect(parsed.rejections).toHaveLength(0);
    expect(parsed.items).toHaveLength(2);
    const p1 = parsed.items.find((i) => i.externalId === 'p1');
    expect(p1?.priceCents).toBe(129950);
    expect(p1?.stockCount).toBe(7);
    expect(p1?.imageUrls).toEqual(['https://cdn.example.com/p1.jpg', 'https://cdn.example.com/p1b.jpg']);
    expect(p1?.sku).toBe('p1');
  });

  test('parses CSV with quoted commas and header mapping', () => {
    const csv = 'sku,title,price,qty\nA-1,"Bag, large","1,050.25",3\nA-2,Wallet,200,5\n';
    const parsed = parseCatalogFeed(csv, {
      format: 'csv',
      currency: 'EGP',
      mapping: { externalId: 'sku', name: 'title', price: 'price', stock: 'qty' },
    });
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]?.name).toBe('Bag, large');
    expect(parsed.items[0]?.priceCents).toBe(105025);
    expect(parsed.items[0]?.stockCount).toBe(3);
  });

  test('parses Google-Merchant style XML and rejects DOCTYPE payloads', () => {
    const xml = `<?xml version="1.0"?><rss><channel>
      <item><g:id>g1</g:id><g:title>Watch</g:title><g:price>2500.00 EGP</g:price><g:availability>in stock</g:availability><g:image_link>https://cdn.example.com/w.jpg</g:image_link></item>
      <item><g:id>g2</g:id><g:title>Strap</g:title><g:price>300 EGP</g:price><g:availability>out of stock</g:availability></item>
    </channel></rss>`;
    const parsed = parseCatalogFeed(xml, { format: 'xml', currency: 'EGP' });
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]?.priceCents).toBe(250000);
    expect(parsed.items[0]?.stockCount).toBeGreaterThan(0);
    expect(parsed.items[1]?.stockCount).toBe(0);

    const evil = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><item><g:id>x</g:id></item></rss>`;
    expect(() => parseCatalogFeed(evil, { format: 'xml', currency: 'EGP' })).toThrow();
  });

  test('rejects duplicate external ids, currency mismatches, and bad prices per row', () => {
    const feed = JSON.stringify([
      { id: 'd1', name: 'One', price: 100, stock: 1 },
      { id: 'd1', name: 'Dupe', price: 100, stock: 1 },
      { id: 'd2', name: 'Wrong currency', price: 100, currency: 'USD', stock: 1 },
      { id: 'd3', name: 'Bad price', price: -5, stock: 1 },
      { name: 'No id', price: 100, stock: 1 },
    ]);
    const parsed = parseCatalogFeed(feed, { currency: 'EGP' });
    expect(parsed.items).toHaveLength(1);
    expect(parsed.rejections).toHaveLength(4);
    const reasons = parsed.rejections.map((r) => r.reason).join(' ');
    expect(reasons).toContain('duplicate');
    expect(reasons).toContain('currency');
  });

  test('caps a feed at MAX_FEED_ITEMS rows', () => {
    const rows = Array.from({ length: MAX_FEED_ITEMS + 5 }, (_, i) => ({ id: `x${i}`, name: `Item ${i}`, price: 10, stock: 1 }));
    const parsed = parseCatalogFeed(JSON.stringify(rows), { currency: 'EGP' });
    expect(parsed.items.length).toBeLessThanOrEqual(MAX_FEED_ITEMS);
    expect(parsed.rejections.some((r) => r.reason.includes('too_large'))).toBe(true);
  });

  test('drops invalid photo URLs with a warning instead of storing them', () => {
    const feed = JSON.stringify([
      { id: 'ph1', name: 'Photo item', price: 10, stock: 1, images: ['javascript:alert(1)', 'https://cdn.example.com/ok.jpg', 'http://127.0.0.1/secret.jpg'] },
    ]);
    const parsed = parseCatalogFeed(feed, { currency: 'EGP' });
    expect(parsed.items[0]?.imageUrls).toEqual(['https://cdn.example.com/ok.jpg']);
    expect(parsed.warnings.length).toBeGreaterThan(0);
  });
});

describe('feed plan + apply (#464)', () => {
  test('dry-run plan writes nothing; apply adds, changes with old→new price, and retires missing items', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog);
    catalog.upsertItem('default', { sku: 'manual-1', name: 'Manual', category: 'general', priceCents: 500, currency: 'EGP', stockCount: 2, benefits: [] });

    const planResult = await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: true });
    expect(planResult.applied).toBe(false);
    expect(planResult.plan.summary.added).toBe(2);
    expect(catalog.listItems('default')).toHaveLength(1); // only the manual item; dry-run wrote nothing

    const applied = await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: false });
    expect(applied.applied).toBe(true);
    const p1 = catalog.getItem('default', 'p1');
    expect(p1?.source).toBe('feed');
    expect(p1?.syncedAt).toBeGreaterThan(0);
    expect(p1?.imageUrls?.[0]).toBe('https://cdn.example.com/p1.jpg');

    // Second feed: p1 price moves, p2 disappears → retired, manual untouched.
    const feed2 = JSON.stringify([{ id: 'p1', name: 'حذاء رياضي', price: 1399.5, stock: 4 }]);
    const second = await syncCatalogFeed(catalog, 'default', source.id, { content: feed2, dryRun: true });
    const change = second.plan.changes.find((c) => c.sku === 'p1');
    expect(change?.kind).toBe('changed');
    expect(change?.before?.priceCents).toBe(129950);
    expect(change?.after?.priceCents).toBe(139950);
    expect(second.plan.summary.retired).toBe(1);

    await syncCatalogFeed(catalog, 'default', source.id, { content: feed2, dryRun: false });
    expect(catalog.getItem('default', 'p2')).toBeNull();
    const retired = catalog.getItemIncludingRetired('default', 'p2');
    expect(retired?.active).toBe(false); // retire-not-delete: the row survives for references
    expect(catalog.getItem('default', 'manual-1')?.priceCents).toBe(500);
    catalog.close();
  });

  test('a partial feed preserves listings and cannot replace a manual SKU', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog);
    catalog.upsertItem('default', { sku: 'manual-1', name: 'Manual', category: 'general', priceCents: 500, currency: 'EGP', stockCount: 2, benefits: [] });
    await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: false });
    const result = await syncCatalogFeed(catalog, 'default', source.id, {
      content: JSON.stringify([
        { id: 'p1', name: 'Invalid update', price: -1 },
        { id: 'manual-1', name: 'Feed variant', price: 300, stock: 4 }
      ]),
      dryRun: false
    });
    expect(result.plan.rejections).toHaveLength(2);
    expect(catalog.getItem('default', 'p1')?.priceCents).toBe(129950);
    expect(catalog.getItem('default', 'p2')).not.toBeNull();
    expect(catalog.getItem('default', 'manual-1')?.priceCents).toBe(500);
    catalog.close();
  });

  test('price-swing gate holds large moves until the owner confirms', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog, { priceSwingThresholdPct: 20 });
    await syncCatalogFeed(catalog, 'default', source.id, { content: JSON.stringify([{ id: 's1', name: 'Swing', price: 100, stock: 1 }]), dryRun: false });

    const swingFeed = JSON.stringify([{ id: 's1', name: 'Swing', price: 200, stock: 1 }]); // +100%
    const held = await syncCatalogFeed(catalog, 'default', source.id, { content: swingFeed, dryRun: false });
    expect(held.heldSwings).toContain('s1');
    expect(catalog.getItem('default', 's1')?.priceCents).toBe(10000); // unchanged

    const confirmationId = held.plan.changes[0]?.confirmationId;
    if (!confirmationId) throw new Error('expected a reviewable change');
    const newer = JSON.stringify([{ id: 's1', name: 'Swing', price: 300, stock: 1 }]);
    const stale = await syncCatalogFeed(catalog, 'default', source.id, { content: newer, dryRun: false, confirmSwings: [confirmationId] });
    expect(stale.heldSwings).toContain('s1');
    expect(catalog.getItem('default', 's1')?.priceCents).toBe(10000);
    const confirmed = await syncCatalogFeed(catalog, 'default', source.id, { content: swingFeed, dryRun: false, confirmSwings: [confirmationId] });
    expect(confirmed.heldSwings).toHaveLength(0);
    expect(catalog.getItem('default', 's1')?.priceCents).toBe(20000);
    catalog.close();
  });

  test('a fetch failure applies nothing and records a failed run', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog, { url: 'https://feeds.example.com/catalog.json' });
    await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: false });
    const before = catalog.listItems('default').length;

    const failingFetch = (async () => new Response('boom', { status: 503 })) as typeof fetch;
    const result = await syncCatalogFeed(catalog, 'default', source.id, { dryRun: false, fetchImpl: failingFetch });
    expect(result.applied).toBe(false);
    expect(result.run.status).toBe('failed');
    expect(catalog.listItems('default')).toHaveLength(before);
    catalog.close();
  });

  test('remote fetch refuses private destinations through the SSRF guard', async () => {

    expect(await fetchCatalogFeed('https://127.0.0.1/feed.json', { lookupImpl: async () => ['127.0.0.1'] }).then(() => false, () => true)).toBe(true);

    expect(await fetchCatalogFeed('https://169.254.169.254/latest/meta-data', { lookupImpl: async () => ['169.254.169.254'] }).then(() => false, () => true)).toBe(true);
  });

  test('sync health reports stale feed items; manual items are never stale', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog);
    const old = Date.now() - 72 * 3_600_000;
    await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: false, now: old });
    catalog.upsertItem('default', { sku: 'm1', name: 'Manual', category: 'g', priceCents: 1, currency: 'EGP', stockCount: 1, benefits: [] });

    const feedItem = catalog.getItem('default', 'p1');
    expect(feedItem && catalogItemStaleness(feedItem, Date.now()).stale).toBe(true);
    const manual = catalog.getItem('default', 'm1');
    expect(manual && catalogItemStaleness(manual, Date.now()).stale).toBe(false);

    const health = catalog.getSyncHealth('default', Date.now());
    expect(health.totalStaleItems).toBe(2);
    expect(health.sources[0]?.lastRun?.status).toBe('applied');
    catalog.close();
  });

  test('buildFeedPlan marks unchanged items without touching them', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog);
    await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: false });
    const parsed = parseCatalogFeed(JSON_FEED, { currency: 'EGP' });
    const plan = buildFeedPlan(catalog, 'default', source, parsed);
    expect(plan.summary.unchanged).toBe(2);
    expect(plan.summary.added).toBe(0);
    catalog.close();
  });
});

describe('catalog item media + source fields (#464)', () => {
  test('manual upsert validates image URLs: https only, at most 5, deduped', () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const saved = catalog.upsertItem('default', {
      sku: 'img1', name: 'With photos', category: 'g', priceCents: 100, currency: 'EGP', stockCount: 1, benefits: [],
      imageUrls: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'],
    });
    expect(saved.imageUrls).toEqual(['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg']);
    expect(saved.source).toBe('manual');
    expect(() => catalog.upsertItem('default', {
      sku: 'img2', name: 'Bad', category: 'g', priceCents: 100, currency: 'EGP', stockCount: 1, benefits: [],
      imageUrls: ['http://cdn.example.com/insecure.jpg'],
    })).toThrow();
    expect(() => catalog.upsertItem('default', {
      sku: 'img3', name: 'Too many', category: 'g', priceCents: 100, currency: 'EGP', stockCount: 1, benefits: [],
      imageUrls: Array.from({ length: 6 }, (_, i) => `https://cdn.example.com/${i}.jpg`),
    })).toThrow();
    catalog.close();
  });

  test('a manual price edit without photos preserves them; a feed row without photos clears them', async () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = makeSource(catalog);
    await syncCatalogFeed(catalog, 'default', source.id, { content: JSON_FEED, dryRun: false });
    expect(catalog.getItem('default', 'p1')?.imageUrls).toHaveLength(2);

    // Manual edit (no imageUrls field) keeps the synced photos.
    const p1 = catalog.getItem('default', 'p1');
    if (!p1) throw new Error('p1 missing');
    catalog.upsertItem('default', { ...p1, imageUrls: undefined, priceCents: 111100 });
    expect(catalog.getItem('default', 'p1')?.imageUrls).toHaveLength(2);
    expect(catalog.getItem('default', 'p1')?.source).toBe('feed');

    // The feed drops the photos: sync is the source of truth and clears them.
    const noPhotos = JSON.stringify([{ id: 'p1', name: 'حذاء رياضي', price: 1111, stock: 7 }, { id: 'p2', name: 'تيشيرت', price: 450, stock: 0 }]);
    await syncCatalogFeed(catalog, 'default', source.id, { content: noPhotos, dryRun: false });
    expect(catalog.getItem('default', 'p1')?.imageUrls).toBeUndefined();
    catalog.close();
  });
});
