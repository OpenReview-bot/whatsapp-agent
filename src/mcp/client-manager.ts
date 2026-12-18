import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CircuitBreaker } from '../funnel/circuit-breaker';
import { describeError, logEvent, redactSensitiveText } from '../observability/safe-log';
import { buildSpawnEnv } from '../spawn-env';
import { isRecord, isStringRecord } from './records';

/** MCP JSON-RPC traffic (and its auth headers) must never bounce to another host. */
function noRedirectFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'error' });
}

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

function isToolPolicy(value: unknown): value is McpToolPolicyOverride {
  return isRecord(value)
    && (value.risk === undefined || value.risk === 'readOnly' || value.risk === 'mutating')
    && (value.requiresHumanApproval === undefined || typeof value.requiresHumanApproval === 'boolean')
    && (value.customerLaneScope === undefined || value.customerLaneScope === 'chat_scoped' || value.customerLaneScope === 'public_catalog' || value.customerLaneScope === 'approval' || value.customerLaneScope === 'excluded');
}

function isServerConfig(value: unknown): value is McpServerConfig {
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
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const DEFAULT_CONFIG_PATH = './config/mcp-clients.json';
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
const SENSITIVE_KEY_RE = /(token|secret|key|auth|password|bearer|cookie|credential)/i;

/**
 * Redacts sensitive values from headers/env objects before logging.
 */
export function scrubSensitiveRecord(record?: Record<string, string>): Record<string, string> | undefined {
  if (!record) return undefined;
  const scrubbed: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    scrubbed[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : v;
  }
  return scrubbed;
}

/**
 * Interpolates `${ENV_VAR}` placeholders using the provided environment map.
 */
export function interpolateEnvPlaceholders(
  value: string,
  env: Readonly<Record<string, string | undefined>>
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => env[key] ?? '');
}

function resolveServerEnvPlaceholders(
  server: McpServerConfig,
  env: Readonly<Record<string, string | undefined>>
): McpServerConfig {
  const resolveRecord = (rec?: Record<string, string>) => {
    if (!rec) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = interpolateEnvPlaceholders(v, env);
    }
    return out;
  };
  return {
    ...server,
    url: server.url ? interpolateEnvPlaceholders(server.url, env) : undefined,
    command: server.command ? interpolateEnvPlaceholders(server.command, env) : undefined,
    args: server.args?.map((a) => interpolateEnvPlaceholders(a, env)),
    headers: resolveRecord(server.headers),
    env: resolveRecord(server.env)
  };
}

interface ServerConnection {
  config: McpServerConfig;
  client?: McpClientLike;
  transport?: Transport;
  status: McpServerHealth['status'];
  tools: DiscoveredMcpTool[];
  breaker: CircuitBreaker;
  lastError?: string;
}

function classifyToolRisk(
  server: McpServerConfig,
  rawName: string,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
): { risk: McpToolRisk; requiresHumanApproval: boolean; customerLaneScope?: McpToolPolicyOverride['customerLaneScope'] } {
  const override = server.tools?.[rawName];
  const customerLaneScope = override?.customerLaneScope;
  // #440: fail closed. A mutating tool needs human approval unless this server's config names it
  // and opts out; a read-only tool does not need approval unless the config says so.
  const approvalFor = (risk: McpToolRisk): boolean => override?.requiresHumanApproval ?? risk === 'mutating';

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
  if (server.defaultRisk === 'readOnly') {
    return { risk: 'readOnly', requiresHumanApproval: approvalFor('readOnly'), customerLaneScope };
  }
  return { risk: 'mutating', requiresHumanApproval: approvalFor('mutating'), customerLaneScope };
}

function buildNamespacedName(serverName: string, rawToolName: string): string {
  const cleanServer = serverName.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  const cleanTool = rawToolName.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return `${cleanServer}__${cleanTool}`;
}

export class McpClientManager {
  private readonly configPath: string;
  private readonly explicitConfig?: McpClientsConfig;
  private readonly brandId?: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultConnectTimeoutMs: number;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly clientFactory: (server: McpServerConfig) => McpClientLike;
  private readonly transportFactory?: (server: McpServerConfig) => Transport;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

  private readonly connections = new Map<string, ServerConnection>();
  private readonly toolIndex = new Map<string, DiscoveredMcpTool>();
  private initialized = false;

