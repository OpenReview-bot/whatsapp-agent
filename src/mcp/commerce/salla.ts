import { clampLimit, clampPage, cleanStr, PAGE_PROPERTY, type ConnectorRuntime } from './runtime';
import { createSallaTokenSource, type SallaPersist } from './salla-oauth';

/** The auth half of the runtime: a refreshed token when the app credentials are saved, else the pasted token. */
function sallaAuth(
  cfg: Record<string, string>, fetcher: typeof fetch, persist?: { key: string; save: SallaPersist },
): Pick<ConnectorRuntime, 'headers' | 'authHeaders' | 'onAuthRejected'> {
  const accessToken = cleanStr(cfg.accessToken);
  const refreshToken = cleanStr(cfg.refreshToken);
  const clientId = cleanStr(cfg.clientId);
  const clientSecret = cleanStr(cfg.clientSecret);
  if (refreshToken && clientId && clientSecret) {
    const expiresAt = Number(cleanStr(cfg.accessTokenExpiresAt));
    const source = createSallaTokenSource({
      refreshToken, clientId, clientSecret,
      accessToken: accessToken || undefined,
      accessTokenExpiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : undefined,
    }, { fetch: fetcher, persistKey: persist?.key, persist: persist?.save });
    return {
      headers: { Accept: 'application/json' },
      authHeaders: async () => ({ Authorization: `Bearer ${await source.token()}` }),
      onAuthRejected: () => source.invalidate(),
    };
  }
  if (!accessToken) throw new Error('Salla connector requires accessToken (or refreshToken, clientId and clientSecret)');
  return { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } };
}

export function buildSallaRuntime(
  cfg: Record<string, string>, fetcher: typeof fetch = fetch, persist?: { key: string; save: SallaPersist },
): ConnectorRuntime {
  return {
    presetId: 'salla',
    baseUrl: 'https://api.salla.dev/admin/v2',
    ...sallaAuth(cfg, fetcher, persist),
    pingPath: '/store/info',
    tools: [
      {
        name: 'search_products',
        description: 'Search products in the Salla KSA store by keyword.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_product',
        description: 'Get details, price, and stock for a single Salla product by ID.',
        inputSchema: { type: 'object', properties: { productId: { type: 'string' } }, required: ['productId'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'list_orders',
        description: 'List recent orders from the Salla store (optional keyword/status filter).',
        inputSchema: { type: 'object', properties: { keyword: { type: 'string' }, status: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_order',
        description: 'Get a single Salla order by order ID.',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'search_customers',
        description: 'Search Salla customers by name, email, or phone number.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY }, required: ['query'] },
        annotations: { readOnlyHint: true },
      },
    ],
    execute: (tool, args, httpGet) => {
      switch (tool) {
        case 'search_products':
          return httpGet('/products', { keyword: cleanStr(args.query) || undefined, per_page: clampLimit(args.limit), page: clampPage(args.page) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}`);
        case 'list_orders':
          return httpGet('/orders', {
            keyword: cleanStr(args.keyword) || undefined,
            status: cleanStr(args.status) || undefined,
            per_page: clampLimit(args.limit),
            page: clampPage(args.page),
          });
        case 'get_order':
          return httpGet(`/orders/${encodeURIComponent(cleanStr(args.orderId))}`);
        case 'search_customers':
          return httpGet('/customers', { keyword: cleanStr(args.query), per_page: clampLimit(args.limit), page: clampPage(args.page) });
        default:
          throw new Error(`Unknown Salla tool '${tool}'`);
      }
    },
  };
}
