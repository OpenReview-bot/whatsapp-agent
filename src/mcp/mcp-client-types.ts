import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  type DnsLookup,
  type GuardedSender,
} from '../security/ssrf-guard';
import type {
  SafeMcpConnectionSummary,
  StoredMcpConnection,
  StoredMcpOAuthState,
  UpsertMcpConnectionInput,
} from './mcp-connection-store';
import { isRecord, isStringRecord } from './records';

/** #270: MCP client config, tool, result and health types and the config shape checks, split out of client-manager.ts. */

export type McpTransportType = 'stdio' | 'sse' | 'streamable-http' | 'http' | 'builtin';
export type McpToolRisk = 'readOnly' | 'mutating';
export type McpAuthMode = 'none' | 'headers' | 'bearer' | 'oauth2';
export type McpApprovalPolicy = 'always_ask' | 'write_only' | 'auto_approve';

export interface McpChatToolOverride {
  namespacedName: string;
  mode: 'once' | 'always' | 'prefer';
  note?: string;
  /** Set by the store each time the override is armed, so consuming it never hits a re-armed copy. */
  armId?: string;
}

export interface McpToolPolicyOverride {
  risk?: McpToolRisk;
  requiresHumanApproval?: boolean;
  /** #439: owner-declared customer-lane scoping for this external read tool. */
  customerLaneScope?: 'chat_scoped' | 'public_catalog' | 'approval' | 'excluded';
}

export interface McpServerConfig {
  id?: string;
  name: string;
  presetId?: string;
  source?: 'config' | 'owner';
  enabled?: boolean;
  transport: McpTransportType;
  authMode?: McpAuthMode;
  oauthRedirectUrl?: string;
  /** Optional tenant/brand isolation. When set, only exposed to matching AGENT_AUTOPILOT_BRAND_ID. */
  brandId?: string;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  /** Fail-closed default: unknown tools default to 'mutating'. */
  defaultRisk?: McpToolRisk;
  /** Per-server Copilot approval policy ('always_ask' | 'write_only' | 'auto_approve'). */
  approvalPolicy?: McpApprovalPolicy;
  /** stdio transport fields */
  command?: string;
  args?: string[];
  /** The only vars this server receives beyond the safe spawn baseline (#441); `${VAR}` placeholders resolve from the agent env. */
  env?: Record<string, string>;
  cwd?: string;
  /** sse / streamable-http transport fields */
  url?: string;
  headers?: Record<string, string>;
  /** Built-in connector parameters (storeDomain, storeUrl, region, tokens, etc.). */
  connectorConfig?: Record<string, string>;
  /** Persisted Streamable HTTP session/event resumption metadata. */
  sessionId?: string;
  lastEventId?: string;
  /** Per-tool risk / approval overrides keyed by raw tool name. */
  tools?: Record<string, McpToolPolicyOverride>;
}

export interface McpClientsConfig {
  servers: McpServerConfig[];
}

export function isToolPolicy(value: unknown): value is McpToolPolicyOverride {
  return isRecord(value)
    && (value.risk === undefined || value.risk === 'readOnly' || value.risk === 'mutating')
    && (value.requiresHumanApproval === undefined || typeof value.requiresHumanApproval === 'boolean')
    && (value.customerLaneScope === undefined || value.customerLaneScope === 'chat_scoped' || value.customerLaneScope === 'public_catalog' || value.customerLaneScope === 'approval' || value.customerLaneScope === 'excluded');
}

export function isServerConfig(value: unknown): value is McpServerConfig {
  if (!isRecord(value)) return false;
  const { name, transport, enabled, brandId, timeoutMs, connectTimeoutMs, defaultRisk, approvalPolicy, command, args, env, cwd, url, headers, tools, presetId, authMode, connectorConfig } = value;
  return typeof name === 'string' && name.trim().length > 0
    && (transport === 'stdio' || transport === 'sse' || transport === 'streamable-http' || transport === 'http' || transport === 'builtin')
    && (enabled === undefined || typeof enabled === 'boolean')
    && [brandId, command, cwd, url, presetId].every((field) => field === undefined || typeof field === 'string')
    && [timeoutMs, connectTimeoutMs].every((field) => field === undefined || typeof field === 'number')
    && (defaultRisk === undefined || defaultRisk === 'readOnly' || defaultRisk === 'mutating')
    && (approvalPolicy === undefined || approvalPolicy === 'always_ask' || approvalPolicy === 'write_only' || approvalPolicy === 'auto_approve')
    && (authMode === undefined || authMode === 'none' || authMode === 'headers' || authMode === 'bearer' || authMode === 'oauth2')
    && (args === undefined || (Array.isArray(args) && args.every((arg: unknown) => typeof arg === 'string')))
    && (env === undefined || isStringRecord(env))
    && (headers === undefined || isStringRecord(headers))
    && (connectorConfig === undefined || isStringRecord(connectorConfig))
    && (tools === undefined || (isRecord(tools) && Object.values(tools).every(isToolPolicy)));
}

export interface DiscoveredMcpTool {
  namespacedName: string;
  serverName: string;
  rawToolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: McpToolRisk;
  requiresHumanApproval: boolean;
  trust?: 'official' | 'untrusted';
  tier?: 2 | 5;
  /** #439: proven customer-lane scoping; external MCP tools leave this unset (unproven). */
  customerLaneScope?: 'chat_scoped' | 'public_catalog' | 'approval' | 'excluded' | 'unknown';
  /** True only for the manager's own `read_resource` tool, which dispatches to resources/read. */
  synthetic?: true;
}

export interface DiscoveredMcpResource {
  serverName: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  isTemplate?: boolean;
  customerLaneScope?: 'chat_scoped' | 'public_catalog' | 'approval' | 'excluded' | 'unknown';
}