  constructor(options: McpClientManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.configPath = options.configPath ?? this.env.MCP_CLIENT_CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
    this.explicitConfig = options.config;
    this.brandId = options.brandId ?? this.env.AGENT_AUTOPILOT_BRAND_ID;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? (Number(this.env.MCP_TOOL_TIMEOUT_MS) || DEFAULT_TOOL_TIMEOUT_MS);
    this.defaultConnectTimeoutMs = options.defaultConnectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.clientFactory =
      options.clientFactory ??
      (() => {
        const client = new Client({ name: 'fable-whatsapp-agent-client', version: '1.3.0' }, { capabilities: {} });
        return {
          connect: (transport) => client.connect(transport),
          listTools: () => client.listTools(),
          callTool: async (params) => CallToolResultSchema.parse(await client.callTool(params)),
          close: () => client.close()
        };
      });
    this.transportFactory = options.transportFactory;
    this.log =
      options.log ??
      ((level, msg) => {
        logEvent(level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info', 'mcp_client_manager', { detail: redactSensitiveText(msg) });
      });
  }

  private loadConfig(): McpClientsConfig {
    if (this.explicitConfig) return this.explicitConfig;
    if (!this.configPath?.trim()) return { servers: [] };

    try {
      const raw = readFileSync(this.configPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !Array.isArray(parsed.servers)) {
        this.log('warn', `[McpClientManager] Invalid MCP config at ${this.configPath}: missing servers array`);
        return { servers: [] };
      }
      const entries: unknown[] = parsed.servers;
      const servers = entries.filter(isServerConfig);
      if (servers.length !== entries.length) {
        this.log('warn', '[McpClientManager] Ignoring invalid MCP server entries');
      }
      return { servers };
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return { servers: [] };
      }
      this.log('warn', `[McpClientManager] Failed to load MCP config (${this.configPath}): ${describeError(err)}`);
      return { servers: [] };
    }
  }

  private isBrandAllowed(server: McpServerConfig, activeBrandId?: string): boolean {
    if (!server.brandId) return true;
    const effectiveBrand = activeBrandId ?? this.brandId;
    return Boolean(effectiveBrand && server.brandId === effectiveBrand);
  }

  private createTransport(server: McpServerConfig): Transport {
    if (this.transportFactory) return this.transportFactory(server);

    if (server.transport === 'stdio') {
      if (!server.command) {
        throw new Error(`stdio MCP server '${server.name}' requires 'command'`);
      }
      // #441: a stdio server is third-party code; it gets the safe baseline
      // plus only its explicitly configured env (placeholders already
      // resolved), never the agent's full process environment and secrets.
      const env = buildSpawnEnv(this.env, { set: server.env });
      return new StdioClientTransport({
        command: server.command,
        args: server.args,
        env,
        cwd: server.cwd
      });
    }

    if (!server.url) {
      throw new Error(`${server.transport} MCP server '${server.name}' requires 'url'`);
    }
    const parsedUrl = new URL(server.url);
    // MCP server URLs are operator configuration and local servers are
    // legitimate, so private destinations stay allowed — but only
    // http(s) without embedded credentials, and redirects are refused
    // so JSON-RPC traffic (and its auth headers) cannot bounce.
    if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
        parsedUrl.username || parsedUrl.password) {
      throw new Error(`MCP server '${server.name}' URL must use http(s) without credentials`);
    }
    const requestInit = { ...(server.headers ? { headers: server.headers } : {}), redirect: 'error' as const };

    if (server.transport === 'sse') {
      return new SSEClientTransport(parsedUrl, { requestInit, fetch: noRedirectFetch });
    }

    return new StreamableHTTPClientTransport(parsedUrl, { requestInit, fetch: noRedirectFetch });
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const config = this.loadConfig();
    if (config.servers.length === 0) return;

