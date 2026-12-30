import { clampLimit, cleanCursor, cleanStr, normalizeOriginUrl, type ConnectorRuntime } from './runtime';

/** Shopify refuses filters beside page_info, so a cursor call sends only the cursor and the limit. */
function shopifyPage(args: Record<string, unknown>, filters: Record<string, string | undefined>) {
  const pageInfo = cleanCursor(args.pageInfo);
  return pageInfo ? { page_info: pageInfo, limit: clampLimit(args.limit) } : { ...filters, limit: clampLimit(args.limit) };
}

/**
 * #1049: Shopify supports an Admin API version for about a year, then serves the oldest
 * supported one in its place. Pin a supported default and let the owner move it forward.
 */
export const SHOPIFY_DEFAULT_API_VERSION = '2026-07';

export function shopifyApiVersion(raw: unknown): string {
  const value = cleanStr(raw);
  if (!value) return SHOPIFY_DEFAULT_API_VERSION;
  if (!/^20\d{2}-(01|04|07|10)$/.test(value)) {
    throw new Error('Shopify apiVersion must look like 2026-07 (a year and 01, 04, 07 or 10)');
  }
  return value;
}

export function buildShopifyRuntime(cfg: Record<string, string>): ConnectorRuntime {
  const domainRaw = cleanStr(cfg.storeDomain);
  const accessToken = cleanStr(cfg.accessToken);
  if (!domainRaw || !accessToken) {
    throw new Error('Shopify connector requires storeDomain and accessToken');
  }
  const origin = normalizeOriginUrl(domainRaw, 'Shopify storeDomain');
  return {
    presetId: 'shopify',
    baseUrl: `${origin}/admin/api/${shopifyApiVersion(cfg.apiVersion)}`,
    headers: { 'X-Shopify-Access-Token': accessToken, Accept: 'application/json' },
    pingPath: '/shop.json',
    tools: [
      {
        name: 'search_products',
        description: 'Search products in the Shopify store by title.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, pageInfo: { type: 'string', description: 'The nextPageInfo from the previous answer, for the next page.' } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_product',
        description: 'Get details for a Shopify product by ID.',
        inputSchema: { type: 'object', properties: { productId: { type: 'string' } }, required: ['productId'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'check_inventory',
        description: 'Check Shopify inventory levels for an inventory item ID.',
        inputSchema: { type: 'object', properties: { inventoryItemId: { type: 'string' } }, required: ['inventoryItemId'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'list_orders',
        description: 'List recent orders from the Shopify store.',
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' }, pageInfo: { type: 'string', description: 'The nextPageInfo from the previous answer, for the next page.' } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_order',
        description: 'Get a single Shopify order by order ID.',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        annotations: { readOnlyHint: true },
      },
    ],
    execute: (tool, args, httpGet) => {
      switch (tool) {
        case 'search_products':
          return httpGet('/products.json', shopifyPage(args, { title: cleanStr(args.query) || undefined }));
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}.json`);
        case 'check_inventory':
          return httpGet('/inventory_levels.json', { inventory_item_ids: cleanStr(args.inventoryItemId) });
        case 'list_orders':
          return httpGet('/orders.json', shopifyPage(args, { status: cleanStr(args.status) || 'any' }));
        case 'get_order':
          return httpGet(`/orders/${encodeURIComponent(cleanStr(args.orderId))}.json`);
        default:
          throw new Error(`Unknown Shopify tool '${tool}'`);
      }
    },
  };
}
