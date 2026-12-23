import type {
  CatalogFeedSourceDto,
  CatalogSyncHealthDto,
  FeedPlanChangeDto,
  FeedPlanDto,
  OrderTimelineEntryDto,
  SalesCatalogItemDto,
  StoreEventCountsDto,
} from '../api/client';

/** Canonical feed fields a mapping can rename, mirroring the backend contract. */
export const FEED_CANONICAL_FIELDS = [
  'externalId', 'sku', 'name', 'category', 'price', 'compareAtPrice',
  'currency', 'stock', 'benefits', 'imageUrls', 'active', 'presentationText',
] as const;

export const MAX_CATALOG_PHOTOS = 5;

export type SyncBadgeState = 'no_sources' | 'never_synced' | 'healthy' | 'degraded' | 'failed';

export interface SyncBadge {
  state: SyncBadgeState;
  failedSources: number;
  staleItems: number;
  rejectedRows: number;
  heldSwings: number;
  parkedOrders: number;
  failedEvents: number;
  lastSyncAt?: number;
}

/**
 * One honest badge for the whole catalog: failed beats degraded beats
 * healthy, and "never synced" is its own state rather than a green lie.
 */
export function deriveSyncBadge(
  health: CatalogSyncHealthDto,
  parkedOrders: number,
  events: StoreEventCountsDto | null,
): SyncBadge {
  const enabled = health.sources.filter((entry) => entry.source.enabled);
  const failedSources = enabled.filter((entry) => entry.lastRun?.status === 'failed' || entry.source.lastSyncStatus === 'failed').length;
  const rejectedRows = health.sources.reduce((sum, entry) => sum + (entry.lastRun?.summary.rejected ?? 0), 0);
  const heldSwings = health.sources.reduce((sum, entry) => sum + (entry.lastRun?.summary.swingsHeld ?? 0), 0);
  const lastSyncAt = health.sources.reduce<number | undefined>(
    (latest, entry) => {
      const at = entry.lastRun?.finishedAt ?? entry.source.lastSyncAt;
      return at !== undefined && (latest === undefined || at > latest) ? at : latest;
    },
    undefined,
  );
  const failedEvents = events?.byStatus.failed ?? 0;
  const base: SyncBadge = {
    state: 'healthy',
    failedSources,
    staleItems: health.totalStaleItems,
    rejectedRows,
    heldSwings,
    parkedOrders,
    failedEvents,
    lastSyncAt,
  };
  if (health.sources.length === 0) return { ...base, state: 'no_sources' };
  if (failedSources > 0 || failedEvents > 0) return { ...base, state: 'failed' };
  if (lastSyncAt === undefined) return { ...base, state: 'never_synced' };
  if (health.totalStaleItems > 0 || rejectedRows > 0 || heldSwings > 0 || parkedOrders > 0) {
    return { ...base, state: 'degraded' };
  }
  return base;
}

/** Providers whose default deliveries are id-only and need store API credentials. */
export function providerNeedsApiCredentials(provider: string): boolean {
  const slug = provider.trim().toLowerCase();
  return slug === 'nuvemshop' || slug === 'tiendanube';
}

export interface PhotoIssue {
  sku: string;
  kind: 'no_photos' | 'cover_broken';
}

/** Items customers would see without a photo, plus covers that failed to load. */
export function photoIssues(items: SalesCatalogItemDto[], brokenCovers: ReadonlySet<string>): PhotoIssue[] {
  const issues: PhotoIssue[] = [];
  for (const item of items) {
    if (!item.imageUrls || item.imageUrls.length === 0) issues.push({ sku: item.sku, kind: 'no_photos' });
    else if (brokenCovers.has(item.sku)) issues.push({ sku: item.sku, kind: 'cover_broken' });
  }
  return issues;
}

/** A photo URL safe to render: parses and uses https, like the server-side rule. */
export function safePhotoUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function validatePhotoUrls(urls: string[]): { ok: true; urls: string[] } | { ok: false; error: 'too_many' | 'not_https' | 'duplicate' } {
  const cleaned = urls.map((url) => url.trim()).filter(Boolean);
  if (cleaned.length > MAX_CATALOG_PHOTOS) return { ok: false, error: 'too_many' };
  if (new Set(cleaned).size !== cleaned.length) return { ok: false, error: 'duplicate' };
  for (const url of cleaned) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: 'not_https' };
    }
    if (parsed.protocol !== 'https:') return { ok: false, error: 'not_https' };
  }
  return { ok: true, urls: cleaned };
}

export interface PlanGroups {
  added: FeedPlanChangeDto[];
  changed: FeedPlanChangeDto[];
  retired: FeedPlanChangeDto[];
  held: FeedPlanChangeDto[];
}

/** Visible diff rows: unchanged rows collapse into the summary count only. */
export function groupPlanChanges(plan: FeedPlanDto): PlanGroups {
  const groups: PlanGroups = { added: [], changed: [], retired: [], held: [] };
  for (const change of plan.changes) {
    if (change.swingHeld) groups.held.push(change);
    else if (change.kind === 'added') groups.added.push(change);
    else if (change.kind === 'changed') groups.changed.push(change);
    else if (change.kind === 'retired') groups.retired.push(change);
  }
  return groups;
}

/** Confirmation ids the owner ticked, restricted to swings the plan actually holds. */
export function confirmedSwingIds(plan: FeedPlanDto, ticked: ReadonlySet<string>): string[] {
  return plan.changes.flatMap((change) => {
    const id = change.confirmationId;
    return change.swingHeld && id && ticked.has(id) ? [id] : [];
  });
}

export function mappingRows(source: CatalogFeedSourceDto): Array<{ field: string; feedName: string }> {
  return FEED_CANONICAL_FIELDS.map((field) => ({ field, feedName: source.mapping[field] ?? '' }));
}

export function timelineEntryLabel(entry: OrderTimelineEntryDto): string {
  if (entry.kind === 'store_event') return entry.eventType ?? 'store event';
  return entry.kind;
}

/** Order lifecycle steps in display order; cancelled/refunded are terminal branches. */
export const ORDER_LIFECYCLE = ['pending', 'paid', 'fulfilled', 'shipped', 'delivered'] as const;

export function lifecycleStep(status: string): number {
  const index = (ORDER_LIFECYCLE as readonly string[]).indexOf(status);
  return index;
}

/** An amount in minor units, shown with its currency code. */
export function money(cents: number, currency: string): string {
  return `${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}

/** A feed format from a select's value; anything unknown means auto-detect. */
export function feedFormat(value: string): CatalogFeedSourceDto['format'] {
  return value === 'json' || value === 'csv' || value === 'xml' ? value : 'auto';
}
