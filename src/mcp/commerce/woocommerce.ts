import { clampLimit, clampPage, cleanStr, normalizeOriginUrl, PAGE_PROPERTY, type ConnectorRuntime } from './runtime';

export function buildWooCommerceRuntime(cfg: Record<string, string>): ConnectorRuntime {
  const storeUrl = cleanStr(cfg.storeUrl);
  const key = cleanStr(cfg.consumerKey);
  const secret = cleanStr(cfg.consumerSecret);
  if (!storeUrl || !key || !secret) {
    throw new Error('WooCommerce connector requires storeUrl, consumerKey, and consumerSecret');
  }
  const base = normalizeOriginUrl(storeUrl, 'WooCommerce storeUrl');
  const basic = Buffer.from(`${key}:${secret}`, 'utf8').toString('base64');
  return {
    presetId: 'woocommerce',
    baseUrl: `${base}/wp-json/wc/v3`,
    headers: { Authorization: `Basic ${basic}`, Accept: 'application/json' },
    pingPath: '/system_status',
    tools: [
      {
        name: 'search_products',
        description: 'Search WooCommerce products by keyword.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_product',
        description: 'Get details for a WooCommerce product by ID.',
        inputSchema: { type: 'object', properties: { productId: { type: 'string' } }, required: ['productId'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'list_orders',
        description: 'List recent WooCommerce orders.',
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, search: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_order',
        description: 'Get a single WooCommerce order by ID.',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        annotations: { readOnlyHint: true },
      },
    ],
    execute: (tool, args, httpGet) => {
      switch (tool) {
        case 'search_products':
          return httpGet('/products', { search: cleanStr(args.query) || undefined, per_page: clampLimit(args.limit), page: clampPage(args.page) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}`);
        case 'list_orders':
          return httpGet('/orders', {
            status: cleanStr(args.status) || undefined,
            search: cleanStr(args.search) || undefined,
            per_page: clampLimit(args.limit),
            page: clampPage(args.page),
          });
        case 'get_order':
          return httpGet(`/orders/${encodeURIComponent(cleanStr(args.orderId))}`);
        default:
          throw new Error(`Unknown WooCommerce tool '${tool}'`);
      }
    },
  };
}
