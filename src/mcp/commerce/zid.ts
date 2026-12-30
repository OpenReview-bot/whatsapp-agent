import { clampLimit, clampPage, cleanStr, PAGE_PROPERTY, type ConnectorRuntime } from './runtime';

export function buildZidRuntime(cfg: Record<string, string>): ConnectorRuntime {
  const authorization = cleanStr(cfg.authorization);
  const managerToken = cleanStr(cfg.managerToken);
  if (!authorization || !managerToken) {
    throw new Error('Zid connector requires authorization and managerToken');
  }
  const storeId = cleanStr(cfg.storeId);
  const headers: Record<string, string> = {
    Authorization: authorization.startsWith('Bearer ') ? authorization : `Bearer ${authorization}`,
    'X-Manager-Token': managerToken,
    Accept: 'application/json',
  };
  if (storeId) headers['Store-Id'] = storeId;
  return {
    presetId: 'zid',
    baseUrl: 'https://api.zid.sa/v1',
    headers,
    pingPath: '/managers/account/profile',
    tools: [
      {
        name: 'search_products',
        description: 'Search products in the Zid KSA store.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_product',
        description: 'Get a single Zid product by ID.',
        inputSchema: { type: 'object', properties: { productId: { type: 'string' } }, required: ['productId'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'list_orders',
        description: 'List recent orders in the Zid KSA store.',
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' }, page: PAGE_PROPERTY } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_order',
        description: 'Get a single Zid order by order ID.',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        annotations: { readOnlyHint: true },
      },
    ],
    execute: (tool, args, httpGet) => {
      switch (tool) {
        case 'search_products':
          return httpGet('/products/', { name: cleanStr(args.query) || undefined, page_size: clampLimit(args.limit), page: clampPage(args.page) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}/`);
        case 'list_orders':
          return httpGet('/managers/store/orders', {
            order_status: cleanStr(args.status) || undefined,
            per_page: clampLimit(args.limit),
            page: clampPage(args.page),
          });
        case 'get_order':
          return httpGet(`/managers/store/orders/${encodeURIComponent(cleanStr(args.orderId))}/view`);
        default:
          throw new Error(`Unknown Zid tool '${tool}'`);
      }
    },
  };
}
