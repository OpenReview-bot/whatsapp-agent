/**
 * Cursor-paginated MCP discovery helpers, synthetic `read_resource` tool builder,
 * and jittered exponential backoff for persistent reconnection.
 */
import type {
  DiscoveredMcpResource,
  DiscoveredMcpTool,
  McpClientLike,
  McpServerConfig,
  McpToolPolicyOverride,
  McpToolRisk,
} from './mcp-client-types';

const MAX_DISCOVERY_PAGES = 50;
export const READ_RESOURCE_RAW_TOOL_NAME = 'read_resource';

export function buildNamespacedName(serverName: string, rawToolName: string): string {
  const cleanServer = serverName.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  const cleanTool = rawToolName.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return `${cleanServer}__${cleanTool}`;
}

const WRITE_PREFIXES = [
  'create_', 'update_', 'delete_', 'remove_', 'send_', 'cancel_', 'refund_',
  'post_', 'put_', 'patch_', 'write_', 'set_', 'add_', 'drop_', 'wipe_',
];
const READ_PREFIXES = [
  'get_', 'list_', 'search_', 'find_', 'fetch_', 'read_', 'lookup_',
  'check_', 'describe_', 'show_', 'query_', 'inspect_',
];

export function classifyToolRiskByName(rawName: string): McpToolRisk | undefined {
  const lower = rawName.trim().toLowerCase();
  if (WRITE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return 'mutating';
  if (READ_PREFIXES.some((prefix) => lower.startsWith(prefix))) return 'readOnly';
  return undefined;
}

/**
 * Whether a tool of this risk on this server waits for a human. An exact-tool override decides
 * first; otherwise `always_ask` holds everything and a mutating tool always holds (FL-077):
 * `auto_approve` only lets reads through without asking, it never opts writes out.
 */
export function toolApprovalRequired(server: McpServerConfig, rawName: string, risk: McpToolRisk): boolean {
  const override = server.tools?.[rawName];
  if (override?.requiresHumanApproval !== undefined) return override.requiresHumanApproval;
  if ((server.approvalPolicy ?? 'write_only') === 'always_ask') return true;
  return risk === 'mutating';
}

export function classifyToolRisk(
  server: McpServerConfig,
  rawName: string,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): { risk: McpToolRisk; requiresHumanApproval: boolean; customerLaneScope?: McpToolPolicyOverride['customerLaneScope'] } {
  const override = server.tools?.[rawName];
  const customerLaneScope = override?.customerLaneScope;
  const approvalFor = (risk: McpToolRisk): boolean => toolApprovalRequired(server, rawName, risk);

  if (override?.risk === 'readOnly' || override?.risk === 'mutating') {
    return { risk: override.risk, requiresHumanApproval: approvalFor(override.risk), customerLaneScope };
  }
  // Fail-closed: destructiveHint always wins over readOnlyHint.
  if (annotations?.destructiveHint === true) {
    return { risk: 'mutating', requiresHumanApproval: approvalFor('mutating'), customerLaneScope };
  }
  if (annotations?.readOnlyHint === true) {
    return { risk: 'readOnly', requiresHumanApproval: approvalFor('readOnly'), customerLaneScope };
  }
  // A name only ever raises the risk: `get_or_create_customer` reads like a read but can write, so
  // a read-like name never lowers an unclassified tool below the server's default.
  if (classifyToolRiskByName(rawName) === 'mutating') {
    return { risk: 'mutating', requiresHumanApproval: approvalFor('mutating'), customerLaneScope };
  }
  if (server.defaultRisk === 'readOnly') {
    return { risk: 'readOnly', requiresHumanApproval: approvalFor('readOnly'), customerLaneScope };
  }
  return { risk: 'mutating', requiresHumanApproval: approvalFor('mutating'), customerLaneScope };
}

type ListedTool = Awaited<ReturnType<McpClientLike['listTools']>>['tools'][number];

export async function listAllTools(client: McpClientLike): Promise<ListedTool[]> {
  const all: ListedTool[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    if (Array.isArray(res?.tools)) all.push(...res.tools);
    const next = typeof res?.nextCursor === 'string' && res.nextCursor.trim() ? res.nextCursor : undefined;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return all;
}

export async function listAllResources(
  client: McpClientLike,
  server: McpServerConfig,
): Promise<DiscoveredMcpResource[]> {
  const resourceScope = server.tools?.[READ_RESOURCE_RAW_TOOL_NAME]?.customerLaneScope;
  const out: DiscoveredMcpResource[] = [];

  if (typeof client.listResources === 'function') {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const res = await client.listResources(cursor ? { cursor } : undefined);
      for (const r of res?.resources ?? []) {
        out.push({
          serverName: server.name,
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
          isTemplate: false,
          customerLaneScope: resourceScope,
        });
      }
      const next = typeof res?.nextCursor === 'string' && res.nextCursor.trim() ? res.nextCursor : undefined;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
  }

  if (typeof client.listResourceTemplates === 'function') {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      let res: Awaited<ReturnType<NonNullable<McpClientLike['listResourceTemplates']>>>;
      try {
        res = await client.listResourceTemplates(cursor ? { cursor } : undefined);
      } catch (error) {
        // A server without templates answers Method Not Found; keep the static resources found above.
        if (isMethodNotFound(error)) break;
        throw error;
      }
      for (const tpl of res?.resourceTemplates ?? []) {
        out.push({
          serverName: server.name,
          uri: tpl.uriTemplate,
          name: tpl.name,
          description: tpl.description,
          mimeType: tpl.mimeType,
          isTemplate: true,
          customerLaneScope: resourceScope,
        });
      }
      const next = typeof res?.nextCursor === 'string' && res.nextCursor.trim() ? res.nextCursor : undefined;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
  }

  return out;
}

export function buildReadResourceTool(server: McpServerConfig, resources: DiscoveredMcpResource[]): DiscoveredMcpTool {
  const override = server.tools?.[READ_RESOURCE_RAW_TOOL_NAME];
  const sampleUris = resources.slice(0, 6).map((r) => r.uri).join(', ');
  return {
    namespacedName: buildNamespacedName(server.name, READ_RESOURCE_RAW_TOOL_NAME),
    serverName: server.name,
    rawToolName: READ_RESOURCE_RAW_TOOL_NAME,
    description: `Read an MCP resource by URI from '${server.name}'.${sampleUris ? ` Available URIs include: ${sampleUris}` : ''}`.slice(0, 1024),
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'Exact MCP resource URI to retrieve.' },
      },
      required: ['uri'],
    },
    risk: 'readOnly',
    requiresHumanApproval: toolApprovalRequired(server, READ_RESOURCE_RAW_TOOL_NAME, 'readOnly'),
    customerLaneScope: override?.customerLaneScope,
    synthetic: true,
  };
}

/** JSON-RPC Method Not Found (-32601), as the SDK raises it for an unsupported list method. */
export function isMethodNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === -32601;
}

/**
 * Full-jitter exponential backoff (`[base/4, min(max, base * 2^attempt)]`),
 * ensuring disconnected MCP servers never cause synchronized reconnect storms.
 */
export function computeReconnectDelayMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 60_000,
  rng: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, Math.min(10, attempt));
  const cap = Math.min(maxMs, baseMs * (2 ** safeAttempt));
  const minDelay = Math.min(cap, Math.floor(baseMs / 4));
  const jitter = Math.floor(rng() * Math.max(1, cap - minDelay));
  return minDelay + jitter;
}
