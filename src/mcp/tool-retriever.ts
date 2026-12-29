/**
 * Bilingual (Arabic + English) BM25-inspired Smart Tool & Resource Retriever.
 *
 * When many MCP servers are connected (e.g. Notion, Salla, Zid, Shopify,
 * WooCommerce, Amazon, Linear, GitHub), injecting every tool schema into every
 * WhatsApp turn bloats tokens and lowers selection accuracy. This module keeps
 * all owner-pinned tools plus the top relevant tools and resources for the
 * current query, and exposes a synthetic `mcp__discover_tools` helper so the
 * model can search the remaining catalog on demand.
 */
import { ArabicNormalizer } from '../domain/arabic-normalizer';
import type { DiscoveredMcpResource, DiscoveredMcpTool } from './mcp-client-types';

const normalizer = new ArabicNormalizer();

export const DISCOVER_TOOLS_NAME = 'search_external_tools';
export const DEFAULT_MAX_INJECTED_TOOLS = 8;

export function resolveMaxInjectedTools(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const parsed = Number(env.MCP_MAX_INJECTED_TOOLS);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_INJECTED_TOOLS;
  return Math.min(50, Math.max(1, Math.floor(parsed)));
}

const BILINGUAL_EXPANSIONS: ReadonlyArray<readonly string[]> = [
  ['طلب', 'طلبات', 'اوردر', 'أوردر', 'order', 'orders', 'shipment', 'tracking', 'شحن', 'توصيل', 'تتبع'],
  ['منتج', 'منتجات', 'سعر', 'اسعار', 'أسعار', 'كتالوج', 'product', 'products', 'price', 'catalog', 'item', 'sku'],
  ['مخزون', 'متوفر', 'كمية', 'كميه', 'نفذ', 'inventory', 'stock', 'available', 'quantity'],
  ['عميل', 'عملاء', 'زبون', 'حساب', 'customer', 'customers', 'buyer', 'client', 'account'],
  ['نوشن', 'صفحة', 'صفحه', 'مستند', 'ملاحظة', 'ملاحظه', 'قاعدة', 'notion', 'page', 'doc', 'database', 'wiki'],
  ['سلة', 'سله', 'salla'],
  ['زد', 'zid'],
  ['شوبيفاي', 'shopify'],
  ['ووكومرس', 'ووردبريس', 'woocommerce', 'woo'],
  ['امازون', 'أمازون', 'amazon'],
  ['فاتورة', 'فاتوره', 'دفع', 'مدفوعات', 'invoice', 'payment', 'refund', 'استرجاع'],
  ['موعد', 'تقويم', 'حجز', 'calendar', 'event', 'booking', 'appointment'],
  ['ايميل', 'إيميل', 'بريد', 'email', 'gmail', 'mail'],
  ['مهمة', 'مهمه', 'تذكرة', 'تذكره', 'issue', 'ticket', 'task', 'linear', 'github'],
];

const EXPANSION_INDEX = new Map<string, string[]>();
for (const group of BILINGUAL_EXPANSIONS) {
  const normalizedGroup = group.map((term) => normalizer.normalizeForSearch(term).toLowerCase());
  for (const term of normalizedGroup) {
    EXPANSION_INDEX.set(term, normalizedGroup);
  }
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'you', 'your', 'can', 'get', 'list',
  'في', 'من', 'على', 'الي', 'إلى', 'عن', 'مع', 'هل', 'ما', 'عايز', 'ابغى', 'ممكن', 'لو', 'سمحت',
]);