export interface McpToolCallResult {
  ok: boolean;
  content: unknown;
  isError?: boolean;
  rawResult?: unknown;
  error?: string;
  durationMs: number;
  /** #222: true when the tool output exceeded the cap and was truncated. */
  truncated?: boolean;
  /** Serialized byte size of the tool output before capping. */
  outputBytes?: number;
  /** Cap applied to the serialized tool output, in bytes. */
  outputCapBytes?: number;
  /**
   * False when the call was refused before it reached the server (unknown tool, not connected,
   * approval missing, aborted). Left unset whenever it may have run, a timeout included.
   */
  dispatched?: false;
}

export interface McpResourceReadResult {
  ok: boolean;
  contents: unknown;
  error?: string;
  durationMs: number;
  truncated?: boolean;
  outputBytes?: number;
  outputCapBytes?: number;
}

export interface McpServerHealth {
  id?: string;
  name: string;
  presetId?: string;
  source?: 'config' | 'owner';
  transport: McpTransportType;
  authMode?: McpAuthMode;
  approvalPolicy?: McpApprovalPolicy;
  authStatus?: 'ready' | 'needs_oauth' | 'expired';
  status: 'connected' | 'connecting' | 'reconnecting' | 'needs_oauth' | 'disconnected' | 'error' | 'disabled';
  toolCount: number;
  resourceCount?: number;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  lastError?: string;
  lastConnectedAt?: number;
  lastPingAt?: number;
  reconnectAttempts?: number;
  nextReconnectAt?: number;
}

export interface McpClientLike {
  connect(transport: Transport): Promise<void>;
  listTools(params?: { cursor?: string }): Promise<{
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    nextCursor?: string;
  }>;
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{ content?: unknown; isError?: boolean }>;
  ping?(options?: { timeout?: number }): Promise<void>;
  listResources?(params?: { cursor?: string }): Promise<{
    resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }>;
    nextCursor?: string;
  }>;
  listResourceTemplates?(params?: { cursor?: string }): Promise<{
    resourceTemplates: Array<{ uriTemplate: string; name: string; description?: string; mimeType?: string }>;
    nextCursor?: string;
  }>;
  readResource?(params: { uri: string }): Promise<{ contents?: unknown }>;
  setNotificationHandler?(schema: unknown, handler: (notification: unknown) => void | Promise<void>): void;
  close(): Promise<void>;
}

export interface McpConnectionStoreLike {
  listConnections(): StoredMcpConnection[];
  getConnection(idOrName: string): StoredMcpConnection | undefined;
  upsertConnection(input: UpsertMcpConnectionInput): StoredMcpConnection;
  deleteConnection(idOrName: string): boolean;
  updateToolPolicy(idOrName: string, toolName: string, policy: McpToolPolicyOverride): StoredMcpConnection | undefined;
  updateSessionResume(idOrName: string, sessionId?: string, lastEventId?: string): void;
  clearSessionResume(idOrName: string): void;
  /** Merge rotated credentials into a built-in connector's sealed config (#1047). */
  mergeConnectorConfig?(idOrName: string, patch: Record<string, string>, expected?: Record<string, string>): boolean;
  toServerConfig(conn: StoredMcpConnection): McpServerConfig;
  toSafeSummary(conn: StoredMcpConnection): SafeMcpConnectionSummary;
  getOAuthState(serverId: string): StoredMcpOAuthState | undefined;
  findServerIdByOAuthState(state: string): string | undefined;
  saveOAuthState(
    serverId: string,
    patch: {
      expectedIssuer?: string | null;
      clientInfo?: Record<string, unknown> | null;
      tokens?: Record<string, unknown> | null;
      codeVerifier?: string | null;
      pendingState?: string | null;
      pendingAuthUrl?: string | null;
    },
  ): void;
  clearOAuthState(serverId: string): void;
  getChatToolOverrides(chatId: string): McpChatToolOverride[];
  setChatToolOverrides(chatId: string, overrides: McpChatToolOverride[]): McpChatToolOverride[];
  consumeOnceToolOverrides(chatId: string, executedToolNames: readonly string[], armIds?: ReadonlyMap<string, string | undefined>): McpChatToolOverride[];
  editChatToolOverrides(chatId: string, change: (current: McpChatToolOverride[]) => McpChatToolOverride[]): McpChatToolOverride[];
}

export interface McpClientManagerOptions {
  configPath?: string;
  config?: McpClientsConfig;
  brandId?: string;
  defaultTimeoutMs?: number;
  defaultConnectTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  clientFactory?: (server: McpServerConfig) => McpClientLike;
  transportFactory?: (server: McpServerConfig) => Transport;
  /** #222: DNS seam for the SSRF deliverability check on HTTP/SSE endpoints. */
  dnsLookupImpl?: DnsLookup;
  /** #222: pinned-sender seam for the guarded MCP fetch. */
  senderImpl?: GuardedSender;
  /** #222: serialized tool-output cap in bytes (env MCP_TOOL_OUTPUT_MAX_BYTES). */
  toolOutputMaxBytes?: number;
  /** Persistent SQLite store for owner-managed connections, OAuth state, and per-chat overrides. */
  store?: McpConnectionStoreLike;
  /** Public base URL used to build OAuth redirect callbacks (e.g. https://agent.example.com). */
  publicBaseUrl?: string;
  /** Periodic keep-alive ping interval in ms; 0 disables background timer (default 0 for tests, 45_000 in prod). */
  keepAliveIntervalMs?: number;
  /** Callback fired whenever server status, tools, or resources change (e.g. SSE broadcast). */
  onStateChange?: () => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}
