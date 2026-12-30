import { createLwaTokenSource } from './amazon-lwa';
import { clampLimit, cleanCursor, cleanStr, type ConnectorRuntime } from './runtime';

const AMAZON_REGION_HOSTS: Record<string, string> = {
  eu: 'https://sellingpartnerapi-eu.amazon.com',
  na: 'https://sellingpartnerapi-na.amazon.com',
  fe: 'https://sellingpartnerapi-fe.amazon.com',
};

/** The auth half of the runtime: a minted LWA token when the app credentials are saved, else the pasted token. */
function amazonAuth(cfg: Record<string, string>, fetcher: typeof fetch): Pick<ConnectorRuntime, 'headers' | 'authHeaders' | 'onAuthRejected'> {
  const refreshToken = cleanStr(cfg.refreshToken);
  const clientId = cleanStr(cfg.clientId);
  const clientSecret = cleanStr(cfg.clientSecret);
  if (refreshToken && clientId && clientSecret) {
    const source = createLwaTokenSource({ refreshToken, clientId, clientSecret }, { fetch: fetcher });
    return {
      headers: { Accept: 'application/json' },
      authHeaders: async () => ({ 'x-amz-access-token': await source.token() }),
      onAuthRejected: () => source.invalidate(),
    };
  }
  const accessToken = cleanStr(cfg.accessToken);
  if (!accessToken) {
    throw new Error('Amazon connector requires refreshToken, clientId and clientSecret (or a short-lived accessToken for a quick test)');
  }
  return { headers: { 'x-amz-access-token': accessToken, Accept: 'application/json' } };
}

export function buildAmazonRuntime(cfg: Record<string, string>, fetcher: typeof fetch = fetch): ConnectorRuntime {
  const region = (cleanStr(cfg.region) || 'eu').toLowerCase();
  const baseUrl = AMAZON_REGION_HOSTS[region] ?? 'https://sellingpartnerapi-eu.amazon.com';
  const marketplaceId = cleanStr(cfg.marketplaceId) || 'A17E79C6D8DWNP';
  return {
    presetId: 'amazon',
    baseUrl,
    ...amazonAuth(cfg, fetcher),
    pingPath: `/orders/v0/orders?MarketplaceIds=${encodeURIComponent(marketplaceId)}&CreatedAfter=${encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString())}&MaxResultsPerPage=1`,
    tools: [
      {
        name: 'search_catalog_items',
        description: 'Search Amazon SP-API catalog items by keywords.',
        inputSchema: { type: 'object', properties: { keywords: { type: 'string' }, pageSize: { type: 'number' }, pageToken: { type: 'string', description: 'The pagination.nextToken from the previous answer, with the same keywords.' } }, required: ['keywords'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'list_orders',
        description: 'List recent Amazon orders created after an ISO timestamp.',
        inputSchema: { type: 'object', properties: { createdAfter: { type: 'string' }, orderStatuses: { type: 'string' }, limit: { type: 'number' }, nextToken: { type: 'string', description: 'The NextToken from the previous answer, for the next page.' } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'get_order',
        description: 'Get a single Amazon order by AmazonOrderId.',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        annotations: { readOnlyHint: true },
      },
    ],
    execute: (tool, args, httpGet) => {
      switch (tool) {
        case 'search_catalog_items':
          return httpGet('/catalog/2022-04-01/items', {
            keywords: cleanStr(args.keywords),
            marketplaceIds: marketplaceId,
            includedData: 'summaries,attributes',
            pageSize: clampLimit(args.pageSize, 10, 20),
            pageToken: cleanCursor(args.pageToken),
          });
        case 'list_orders':
          return httpGet('/orders/v0/orders', {
            MarketplaceIds: marketplaceId,
            CreatedAfter: cleanStr(args.createdAfter) || new Date(Date.now() - 7 * 86_400_000).toISOString(),
            OrderStatuses: cleanStr(args.orderStatuses) || undefined,
            MaxResultsPerPage: clampLimit(args.limit, 10, 25),
            NextToken: cleanCursor(args.nextToken),
          });
        case 'get_order':
          return httpGet(`/orders/v0/orders/${encodeURIComponent(cleanStr(args.orderId))}`);
        default:
          throw new Error(`Unknown Amazon tool '${tool}'`);
      }
    },
  };
}
