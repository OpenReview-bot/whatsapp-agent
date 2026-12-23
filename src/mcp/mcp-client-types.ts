import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  type DnsLookup,
  type GuardedSender,
} from '../security/ssrf-guard';
import { isRecord, isStringRecord } from './records';

/** #270: MCP client config, tool, result and health types and the config shape checks, split out of client-manager.ts. */

export type McpTransportType = 'stdio' | 'sse' | 'streamable-http' | 'http';
export type McpToolRisk = 'readOnly' | 'mutating';

export interface McpToolPolicyOverride {
  risk?: McpToolRisk;
  requiresHumanApproval?: boolean;
  /** #439: owner-declared customer-lane scoping for this external read tool. */
  customerLaneScope?: 'chat_scoped' | 'public_catalog' | 'approval' | 'excluded';
}

export interface McpServerConfig {
  name: string;
  enabled?: boolean;
  transport: McpTransportType;
  /** Optional tenant/brand isolation. When set, only exposed to matching AGENT_AUTOPILOT_BRAND_ID. */
  brandId?: string;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  /** Fail-closed default: unknown tools default to 'mutating'. */
  defaultRisk?: McpToolRisk;
  /** stdio transport fields */
  command?: string;
  args?: string[];
  /** The only vars this server receives beyond the safe spawn baseline (#441); `${VAR}` placeholders resolve from the agent env. */
  env?: Record<string, string>;
  cwd?: string;
  /** sse / streamable-http transport fields */
  url?: string;
  headers?: Record<string, string>;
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
  const { name, transport, enabled, brandId, timeoutMs, connectTimeoutMs, defaultRisk, command, args, env, cwd, url, headers, tools } = value;
  return typeof name === 'string' && name.trim().length > 0
    && (transport === 'stdio' || transport === 'sse' || transport === 'streamable-http' || transport === 'http')
    && (enabled === undefined || typeof enabled === 'boolean')
    && [brandId, command, cwd, url].every((field) => field === undefined || typeof field === 'string')
    && [timeoutMs, connectTimeoutMs].every((field) => field === undefined || typeof field === 'number')
    && (defaultRisk === undefined || defaultRisk === 'readOnly' || defaultRisk === 'mutating')
    && (args === undefined || (Array.isArray(args) && args.every((arg: unknown) => typeof arg === 'string')))
    && (env === undefined || isStringRecord(env))
    && (headers === undefined || isStringRecord(headers))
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
}

export interface McpServerHealth {
  name: string;
  transport: McpTransportType;
  status: 'connected' | 'disconnected' | 'error' | 'disabled';
  toolCount: number;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  lastError?: string;
}

export interface McpClientLike {
  connect(transport: Transport): Promise<void>;
  listTools(): Promise<{ tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> }>;
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{ content?: unknown; isError?: boolean }>;
  close(): Promise<void>;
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
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}
