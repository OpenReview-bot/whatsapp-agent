/**
 * Salla product to Fable catalog row (docs/salla/03 §3.1), with field names checked against
 * Salla's List Products reference: `price`, `sale_price`, `taxed_price`, `quantity`,
 * `unlimited_quantity`, `status` (`sale`, `out`, `hidden`), `is_available`, `sku`, `main_image`,
 * `images`, `urls.customer`, `promotion.title`, `options`.
 *
 * Money is converted with integer math on the decimal string, never a float multiply. A product
 * that is not on sale, not available or has no stock maps to `stockCount = 0`, which the
 * Commercial Claim Gate reads as "do not promise". Salla is the merchant's own source of truth, so
 * a live price change applies directly (the feed swing hold exists for third-party feeds that can
 * misparse, which a store API does not).
 */
import { isRecord } from '../../mcp/records';
import { sanitizeCatalogImageUrls } from '../../sales/catalog-rows';
import type { CatalogItem } from '../../sales/types';

export const UNLIMITED_STOCK = 9999;
const MAX_DESCRIPTION = 1500;
const MAX_PRESENTATION = 1000;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');

/** Minor units from a Salla amount (`149.5`, `"149.50"`, `{ amount: 149.5 }`); undefined when unreadable. */
export function toMinorUnits(raw: unknown): number | undefined {
  const value = isRecord(raw) ? raw.amount : raw;
  const source = typeof value === 'number' ? value.toFixed(2) : text(value);
  const match = /^(\d{1,12})(?:\.(\d{1,3}))?$/.exec(source);
  if (!match) return undefined;
  const fraction = (match[2] ?? '').padEnd(3, '0');
  const cents = Number(match[1]) * 100 + Number(fraction.slice(0, 2));
  // Half-up on the third decimal, still in integers.
  return Number(fraction[2]) >= 5 ? cents + 1 : cents;
}

function stripHtml(html: string): string {
  let out = '';
  let inTag = false;
  for (const char of html) {
    if (char === '<') inTag = true;
    else if (char === '>') {
      inTag = false;
      out += ' ';
    } else if (!inTag) out += char;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function availableOptions(options: unknown): string {
  if (!Array.isArray(options)) return '';
  const parts: string[] = [];
  for (const option of options) {
    if (!isRecord(option)) continue;
    const values = Array.isArray(option.values) ? option.values.filter((value) => isRecord(value) && value.is_out_of_stock !== true) : [];
    const names = values.map((value) => (isRecord(value) ? text(value.name) : '')).filter(Boolean);
    if (text(option.name) && names.length > 0) parts.push(`${text(option.name)}: ${names.join(', ')}`);
  }
  return parts.join('; ');
}

function salePriceActive(product: Record<string, unknown>, now: number): boolean {
  const end = text(product.sale_end);
  if (!end) return true;
  const endMs = Date.parse(end.replace(' ', 'T'));
  return !Number.isFinite(endMs) || endMs >= now;
}

export function effectivePriceCents(product: Record<string, unknown>, now: number): number | undefined {
  const sale = toMinorUnits(product.sale_price);
  if (sale !== undefined && sale > 0 && salePriceActive(product, now)) return sale;
  return toMinorUnits(product.taxed_price) ?? toMinorUnits(product.price);
}

export function stockCountOf(product: Record<string, unknown>): number {
  if (text(product.status) !== 'sale' || product.is_available === false) return 0;
  if (product.unlimited_quantity === true) return UNLIMITED_STOCK;
  const quantity = Number.parseInt(text(product.quantity) || '0', 10);
  return Number.isSafeInteger(quantity) && quantity > 0 ? quantity : 0;
}

/** The catalog row for one product, or undefined when it has no id, name or readable price. */
export function mapSallaProduct(product: unknown, context: { currency: string; now: number }): CatalogItem | undefined {
  if (!isRecord(product)) return undefined;
  const id = text(product.id);
  const name = text(product.name);
  const priceCents = effectivePriceCents(product, context.now);
  if (!/^\d{1,20}$/.test(id) || !name || priceCents === undefined) return undefined;
  const price = isRecord(product.price) ? product.price : {};
  const urls = isRecord(product.urls) ? product.urls : {};
  const promotion = isRecord(product.promotion) ? text(product.promotion.title) : '';
  const images = [text(product.main_image), ...(Array.isArray(product.images) ? product.images.map((image) => (isRecord(image) ? text(image.url) : '')) : [])]
    .filter(Boolean).slice(0, 5);
  const description = [stripHtml(text(product.description)), availableOptions(product.options)].filter(Boolean).join(' | ').slice(0, MAX_DESCRIPTION);
  const link = text(urls.customer) || text(product.url);
  const presentation = [promotion, link].filter(Boolean).join('\n').slice(0, MAX_PRESENTATION);
  const currency = (text(price.currency) || context.currency || 'SAR').toUpperCase();
  return {
    sku: text(product.sku) || `salla_prod_${id}`,
    name: name.slice(0, 300),
    category: 'general',
    priceCents,
    currency,
    stockCount: stockCountOf(product),
    benefits: description ? [description] : [],
    externalId: id,
    imageUrls: sanitizeCatalogImageUrls(images).urls,
    source: 'store',
    syncedAt: context.now,
    presentationText: presentation || undefined,
    active: true,
  };
}
