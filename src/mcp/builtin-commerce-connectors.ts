/**
 * Built-in MCP-shaped clients for e-commerce platforms that commonly do not
 * ship a hosted Streamable HTTP MCP endpoint for merchants (Salla KSA, Zid KSA,
 * Shopify Admin, WooCommerce REST, Amazon SP-API).
 *
 * Every outbound request passes through the SSRF-guarded pinned fetch
 * (`createMcpGuardedFetch`) so metadata/link-local blocking, DNS pinning, and
 * redirect rejection apply identically to remote MCP servers (FL-091).
 */
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { readRequestBodyTextWithCap } from '../agent/media-bounds';
import { checkOutboundUrlDeliverable, type DnsLookup } from '../security/ssrf-guard';
import type { McpClientLike, McpServerConfig } from './mcp-client-types';

/** Commerce API answers are small JSON pages; anything bigger is refused, not buffered. */
const COMMERCE_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

type ToolListEntry = Awaited<ReturnType<McpClientLike['listTools']>>['tools'][number];
type ResourceListEntry = { uri: string; name: string; description?: string; mimeType?: string };

interface ConnectorRuntime {
  presetId: string;
  baseUrl: string;
  headers: Record<string, string>;
  pingPath: string;
  tools: ToolListEntry[];
  extraQuery?: Record<string, string>;
  execute: (
    toolName: string,
    args: Record<string, unknown>,
    httpGet: (path: string, query?: Record<string, string | number | undefined>) => Promise<unknown>,
  ) => Promise<unknown>;
}

const AMAZON_REGION_HOSTS: Record<string, string> = {
  eu: 'https://sellingpartnerapi-eu.amazon.com',
  na: 'https://sellingpartnerapi-na.amazon.com',
  fe: 'https://sellingpartnerapi-fe.amazon.com',
};

function cleanStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function clampLimit(val: unknown, fallback = 10, max = 25): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.floor(num));
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function normalizeOriginUrl(raw: string, label: string): string {
  const trimmed = trimTrailingSlashes(raw.trim());
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  // Store credentials (WooCommerce Basic auth, Shopify tokens) ride on every request, so a
  // plaintext URL would hand them to anyone on the path.
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  return `${parsed.origin}${trimTrailingSlashes(parsed.pathname)}`;
}

function buildSallaRuntime(cfg: Record<string, string>): ConnectorRuntime {
  const token = cleanStr(cfg.accessToken);
  if (!token) throw new Error('Salla connector requires accessToken');
  return {
    presetId: 'salla',
    baseUrl: 'https://api.salla.dev/admin/v2',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    pingPath: '/store/info',
    tools: [
      {
        name: 'search_products',
        description: 'Search products in the Salla KSA store by keyword.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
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
        inputSchema: { type: 'object', properties: { keyword: { type: 'string' }, status: { type: 'string' }, limit: { type: 'number' } } },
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
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
        annotations: { readOnlyHint: true },
      },
    ],
    execute: (tool, args, httpGet) => {
      switch (tool) {
        case 'search_products':
          return httpGet('/products', { keyword: cleanStr(args.query) || undefined, per_page: clampLimit(args.limit) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}`);
        case 'list_orders':
          return httpGet('/orders', {
            keyword: cleanStr(args.keyword) || undefined,
            status: cleanStr(args.status) || undefined,
            per_page: clampLimit(args.limit),
          });
        case 'get_order':
          return httpGet(`/orders/${encodeURIComponent(cleanStr(args.orderId))}`);
        case 'search_customers':
          return httpGet('/customers', { keyword: cleanStr(args.query), per_page: clampLimit(args.limit) });
        default:
          throw new Error(`Unknown Salla tool '${tool}'`);
      }
    },
  };
}

function buildZidRuntime(cfg: Record<string, string>): ConnectorRuntime {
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
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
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
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' } } },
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
          return httpGet('/products/', { name: cleanStr(args.query) || undefined, page_size: clampLimit(args.limit) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}/`);
        case 'list_orders':
          return httpGet('/managers/store/orders', {
            order_status: cleanStr(args.status) || undefined,
            per_page: clampLimit(args.limit),
          });
        case 'get_order':
          return httpGet(`/managers/store/orders/${encodeURIComponent(cleanStr(args.orderId))}/view`);
        default:
          throw new Error(`Unknown Zid tool '${tool}'`);
      }
    },
  };
}

