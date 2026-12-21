import { describe, expect, it } from 'bun:test';
import {
  confirmedSwingIds,
  deriveSyncBadge,
  groupPlanChanges,
  lifecycleStep,
  mappingRows,
  photoIssues,
  providerNeedsApiCredentials,
  safePhotoUrl,
  validatePhotoUrls,
} from '../src/components/catalog-sync-helpers';
import type { CatalogSyncHealthDto, FeedPlanDto, SalesCatalogItemDto } from '../src/api/client';

const source = {
  id: 'src-1', brandId: 'brand-a', name: 'Feed', url: 'https://example.com/feed.json', format: 'json' as const,
  mapping: { price: 'amount' }, currency: 'EGP', priceSwingThresholdPct: 30, syncIntervalMinutes: 360, enabled: true,
};

function health(overrides: Partial<CatalogSyncHealthDto> = {}): CatalogSyncHealthDto {
  return {
    sources: [{
      source,
      lastRun: {
        id: 'run-1', sourceId: 'src-1', startedAt: 100, finishedAt: 200, status: 'applied', dryRun: false,
        summary: { added: 1, changed: 0, retired: 0, unchanged: 2, rejected: 0, swingsHeld: 0 }, heldSwings: [], rejections: [],
      },
      activeItems: 3, retiredItems: 0, staleItems: 0,
    }],
    totalStaleItems: 0,
    totalRetiredItems: 0,
    ...overrides,
  };
}

describe('#464 catalog sync helpers', () => {
  it('badge is honest: no sources, never synced, failed, degraded, healthy', () => {
    expect(deriveSyncBadge({ sources: [], totalStaleItems: 0, totalRetiredItems: 0 }, 0, null).state).toBe('no_sources');
    const never = health();
    never.sources[0].lastRun = undefined;
    expect(deriveSyncBadge(never, 0, null).state).toBe('never_synced');
    const failed = health();
    if (failed.sources[0].lastRun) failed.sources[0].lastRun.status = 'failed';
    expect(deriveSyncBadge(failed, 0, null).state).toBe('failed');
    expect(deriveSyncBadge(health(), 2, null).state).toBe('degraded');
    const clean = deriveSyncBadge(health(), 0, { byStatus: { pending: 0, processed: 1, ignored: 0, failed: 0 }, idOnlyIgnored: 0 });
    expect(clean.state).toBe('healthy');
    expect(clean.lastSyncAt).toBe(200);
    const failedEvents = deriveSyncBadge(health(), 0, { byStatus: { pending: 0, processed: 0, ignored: 0, failed: 1 }, idOnlyIgnored: 0 });
    expect(failedEvents.state).toBe('failed');
  });

  it('flags photo gaps and broken covers', () => {
    const items: SalesCatalogItemDto[] = [
      { sku: 'a', name: 'A', category: 'g', priceCents: 1, currency: 'EGP', stockCount: 1, benefits: [] },
      { sku: 'b', name: 'B', category: 'g', priceCents: 1, currency: 'EGP', stockCount: 1, benefits: [], imageUrls: ['https://x.example/b.jpg'] },
      { sku: 'c', name: 'C', category: 'g', priceCents: 1, currency: 'EGP', stockCount: 1, benefits: [], imageUrls: ['https://x.example/c.jpg'] },
    ];
    expect(photoIssues(items, new Set(['c']))).toEqual([
      { sku: 'a', kind: 'no_photos' },
      { sku: 'c', kind: 'cover_broken' },
    ]);
  });

  it('validates photo URL lists like the server: https, bounded, unique', () => {
    expect(validatePhotoUrls(['https://x.example/1.jpg', ''])).toEqual({ ok: true, urls: ['https://x.example/1.jpg'] });
    expect(validatePhotoUrls(['http://x.example/1.jpg'])).toEqual({ ok: false, error: 'not_https' });
    expect(validatePhotoUrls(['https://x.example/1.jpg', 'https://x.example/1.jpg'])).toEqual({ ok: false, error: 'duplicate' });
    expect(validatePhotoUrls(Array.from({ length: 6 }, (_, i) => `https://x.example/${i}.jpg`))).toEqual({ ok: false, error: 'too_many' });
  });

  it('groups plan changes and only confirms held swings the owner ticked', () => {
    const confirmationId = 'a'.repeat(64);
    const plan: FeedPlanDto = {
      sourceId: 'src-1', generatedAt: 1, totalRows: 3,
      changes: [
        { sku: 'n1', externalId: 'n1', kind: 'added' },
        { sku: 'c1', externalId: 'c1', kind: 'changed' },
        { sku: 'r1', externalId: 'r1', kind: 'retired' },
        { sku: 'u1', externalId: 'u1', kind: 'unchanged' },
        { sku: 's1', externalId: 's1', kind: 'changed', swingHeld: true, confirmationId },
      ],
      rejections: [], warnings: [],
      summary: { added: 1, changed: 2, retired: 1, unchanged: 1, rejected: 0, swingsHeld: 1 },
    };
    const groups = groupPlanChanges(plan);
    expect(groups.added.map((c) => c.sku)).toEqual(['n1']);
    expect(groups.changed.map((c) => c.sku)).toEqual(['c1']);
    expect(groups.retired.map((c) => c.sku)).toEqual(['r1']);
    expect(groups.held.map((c) => c.sku)).toEqual(['s1']);
    expect(confirmedSwingIds(plan, new Set())).toEqual([]);
    expect(confirmedSwingIds(plan, new Set([confirmationId]))).toEqual([confirmationId]);
    expect(confirmedSwingIds(plan, new Set(['b'.repeat(64)]))).toEqual([]);
  });

  it('only renders https photo URLs (CodeQL js/xss-through-dom)', () => {
    expect(safePhotoUrl('https://x.example/p.jpg')).toBe('https://x.example/p.jpg');
    expect(safePhotoUrl('javascript:alert(1)')).toBeUndefined();
    expect(safePhotoUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==')).toBeUndefined();
    expect(safePhotoUrl('http://x.example/p.jpg')).toBeUndefined();
    expect(safePhotoUrl('not a url')).toBeUndefined();
  });

  it('knows which providers need API credentials and orders lifecycle steps', () => {
    expect(providerNeedsApiCredentials('nuvemshop')).toBe(true);
    expect(providerNeedsApiCredentials('Tiendanube')).toBe(true);
    expect(providerNeedsApiCredentials('generic')).toBe(false);
    expect(lifecycleStep('paid')).toBe(1);
    expect(lifecycleStep('cancelled')).toBe(-1);
  });

  it('renders the full mapping table with blanks for unmapped fields', () => {
    const rows = mappingRows(source);
    expect(rows.find((row) => row.field === 'price')?.feedName).toBe('amount');
    expect(rows.find((row) => row.field === 'sku')?.feedName).toBe('');
    expect(rows).toHaveLength(12);
  });
});