    await Promise.allSettled(
      config.servers.map(async (rawServer) => {
        if (!rawServer?.name?.trim()) return;
        const server = resolveServerEnvPlaceholders(rawServer, this.env);
        const conn: ServerConnection = {
          config: server,
          status: 'disconnected',
          tools: [],
          breaker: new CircuitBreaker({
            targetId: `mcp:${server.name}`,
            failureThreshold: 3,
            cooldownMs: 30_000
          })
        };
        this.connections.set(server.name, conn);

        if (server.enabled === false || !this.isBrandAllowed(server)) {
          conn.status = 'disabled';
          return;
        }

        const connectTimeout = server.connectTimeoutMs ?? this.defaultConnectTimeoutMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const client = this.clientFactory(server);
          const transport = this.createTransport(server);
          conn.client = client;
          conn.transport = transport;

          await Promise.race([
            (async () => {
              await client.connect(transport);
              const listed = await client.listTools();
              const discovered: DiscoveredMcpTool[] = (listed?.tools ?? []).map((t) => {
                const { risk, requiresHumanApproval, customerLaneScope } = classifyToolRisk(server, t.name, t.annotations);
                const namespacedName = buildNamespacedName(server.name, t.name);
                return {
                  namespacedName,
                  serverName: server.name,
                  rawToolName: t.name,
                  description: t.description?.trim() || `External MCP tool ${t.name} from ${server.name}`,
                  inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
                  risk,
                  requiresHumanApproval,
                  customerLaneScope
                };
              });
              conn.tools = discovered;
              for (const tool of discovered) {
                this.toolIndex.set(tool.namespacedName, tool);
              }
              conn.status = 'connected';
            })(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error(`Connection timed out after ${connectTimeout}ms`)), connectTimeout);
            })
          ]);
        } catch (err) {
          conn.status = 'error';
          conn.lastError = describeError(err);
          this.log(
            'warn',
            `[McpClientManager] External MCP server '${server.name}' unavailable (${conn.lastError}); continuing without its tools`
          );
          try {
            await conn.client?.close();
          } catch {
            // Best-effort cleanup on failed connect
          }
          conn.client = undefined;
        } finally {
          if (timer) clearTimeout(timer);
        }
      })
    );
  }

  listAvailableTools(brandId?: string): DiscoveredMcpTool[] {
    const tools: DiscoveredMcpTool[] = [];
    for (const conn of this.connections.values()) {
      if (conn.status !== 'connected') continue;
      if (!this.isBrandAllowed(conn.config, brandId)) continue;
      tools.push(...conn.tools);
    }
    return tools;
  }

  getTool(namespacedName: string, brandId?: string): DiscoveredMcpTool | undefined {
    const tool = this.toolIndex.get(namespacedName);
    if (!tool) return undefined;
    const conn = this.connections.get(tool.serverName);
    if (!conn || conn.status !== 'connected') return undefined;
    if (!this.isBrandAllowed(conn.config, brandId)) return undefined;
    return tool;
  }

  async callTool(
    namespacedName: string,
    args: Record<string, unknown> = {},
    // #439: customerChatId marks a customer-lane call; external reads are approval-gated
    // before execution there, so this only documents the lane for callers.
    options: { timeoutMs?: number; signal?: AbortSignal; brandId?: string; customerChatId?: string } = {}
  ): Promise<McpToolCallResult> {
    const start = performance.now();
    const tool = this.getTool(namespacedName, options.brandId);
    if (!tool) {
      return {
        ok: false,
        content: null,
        error: `External MCP tool '${namespacedName}' is not available`,
        durationMs: Math.round(performance.now() - start)
      };
    }

    const conn = this.connections.get(tool.serverName);
    if (!conn?.client || conn.status !== 'connected') {
      return {
        ok: false,
        content: null,
        error: `External MCP server '${tool.serverName}' is not connected`,
        durationMs: Math.round(performance.now() - start)
      };
    }

    const timeoutMs = options.timeoutMs ?? conn.config.timeoutMs ?? this.defaultTimeoutMs;
    const client = conn.client;

    try {
      const rawResult = await conn.breaker.execute(async () => {
        if (options.signal?.aborted) {
          throw new Error('MCP tool execution aborted');
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            client.callTool({ name: tool.rawToolName, arguments: args }),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error(`MCP tool '${namespacedName}' timed out after ${timeoutMs}ms`)), timeoutMs);
            })
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      });

      const isError = Boolean(rawResult?.isError);
      return {
        ok: !isError,
        isError,
        content: rawResult?.content ?? rawResult,
        rawResult,
        error: isError ? `Tool '${namespacedName}' returned an error response` : undefined,
        durationMs: Math.round(performance.now() - start)
      };
    } catch (err) {
      return {
        ok: false,
        content: null,
        error: err instanceof Error ? err.message : describeError(err),
        durationMs: Math.round(performance.now() - start)
      };
    }
  }

  getHealthReport(): McpServerHealth[] {
    const report: McpServerHealth[] = [];
    for (const conn of this.connections.values()) {
      report.push({
        name: conn.config.name,
        transport: conn.config.transport,
        status: conn.status,
        toolCount: conn.tools.length,
        circuitState: conn.breaker.getState(),
        lastError: conn.lastError
      });
    }
    return report;
  }

  async shutdown(): Promise<void> {
    const closing = Array.from(this.connections.values()).map(async (conn) => {
      if (!conn.client) return;
      try {
        await Promise.race([
          conn.client.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 2000))
        ]);
      } catch {
        // Ignore close errors during shutdown
      } finally {
        conn.client = undefined;
        conn.status = 'disconnected';
      }
    });
    await Promise.allSettled(closing);
    this.toolIndex.clear();
  }
}