function tokenize(text: string): string[] {
  const normalized = normalizer.normalizeForSearch(text).toLowerCase().replace(/[_/\-.:]+/g, ' ');
  const parts = normalized.match(/[a-z0-9\u0600-\u06ff]+/g) ?? [];
  return parts.filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

function expandQueryTokens(queryText: string): Set<string> {
  const expanded = new Set<string>();
  for (const token of tokenize(queryText)) {
    expanded.add(token);
    const group = EXPANSION_INDEX.get(token);
    if (group) {
      for (const alias of group) expanded.add(alias);
    }
  }
  return expanded;
}

function extractSchemaPropertyNames(schema: Record<string, unknown>): string[] {
  const props = schema.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
  return Object.keys(props);
}

function scoreTokens(queryTokens: Set<string>, docText: string, boostText = ''): number {
  if (queryTokens.size === 0) return 0;
  const docTokens = tokenize(docText);
  const boostTokens = new Set(tokenize(boostText));
  if (docTokens.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const tok of docTokens) freq.set(tok, (freq.get(tok) ?? 0) + 1);
  let score = 0;
  const avgLen = 20;
  const k1 = 1.2;
  const b = 0.75;
  for (const q of queryTokens) {
    const tf = freq.get(q) ?? 0;
    if (tf > 0) {
      const denom = tf + k1 * (1 - b + b * (docTokens.length / avgLen));
      score += ((tf * (k1 + 1)) / denom) * (boostTokens.has(q) ? 1.8 : 1);
      continue;
    }
    // Mild prefix match for Arabic/English stems (e.g. "prod" -> "products").
    if (q.length >= 3 && docTokens.some((d) => d.startsWith(q) || q.startsWith(d))) {
      score += 0.45;
    }
  }
  return score;
}

export function buildDiscoverToolsDeclaration(totalHiddenCount: number): DiscoveredMcpTool {
  return {
    namespacedName: DISCOVER_TOOLS_NAME,
    serverName: 'mcp_meta',
    rawToolName: 'discover_tools',
    description: `Search ${totalHiddenCount} additional connected external MCP tools by Arabic or English keyword so they become callable in the next step.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What capability you need (e.g. "Salla order tracking", "Notion FAQ page").' },
      },
      required: ['query'],
    },
    risk: 'readOnly',
    requiresHumanApproval: false,
    trust: 'official',
    tier: 2,
    customerLaneScope: 'public_catalog',
  };
}

export function searchMcpToolsByQuery(
  queryText: string,
  tools: readonly DiscoveredMcpTool[],
  limit = 6,
): DiscoveredMcpTool[] {
  const queryTokens = expandQueryTokens(queryText);
  return tools
    .map((tool) => {
      const propKeys = extractSchemaPropertyNames(tool.inputSchema).join(' ');
      const doc = `${tool.serverName} ${tool.rawToolName} ${tool.description} ${propKeys}`;
      const boost = `${tool.serverName} ${tool.rawToolName}`;
      return { tool, score: scoreTokens(queryTokens, doc, boost) };
    })
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.tool);
}

export interface SmartRetrievalResult {
  selectedTools: DiscoveredMcpTool[];
  hiddenTools: DiscoveredMcpTool[];
  relevantResources: DiscoveredMcpResource[];
  prunedCount: number;
}

export function selectTurnMcpToolsAndResources(input: {
  queryText: string;
  allTools: readonly DiscoveredMcpTool[];
  allResources: readonly DiscoveredMcpResource[];
  pinnedToolNames?: readonly string[];
  maxTools?: number;
  maxResources?: number;
}): SmartRetrievalResult {
  const maxTools = Math.max(1, input.maxTools ?? DEFAULT_MAX_INJECTED_TOOLS);
  const maxResources = Math.max(0, input.maxResources ?? 6);
  const pinnedSet = new Set(input.pinnedToolNames ?? []);
  const pinned = input.allTools.filter((t) => pinnedSet.has(t.namespacedName));
  const candidates = input.allTools.filter((t) => !pinnedSet.has(t.namespacedName));

  let selectedTools: DiscoveredMcpTool[];
  let hiddenTools: DiscoveredMcpTool[] = [];

  if (input.allTools.length <= maxTools) {
    selectedTools = [...pinned, ...candidates];
  } else {
    const queryTokens = expandQueryTokens(input.queryText);
    const ranked = candidates
      .map((tool) => {
        const propKeys = extractSchemaPropertyNames(tool.inputSchema).join(' ');
        const doc = `${tool.serverName} ${tool.rawToolName} ${tool.description} ${propKeys}`;
        const boost = `${tool.serverName} ${tool.rawToolName}`;
        return { tool, score: scoreTokens(queryTokens, doc, boost) };
      })
      .toSorted((a, b) => b.score - a.score);

    const remainingBudget = Math.max(0, maxTools - pinned.length);
    const chosen = ranked.slice(0, remainingBudget).map((r) => r.tool);
    const chosenNames = new Set(chosen.map((t) => t.namespacedName));
    hiddenTools = candidates.filter((t) => !chosenNames.has(t.namespacedName));
    selectedTools = [...pinned, ...chosen];
    if (hiddenTools.length > 0) {
      selectedTools.push(buildDiscoverToolsDeclaration(hiddenTools.length));
    }
  }

  const queryTokens = expandQueryTokens(input.queryText);
  const relevantResources = maxResources === 0
    ? []
    : input.allResources
        .map((res) => ({
          res,
          score: scoreTokens(queryTokens, `${res.serverName} ${res.name} ${res.description ?? ''} ${res.uri}`, res.name),
        }))
        .toSorted((a, b) => b.score - a.score)
        .filter((entry, idx) => entry.score > 0 || (input.allResources.length <= maxResources && idx < maxResources))
        .slice(0, maxResources)
        .map((entry) => entry.res);

  return {
    selectedTools,
    hiddenTools,
    relevantResources,
    prunedCount: hiddenTools.length,
  };
}

export function formatMcpRetrievalGuidance(input: {
  forcedOverrides: readonly { namespacedName: string; mode: 'once' | 'always' | 'prefer'; note?: string }[];
  relevantResources: readonly DiscoveredMcpResource[];
}): string {
  const lines: string[] = [];
  if (input.forcedOverrides.length > 0) {
    lines.push('<mcp_forced_tools>');
    for (const item of input.forcedOverrides) {
      const modeLabel = item.mode === 'prefer' ? 'prefer' : 'REQUIRED';
      lines.push(`- [${modeLabel}] ${item.namespacedName}${item.note ? `: ${item.note}` : ''}`);
    }
    lines.push('</mcp_forced_tools>');
  }
  if (input.relevantResources.length > 0) {
    lines.push('<mcp_available_resources>');
    for (const res of input.relevantResources) {
      lines.push(`- ${res.serverName} | uri="${res.uri}" | ${res.name}${res.description ? `: ${res.description}` : ''}`);
    }
    lines.push('Call `<server>__read_resource` with the exact URI if you need the full resource content.');
    lines.push('</mcp_available_resources>');
  }
  return lines.join('\n');
}
