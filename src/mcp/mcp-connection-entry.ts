/**
 * One external MCP server's live connection state inside McpClientManager, and the small helpers
 * a connect attempt uses to clean up after itself.
 */
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CircuitBreaker } from '../funnel/circuit-breaker';
import type {
  DiscoveredMcpResource,
  DiscoveredMcpTool,
  McpChatToolOverride,
  McpClientLike,
  McpServerConfig,
  McpServerHealth,
} from './mcp-client-types';
import { describeError } from '../observability/safe-log';
import {
  buildNamespacedName,
  buildReadResourceTool,
  classifyToolRisk,
  listAllResources,
  listAllTools,
  READ_RESOURCE_RAW_TOOL_NAME,
} from './mcp-discovery-helpers';

export interface ServerConnection {
  config: McpServerConfig;
  client?: McpClientLike;
  transport?: Transport;
  status: McpServerHealth['status'];
  authStatus: NonNullable<McpServerHealth['authStatus']>;
  tools: DiscoveredMcpTool[];
  resources: DiscoveredMcpResource[];
  breaker: CircuitBreaker;
  lastError?: string;
  lastConnectedAt?: number;
  lastPingAt?: number;
  reconnectAttempts: number;
  nextReconnectAt?: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  connectingPromise?: Promise<void>;
  isExplicitlyClosed: boolean;
  /** Bumped by every connect attempt and every disconnect; an attempt whose number moved on stops. */
  connectGeneration: number;
  /** The generation the pending attempt started with; behind connectGeneration once invalidated. */
  attemptGeneration?: number;
  /** Bumped by every catalog discovery and policy change; an older discovery never publishes. */
  catalogGeneration: number;
}

export function newServerConnection(server: McpServerConfig): ServerConnection {
  return {
    config: server, status: 'disconnected',
    authStatus: server.authMode === 'oauth2' ? 'needs_oauth' : 'ready',
    tools: [], resources: [],
    breaker: new CircuitBreaker({ targetId: `mcp:${server.name}`, failureThreshold: 3, cooldownMs: 30_000 }),
    reconnectAttempts: 0, isExplicitlyClosed: false, connectGeneration: 0, catalogGeneration: 0,
  };
}

/** One owner edit to a chat's tool overrides: add or replace one entry, or remove one. */
export interface ChatToolOverrideUpdate { upsert?: McpChatToolOverride; remove?: string }

/** The stored list after one edit, so a stale copy held by the UI is never written back. */
export function applyChatToolOverrideUpdate(current: McpChatToolOverride[], update: ChatToolOverrideUpdate): McpChatToolOverride[] {
  const target = update.upsert?.namespacedName ?? update.remove;
  const rest = current.filter((item) => item.namespacedName !== target);
  return update.upsert ? [...rest, update.upsert] : rest;
}

/**
 * List the server's tools and resources and publish them in the tool index. A discovery that a
 * newer one or a tool-policy change overtook drops its result, so a stale approval flag computed
 * under the old policy never replaces the current one.
 */
export async function discoverConnectionCatalog(
  conn: ServerConnection,
  client: McpClientLike,
  toolIndex: Map<string, DiscoveredMcpTool>,
): Promise<void> {
  conn.catalogGeneration += 1;
  const run = conn.catalogGeneration;
  const listedTools = await listAllTools(client);
  const resources = await listAllResources(client, conn.config).catch(() => []);
  if (conn.catalogGeneration !== run) return;
  const tools: DiscoveredMcpTool[] = listedTools.map((t) => {
    const { risk, requiresHumanApproval, customerLaneScope } = classifyToolRisk(conn.config, t.name, t.annotations);
    return {
      namespacedName: buildNamespacedName(conn.config.name, t.name),
      serverName: conn.config.name,
      rawToolName: t.name,
      description: t.description?.trim() || `External MCP tool ${t.name} from ${conn.config.name}`,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      risk, requiresHumanApproval, customerLaneScope,
    };
  });
  if (resources.length > 0 && !tools.some((t) => t.rawToolName === READ_RESOURCE_RAW_TOOL_NAME)) {
    tools.push(buildReadResourceTool(conn.config, resources));
  }
  for (const [key, tool] of toolIndex.entries()) {
    if (tool.serverName === conn.config.name) toolIndex.delete(key);
  }
  conn.tools = tools;
  conn.resources = resources;
  for (const tool of tools) toolIndex.set(tool.namespacedName, tool);
}

/** Thrown inside a connect attempt that a disconnect or a newer attempt has replaced. */
export class SupersededConnectError extends Error {}

/** A Streamable HTTP server answers 404 for a session id it no longer holds. */
export function isSessionNotFound(error: unknown): boolean {
  return error instanceof StreamableHTTPError && error.code === 404;
}

/**
 * Close the client one connect attempt made, and detach it only if it is still the live one, so
 * a newer attempt's client is never torn down by an older one.
 */
export async function releaseAttemptClient(
  conn: ServerConnection,
  attemptClient: McpClientLike | undefined,
  log: (level: 'warn', message: string) => void,
): Promise<void> {
  try { await attemptClient?.close(); } catch (closeErr) { log('warn', `client close error: ${describeError(closeErr)}`); }
  if (conn.client === attemptClient) { conn.client = undefined; conn.transport = undefined; }
}

/**
 * One keep-alive ping. A failure closes the client and asks for a reconnect, unless the client was
 * replaced while the ping was in flight: then the new client is not this ping's problem.
 */
export async function pingConnection(
  conn: ServerConnection,
  timeoutMs: number,
  log: (level: 'warn', message: string) => void,
  reconnect: () => void,
): Promise<void> {
  const client = conn.client;
  if (!client?.ping) return;
  try {
    await client.ping({ timeout: timeoutMs });
    conn.lastPingAt = Date.now();
  } catch (err) {
    if (conn.client !== client) return;
    conn.lastError = `Keep-alive ping failed: ${describeError(err)}`;
    try { await client.close(); } catch (closeErr) { log('warn', `keep-alive close error: ${describeError(closeErr)}`); }
    if (conn.client !== client) return;
    conn.client = undefined;
    reconnect();
  }
}