function buildShopifyRuntime(cfg: Record<string, string>): ConnectorRuntime {
  const domainRaw = cleanStr(cfg.storeDomain);
  const accessToken = cleanStr(cfg.accessToken);
  if (!domainRaw || !accessToken) {
    throw new Error('Shopify connector requires storeDomain and accessToken');
  }
  const origin = normalizeOriginUrl(domainRaw, 'Shopify storeDomain');
  return {
    presetId: 'shopify',
    baseUrl: `${origin}/admin/api/2025-01`,
    headers: { 'X-Shopify-Access-Token': accessToken, Accept: 'application/json' },
    pingPath: '/shop.json',
    tools: [
      {
        name: 'search_products',
        description: 'Search products in the Shopify store by title.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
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
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' } } },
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
          return httpGet('/products.json', { title: cleanStr(args.query) || undefined, limit: clampLimit(args.limit) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}.json`);
        case 'check_inventory':
          return httpGet('/inventory_levels.json', { inventory_item_ids: cleanStr(args.inventoryItemId) });
        case 'list_orders':
          return httpGet('/orders.json', { status: cleanStr(args.status) || 'any', limit: clampLimit(args.limit) });
        case 'get_order':
          return httpGet(`/orders/${encodeURIComponent(cleanStr(args.orderId))}.json`);
        default:
          throw new Error(`Unknown Shopify tool '${tool}'`);
      }
    },
  };
}

function buildWooCommerceRuntime(cfg: Record<string, string>): ConnectorRuntime {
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
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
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
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, search: { type: 'string' }, limit: { type: 'number' } } },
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
          return httpGet('/products', { search: cleanStr(args.query) || undefined, per_page: clampLimit(args.limit) });
        case 'get_product':
          return httpGet(`/products/${encodeURIComponent(cleanStr(args.productId))}`);
        case 'list_orders':
          return httpGet('/orders', {
            status: cleanStr(args.status) || undefined,
            search: cleanStr(args.search) || undefined,
            per_page: clampLimit(args.limit),
          });
        case 'get_order':
          return httpGet(`/orders/${encodeURIComponent(cleanStr(args.orderId))}`);
        default:
          throw new Error(`Unknown WooCommerce tool '${tool}'`);
      }
    },
  };
}

function buildAmazonRuntime(cfg: Record<string, string>): ConnectorRuntime {
  const region = (cleanStr(cfg.region) || 'eu').toLowerCase();
  const baseUrl = AMAZON_REGION_HOSTS[region] ?? 'https://sellingpartnerapi-eu.amazon.com';
  const marketplaceId = cleanStr(cfg.marketplaceId) || 'A17E79C6D8DWNP';
  const accessToken = cleanStr(cfg.accessToken);
  if (!accessToken) throw new Error('Amazon connector requires accessToken');
  return {
    presetId: 'amazon',
    baseUrl,
    headers: { 'x-amz-access-token': accessToken, Accept: 'application/json' },
    pingPath: `/orders/v0/orders?MarketplaceIds=${encodeURIComponent(marketplaceId)}&CreatedAfter=${encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString())}&MaxResultsPerPage=1`,
    tools: [
      {
        name: 'search_catalog_items',
        description: 'Search Amazon SP-API catalog items by keywords.',
        inputSchema: { type: 'object', properties: { keywords: { type: 'string' }, pageSize: { type: 'number' } }, required: ['keywords'] },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'list_orders',
        description: 'List recent Amazon orders created after an ISO timestamp.',
        inputSchema: { type: 'object', properties: { createdAfter: { type: 'string' }, orderStatuses: { type: 'string' }, limit: { type: 'number' } } },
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
          });
        case 'list_orders':
          return httpGet('/orders/v0/orders', {
            MarketplaceIds: marketplaceId,
            CreatedAfter: cleanStr(args.createdAfter) || new Date(Date.now() - 7 * 86_400_000).toISOString(),
            OrderStatuses: cleanStr(args.orderStatuses) || undefined,
            MaxResultsPerPage: clampLimit(args.limit, 10, 25),
          });
        case 'get_order':
          return httpGet(`/orders/v0/orders/${encodeURIComponent(cleanStr(args.orderId))}`);
        default:
          throw new Error(`Unknown Amazon tool '${tool}'`);
      }
    },
  };
}

function resolveRuntime(server: McpServerConfig): ConnectorRuntime {
  const cfg = server.connectorConfig ?? {};
  switch (server.presetId) {
    case 'salla':
      return buildSallaRuntime(cfg);
    case 'zid':
      return buildZidRuntime(cfg);
    case 'shopify':
      return buildShopifyRuntime(cfg);
    case 'woocommerce':
      return buildWooCommerceRuntime(cfg);
    case 'amazon':
      return buildAmazonRuntime(cfg);
    default:
      throw new Error(`Unsupported built-in connector preset '${server.presetId ?? ''}'`);
  }
}

export function createBuiltinConnectorClient(
  server: McpServerConfig,
  guardedFetch: typeof fetch,
  dnsLookupImpl?: DnsLookup,
): McpClientLike {
  const runtime = resolveRuntime(server);
  const timeoutMs = server.timeoutMs ?? 15_000;

  const httpGet = async (path: string, query?: Record<string, string | number | undefined>): Promise<unknown> => {
    const url = new URL(`${runtime.baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    const response = await guardedFetch(url.toString(), {
      method: 'GET',
      headers: runtime.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The store's answer is read with a cap, so a huge or endless body cannot exhaust memory.
    const text = await readRequestBodyTextWithCap(response, COMMERCE_RESPONSE_MAX_BYTES);
    if (!response.ok) {
      throw new Error(`${runtime.presetId} API returned HTTP ${response.status}`);
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return { raw: text };
    }
  };

  const overviewResource: ResourceListEntry = {
    uri: `connector://${runtime.presetId}/overview`,
    name: `${runtime.presetId} connector overview`,
    description: `Available read-only catalog and order tools for ${server.name} (${runtime.presetId}).`,
    mimeType: 'application/json',
  };

  return {
    async connect(_transport: Transport) {
      const deliverable = await checkOutboundUrlDeliverable(runtime.baseUrl, {
        blockMode: 'metadata-only',
        allowHttp: true,
        lookupImpl: dnsLookupImpl,
      });
      if (!deliverable.ok) {
        throw new Error(`Built-in connector '${server.name}' URL blocked by SSRF guard: ${deliverable.message}`);
      }
      await httpGet(runtime.pingPath);
    },
    async ping(options) {
      const url = `${runtime.baseUrl}${runtime.pingPath}`;
      const response = await guardedFetch(url, {
        method: 'GET',
        headers: runtime.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(options?.timeout ?? 5_000),
      });
      if (!response.ok) {
        throw new Error(`${runtime.presetId} ping returned HTTP ${response.status}`);
      }
    },
    async listTools() {
      return { tools: runtime.tools };
    },
    async callTool(params) {
      try {
        const result = await runtime.execute(params.name, params.arguments ?? {}, httpGet);
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: false,
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        };
      }
    },
    async listResources() {
      return { resources: [overviewResource] };
    },
    async listResourceTemplates() {
      return { resourceTemplates: [] };
    },
    async readResource(params) {
      if (params.uri !== overviewResource.uri) {
        throw new Error(`Unknown resource URI '${params.uri}'`);
      }
      return {
        contents: [
          {
            uri: overviewResource.uri,
            mimeType: 'application/json',
            text: JSON.stringify({
              presetId: runtime.presetId,
              serverName: server.name,
              tools: runtime.tools.map((t) => ({ name: t.name, description: t.description })),
            }),
          },
        ],
      };
    },
    async close() {
      // Built-in connectors are stateless HTTP over guardedFetch.
    },
  };
}
