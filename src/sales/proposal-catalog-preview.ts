import { STALE_FEED_MS } from './catalog-feed';
import type { SalesProposal } from './proposal-store';
import type { CatalogItem } from './types';

type CatalogPreviewStatus =
  | 'manual_review'
  | 'unknown_item'
  | 'currency_mismatch'
  | 'stale_stock_or_price'
  | 'insufficient_stock'
  | 'catalog_price_available'
  | 'price_changed'
  | 'price_matches';

interface CatalogPreviewLine {
  itemId: string;
  status: CatalogPreviewStatus;
  catalogUnitCents?: number;
}

type CatalogLookup = (brandId: string, sku: string) => CatalogItem | null;

export function previewProposalCatalog(proposal: SalesProposal, getItem: CatalogLookup, now = Date.now()): {
  mode: 'preview_only'; currency: string; lines: CatalogPreviewLine[];
} {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid catalog preview time');
  if (proposal.status !== 'draft') throw new Error('Only a draft can be compared with current catalog terms');
  const quantityBySku = new Map<string, number>();
  for (const line of proposal.items) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) throw new Error('Invalid proposal quantity');
    if (!line.sku) continue;
    const total = (quantityBySku.get(line.sku) ?? 0) + line.quantity;
    if (!Number.isSafeInteger(total)) throw new Error('Proposal quantity exceeds the safe range');
    quantityBySku.set(line.sku, total);
  }
  const catalog = new Map<string, CatalogItem | null>();
  for (const sku of quantityBySku.keys()) catalog.set(sku, getItem(proposal.brandId, sku));
  const lines = proposal.items.map((line): CatalogPreviewLine => {
    const itemId = line.id;
    if (!line.sku) return { itemId, status: 'manual_review' };
    const item = catalog.get(line.sku);
    if (!item || item.sku !== line.sku || item.active === false) return { itemId, status: 'unknown_item' };
    if (item.currency !== proposal.currency) return { itemId, status: 'currency_mismatch' };
    if ((item.source === 'feed' || item.source === 'store') &&
        (item.syncedAt === undefined || !Number.isSafeInteger(item.syncedAt) ||
         item.syncedAt <= 0 || item.syncedAt > now || now - item.syncedAt >= STALE_FEED_MS)) {
      return { itemId, status: 'stale_stock_or_price' };
    }
    if (!Number.isSafeInteger(item.stockCount) || item.stockCount < (quantityBySku.get(line.sku) ?? 1)) {
      return { itemId, status: 'insufficient_stock' };
    }
    if (!Number.isSafeInteger(item.priceCents) || item.priceCents < 0) return { itemId, status: 'manual_review' };
    const status = line.unitPriceCents === undefined ? 'catalog_price_available'
      : line.unitPriceCents === item.priceCents ? 'price_matches' : 'price_changed';
    return { itemId, status, catalogUnitCents: item.priceCents };
  });
  return { mode: 'preview_only', currency: proposal.currency, lines };
}
