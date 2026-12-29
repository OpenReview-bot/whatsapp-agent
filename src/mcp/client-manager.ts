import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CircuitBreaker } from '../funnel/circuit-breaker';
import { describeError, logEvent, redactSensitiveText } from '../observability/safe-log';
import {
  checkOutboundUrlDeliverable,
  reportSsrfBlock,
  type DnsLookup,
} from '../security/ssrf-guard';
import { createBuiltinConnectorClient } from './builtin-commerce-connectors';
import {
  buildMcpTransport,
  completeMcpOAuthCallback,
  createDefaultSdkClient,
  formatToolNotAvailable,
  interpolateEnvPlaceholders,
  loadStaticMcpServers,
  raceWithTimeout,
  resolveServerEnvPlaceholders,
  runTestServerConfig,
  scrubSensitiveRecord,
  startMcpOAuthFlow,
} from './mcp-client-helpers';
import type { UpsertMcpConnectionInput } from './mcp-connection-store';
import {
  buildNamespacedName,
  buildReadResourceTool,
  classifyToolRisk,
  computeReconnectDelayMs,
  listAllResources,
  listAllTools,
  READ_RESOURCE_RAW_TOOL_NAME,
  toolApprovalRequired,
} from './mcp-discovery-helpers';
import { createMcpGuardedFetch, hostOfUrl } from './mcp-guarded-fetch';
import {
  McpOAuthRedirectRequiredError,
  McpStoreOAuthProvider,
} from './mcp-oauth-provider';
import {
  capToolResult,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  MIN_TOOL_OUTPUT_MAX_BYTES,
  withoutContent,
} from './mcp-output-cap';
import type {
  DiscoveredMcpResource,
  DiscoveredMcpTool,
  McpChatToolOverride,
  McpClientLike,
  McpClientManagerOptions,
  McpClientsConfig,
  McpConnectionStoreLike,
  McpResourceReadResult,
  McpServerConfig,
  McpServerHealth,
  McpToolCallResult,
  McpToolPolicyOverride,
} from './mcp-client-types';

export type {
  DiscoveredMcpResource,
  DiscoveredMcpTool,
  McpAuthMode,
  McpChatToolOverride,
  McpClientLike,
  McpClientManagerOptions,
  McpClientsConfig,
  McpConnectionStoreLike,
  McpResourceReadResult,
  McpServerConfig,
  McpServerHealth,
  McpToolCallResult,
  McpToolPolicyOverride,
  McpToolRisk,
  McpTransportType,
} from './mcp-client-types';
export { createMcpGuardedFetch } from './mcp-guarded-fetch';
export type { McpGuardedFetchOptions } from './mcp-guarded-fetch';
export { interpolateEnvPlaceholders, scrubSensitiveRecord };

const DEFAULT_CONFIG_PATH = './config/mcp-clients.json';
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
const KEEP_ALIVE_PING_TIMEOUT_MS = 5_000;
const MAX_KEEP_ALIVE_CONCURRENCY = 4;

interface ServerConnection {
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
}

/** Thrown inside a connect attempt that a disconnect or a newer attempt has replaced. */
class SupersededConnectError extends Error {}

/** A Streamable HTTP server answers 404 for a session id it no longer holds. */
function isSessionNotFound(error: unknown): boolean {
  return error instanceof StreamableHTTPError && error.code === 404;
}

export class McpClientManager {
  private readonly configPath: string;
  private readonly explicitConfig?: McpClientsConfig;
  private readonly brandId?: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultConnectTimeoutMs: number;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly customClientFactory?: (server: McpServerConfig) => McpClientLike;
  private readonly transportFactory?: (server: McpServerConfig) => Transport;
  private readonly dnsLookupImpl?: DnsLookup;
  private readonly guardedFetch: typeof fetch;
  private readonly toolOutputMaxBytes: number;
  private readonly store?: McpConnectionStoreLike;
  private readonly publicBaseUrl?: string;
  private readonly keepAliveIntervalMs: number;
  private readonly onStateChange?: () => void;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly connections = new Map<string, ServerConnection>();
  private readonly toolIndex = new Map<string, DiscoveredMcpTool>();
  private keepAliveTimer?: ReturnType<typeof setInterval>;
  private initialized = false;
  private isShuttingDown = false;

  constructor(options: McpClientManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.configPath = options.configPath ?? this.env.MCP_CLIENT_CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
    this.explicitConfig = options.config;
    this.brandId = options.brandId ?? this.env.AGENT_AUTOPILOT_BRAND_ID;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? (Number(this.env.MCP_TOOL_TIMEOUT_MS) || DEFAULT_TOOL_TIMEOUT_MS);
    this.defaultConnectTimeoutMs = options.defaultConnectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.customClientFactory = options.clientFactory;
    this.transportFactory = options.transportFactory;
    this.dnsLookupImpl = options.dnsLookupImpl;
    this.guardedFetch = createMcpGuardedFetch({ dnsLookupImpl: options.dnsLookupImpl, senderImpl: options.senderImpl });
    const envCap = Number(this.env.MCP_TOOL_OUTPUT_MAX_BYTES);
    const requestedCap = options.toolOutputMaxBytes ?? (Number.isInteger(envCap) && envCap > 0 ? envCap : DEFAULT_TOOL_OUTPUT_MAX_BYTES);
    this.toolOutputMaxBytes = Math.max(MIN_TOOL_OUTPUT_MAX_BYTES, requestedCap);
    this.store = options.store;
    this.publicBaseUrl = options.publicBaseUrl ?? this.env.PUBLIC_BASE_URL ?? this.env.APP_BASE_URL;
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? 0;
    this.onStateChange = options.onStateChange;
    this.log = options.log ?? ((level, msg) => {
      logEvent(level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info', 'mcp_client_manager', { detail: redactSensitiveText(msg) });
    });
  }

  private emitStateChange(): void {
    try { this.onStateChange?.(); } catch (err) { this.log('warn', `state listener error: ${describeError(err)}`); }
  }

  private isBrandAllowed(server: McpServerConfig, activeBrandId?: string): boolean {
    if (!server.brandId) return true;
    const effective = activeBrandId ?? this.brandId;
    return Boolean(effective && server.brandId === effective);
  }

  private buildOAuthProvider(server: McpServerConfig): McpStoreOAuthProvider | undefined {
    if (server.authMode !== 'oauth2' || !server.id || !this.store) return undefined;
    let base = this.publicBaseUrl?.trim() || 'http://127.0.0.1:3000';
    while (base.endsWith('/')) base = base.slice(0, -1);
    const redirectUrl = server.oauthRedirectUrl?.trim() || `${base}/api/mcp/external/oauth/callback`;
    return new McpStoreOAuthProvider({ serverId: server.id, serverName: server.name, redirectUrl, store: this.store });
  }

  private createClient(server: McpServerConfig): McpClientLike {
    if (this.customClientFactory) return this.customClientFactory(server);
    if (server.transport === 'builtin') return createBuiltinConnectorClient(server, this.guardedFetch, this.dnsLookupImpl);
    return createDefaultSdkClient();
  }

  private createTransport(server: McpServerConfig, authProvider?: McpStoreOAuthProvider): Transport {
    return buildMcpTransport({
      server, env: this.env, guardedFetch: this.guardedFetch, transportFactory: this.transportFactory, authProvider,
    });
  }

  private clearReconnectTimer(conn: ServerConnection): void {
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = undefined;
    conn.nextReconnectAt = undefined;
  }

  private dropServerTools(serverName: string): void {
    for (const [key, tool] of this.toolIndex.entries()) {
      if (tool.serverName === serverName) this.toolIndex.delete(key);
    }
  }

  private async discoverCatalog(conn: ServerConnection, client: McpClientLike): Promise<void> {
    const listedTools = await listAllTools(client);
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
    const resources = await listAllResources(client, conn.config).catch(() => []);
    this.dropServerTools(conn.config.name);
    if (resources.length > 0 && !tools.some((t) => t.rawToolName === READ_RESOURCE_RAW_TOOL_NAME)) {
      tools.push(buildReadResourceTool(conn.config, resources));
    }
    conn.tools = tools;
    conn.resources = resources;
    for (const tool of tools) this.toolIndex.set(tool.namespacedName, tool);
  }

  private scheduleReconnect(conn: ServerConnection): void {
    if (this.isShuttingDown || conn.isExplicitlyClosed || conn.config.enabled === false) return;
    if (conn.status === 'needs_oauth' || conn.reconnectTimer) return;
    const delayMs = computeReconnectDelayMs(conn.reconnectAttempts);
    conn.reconnectAttempts += 1;
    conn.nextReconnectAt = Date.now() + delayMs;
    conn.status = 'reconnecting';
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = undefined;
      conn.nextReconnectAt = undefined;
      if (!this.isShuttingDown && !conn.isExplicitlyClosed) void this.connectEntry(conn);
    }, delayMs);
    conn.reconnectTimer.unref?.();
    this.emitStateChange();
  }

  private connectEntry(conn: ServerConnection): Promise<void> {
    if (conn.connectingPromise) return conn.connectingPromise;
    const run = this.performConnect(conn).finally(() => { conn.connectingPromise = undefined; });
    conn.connectingPromise = run;
    return run;
  }

  private async performConnect(conn: ServerConnection): Promise<void> {
    const server = conn.config;
    this.clearReconnectTimer(conn);
    if (server.enabled === false || !this.isBrandAllowed(server)) { conn.status = 'disabled'; return; }
    conn.isExplicitlyClosed = false;
    conn.status = conn.reconnectAttempts > 0 ? 'reconnecting' : 'connecting';
    const generation = conn.connectGeneration + 1;
    conn.connectGeneration = generation;
    const superseded = (): boolean => conn.connectGeneration !== generation;
    const connectTimeout = server.connectTimeoutMs ?? this.defaultConnectTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attemptClient: McpClientLike | undefined;
    try {
      if (server.transport !== 'stdio' && server.transport !== 'builtin' && !this.transportFactory) {
        const deliverable = await checkOutboundUrlDeliverable(server.url ?? '', {
          blockMode: 'metadata-only', allowHttp: true, lookupImpl: this.dnsLookupImpl,
        });
        if (!deliverable.ok) {
          reportSsrfBlock('mcp-client', deliverable.reason, hostOfUrl(server.url ?? ''));
          throw new Error(`MCP server '${server.name}' URL blocked by SSRF guard: ${deliverable.message}`);
        }
      }
      if (superseded()) return;
      const client = this.createClient(server);
      attemptClient = client;
      const transport = this.createTransport(server, this.buildOAuthProvider(server));
      conn.client = client;
      conn.transport = transport;
      Object.assign(transport, {
        onclose: () => {
          if (!conn.isExplicitlyClosed && !this.isShuttingDown && conn.status === 'connected') {
            conn.client = undefined;
            this.scheduleReconnect(conn);
          }
        },
        onerror: (err: Error) => { conn.lastError = describeError(err); },
      });
      await Promise.race([
        (async () => {
          await client.connect(transport);
          if (superseded()) throw new SupersededConnectError();
          if (transport instanceof StreamableHTTPClientTransport && transport.sessionId && server.id && this.store) {
            this.store.updateSessionResume(server.id, transport.sessionId);
          }
          await this.discoverCatalog(conn, client);
          if (superseded()) {
            this.dropServerTools(server.name);
            conn.tools = [];
            conn.resources = [];
            throw new SupersededConnectError();
          }
          client.setNotificationHandler?.(ToolListChangedNotificationSchema, () => {
            if (conn.client === client) void this.refreshServer(server.name);
          });
          client.setNotificationHandler?.(ResourceListChangedNotificationSchema, () => {
            if (conn.client === client) void this.refreshServer(server.name);
          });
          conn.status = 'connected';
          conn.authStatus = 'ready';
          conn.lastError = undefined;
          conn.lastConnectedAt = Date.now();
          conn.reconnectAttempts = 0;
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Connection timed out after ${connectTimeout}ms`)), connectTimeout);
        }),
      ]);
      this.emitStateChange();
    } catch (err) {
      // A replaced attempt only cleans up its own client; the disconnect or newer attempt owns the state.
      if (err instanceof SupersededConnectError || superseded()) {
        try { await attemptClient?.close(); } catch (closeErr) { this.log('warn', `client close error: ${describeError(closeErr)}`); }
        if (conn.client === attemptClient) { conn.client = undefined; conn.transport = undefined; }
        return;
      }
      if (server.sessionId && isSessionNotFound(err)) {
        // The SDK skips initialize when it is handed a session id, so an expired one fails every
        // retry the same way. Forget it here and in the store, then connect fresh once.
        try { await attemptClient?.close(); } catch (closeErr) { this.log('warn', `client close error: ${describeError(closeErr)}`); }
        if (conn.client === attemptClient) { conn.client = undefined; conn.transport = undefined; }
        conn.config = { ...conn.config, sessionId: undefined, lastEventId: undefined };
        if (server.id) this.store?.clearSessionResume(server.id);
        if (timer) clearTimeout(timer);
        return this.performConnect(conn);
      }
      let retry = false;
      if (err instanceof McpOAuthRedirectRequiredError) {
        conn.status = 'needs_oauth';
        conn.authStatus = 'needs_oauth';
        conn.lastError = 'OAuth authorization required';
      } else {
        conn.status = 'error';
        conn.lastError = describeError(err);
        this.log('warn', `[McpClientManager] External MCP server '${server.name}' unavailable (${conn.lastError}); continuing without its tools`);
        retry = Boolean(this.store && server.source === 'owner' && conn.reconnectAttempts < 6);
      }
      try { await attemptClient?.close(); } catch (closeErr) { this.log('warn', `client close error: ${describeError(closeErr)}`); }
      if (conn.client === attemptClient) { conn.client = undefined; conn.transport = undefined; }
      // Scheduled only after cleanup, so the retry never finds this failed attempt still pending.
      if (retry && !superseded()) this.scheduleReconnect(conn);
      this.emitStateChange();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private getOrCreateEntry(rawServer: McpServerConfig): ServerConnection {
    const server = resolveServerEnvPlaceholders(rawServer, this.env);
    const existing = this.connections.get(server.name);
    if (existing) { existing.config = server; return existing; }
    const conn: ServerConnection = {
      config: server, status: 'disconnected',
      authStatus: server.authMode === 'oauth2' ? 'needs_oauth' : 'ready',
      tools: [], resources: [],
      breaker: new CircuitBreaker({ targetId: `mcp:${server.name}`, failureThreshold: 3, cooldownMs: 30_000 }),
      reconnectAttempts: 0, isExplicitlyClosed: false, connectGeneration: 0,
    };
    this.connections.set(server.name, conn);
    return conn;
  }

  async runKeepAliveTick(): Promise<void> {
    if (this.isShuttingDown) return;
    const active = [...this.connections.values()].filter((c) => c.status === 'connected' && c.client !== undefined);
    for (let i = 0; i < active.length; i += MAX_KEEP_ALIVE_CONCURRENCY) {
      await Promise.allSettled(active.slice(i, i + MAX_KEEP_ALIVE_CONCURRENCY).map(async (conn) => {
        const client = conn.client;
        if (!client?.ping) return;
        try {
          await client.ping({ timeout: KEEP_ALIVE_PING_TIMEOUT_MS });
          conn.lastPingAt = Date.now();
        } catch (err) {
          // A client replaced while the ping was in flight is not this connection's problem any more.
          if (conn.client !== client) return;
          conn.lastError = `Keep-alive ping failed: ${describeError(err)}`;
          try { await client.close(); } catch (closeErr) { this.log('warn', `keep-alive close error: ${describeError(closeErr)}`); }
          if (conn.client !== client) return;
          conn.client = undefined;
          this.scheduleReconnect(conn);
        }
      }));
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const combined: McpServerConfig[] = [...loadStaticMcpServers(this.explicitConfig, this.configPath, this.log)];
    if (this.store) {
      for (const saved of this.store.listConnections()) combined.push(this.store.toServerConfig(saved));
    }
    if (combined.length > 0) {
      await Promise.allSettled(combined.filter((s) => s?.name?.trim()).map((s) => this.connectEntry(this.getOrCreateEntry(s))));
    }
    if (!this.keepAliveTimer && this.keepAliveIntervalMs > 0) {
      this.keepAliveTimer = setInterval(() => void this.runKeepAliveTick(), this.keepAliveIntervalMs);
      this.keepAliveTimer.unref?.();
    }
  }

  private async ensureConnected(conn: ServerConnection): Promise<void> {
    if (conn.status === 'connected' && conn.client) return;
    if (conn.isExplicitlyClosed || conn.config.enabled === false || conn.status === 'needs_oauth') return;
    if (conn.breaker.getState() === 'OPEN') return;
    await this.connectEntry(conn);
  }

  private findEntryByIdOrName(idOrName: string): ServerConnection | undefined {
    const direct = this.connections.get(idOrName);
    if (direct) return direct;
    return [...this.connections.values()].find((conn) => conn.config.id === idOrName);
  }

  async upsertServer(input: UpsertMcpConnectionInput) {
    if (!this.store) throw new Error('MCP connection store is not configured');
    const previous = input.id ? this.findEntryByIdOrName(input.id) : undefined;
    const saved = this.store.upsertConnection(input);
    if (previous && previous.config.name !== saved.name) {
      await this.disconnectServer(previous.config.name);
      this.connections.delete(previous.config.name);
      this.dropServerTools(previous.config.name);
    }
    const conn = this.getOrCreateEntry(this.store.toServerConfig(saved));
    await this.disconnectServer(conn.config.name);
    conn.isExplicitlyClosed = false;
    conn.reconnectAttempts = 0;
    await this.connectEntry(conn);
    return { summary: this.store.toSafeSummary(saved), health: this.buildHealthEntry(conn) };
  }

  async removeServer(idOrName: string): Promise<boolean> {
    const conn = this.findEntryByIdOrName(idOrName);
    if (conn) {
      await this.disconnectServer(conn.config.name);
      this.connections.delete(conn.config.name);
      this.dropServerTools(conn.config.name);
    }
    const deleted = this.store ? this.store.deleteConnection(idOrName) : Boolean(conn);
    if (deleted) this.emitStateChange();
    return deleted;
  }

  async disconnectServer(idOrName: string): Promise<boolean> {
    const conn = this.findEntryByIdOrName(idOrName);
    if (!conn) return false;
    conn.isExplicitlyClosed = true;
    conn.connectGeneration += 1;
    this.clearReconnectTimer(conn);
    try {
      await Promise.race([conn.client?.close() ?? Promise.resolve(), new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
    } catch (err) { this.log('warn', `disconnect close error: ${describeError(err)}`); }
    conn.client = undefined;
    conn.transport = undefined;
    conn.status = 'disconnected';
    this.dropServerTools(conn.config.name);
    conn.tools = [];
    conn.resources = [];
    this.emitStateChange();
    return true;
  }

  async reconnectServer(idOrName: string): Promise<McpServerHealth | undefined> {
    const conn = this.findEntryByIdOrName(idOrName);
    if (!conn) return undefined;
    await this.disconnectServer(conn.config.name);
    conn.isExplicitlyClosed = false;
    conn.reconnectAttempts = 0;
    await this.connectEntry(conn);
    return this.buildHealthEntry(conn);
  }

  async refreshServer(idOrName: string): Promise<boolean> {
    const conn = this.findEntryByIdOrName(idOrName);
    if (!conn?.client || conn.status !== 'connected') return false;
    try {
      await this.discoverCatalog(conn, conn.client);
      this.emitStateChange();
      return true;
    } catch (err) { conn.lastError = describeError(err); return false; }
  }

  async updateToolPolicy(idOrName: string, rawToolName: string, policy: McpToolPolicyOverride): Promise<boolean> {
    const conn = this.findEntryByIdOrName(idOrName);
    if (!conn) return false;
    if (this.store && conn.config.id) this.store.updateToolPolicy(conn.config.id, rawToolName, policy);
    const nextTools: Record<string, McpToolPolicyOverride> = conn.config.tools ? { ...conn.config.tools } : {};
    nextTools[rawToolName] = policy;
    conn.config = { ...conn.config, tools: nextTools };
    if (conn.client && conn.status === 'connected') await this.discoverCatalog(conn, conn.client);
    this.emitStateChange();
    return true;
  }

  testServerConfig(rawServer: McpServerConfig) {
    return runTestServerConfig({
      rawServer, env: this.env, defaultConnectTimeoutMs: this.defaultConnectTimeoutMs,
      hasCustomTransportFactory: Boolean(this.transportFactory), dnsLookupImpl: this.dnsLookupImpl,
      createClient: (s) => this.createClient(s), createTransport: (s) => this.createTransport(s, this.buildOAuthProvider(s)),
    });
  }

  async startOAuthFlow(idOrName: string): Promise<{ authorizeUrl: string }> {
    const conn = this.findEntryByIdOrName(idOrName);
    if (!conn) throw new Error(`MCP server '${idOrName}' not found`);
    return startMcpOAuthFlow({
      store: this.store,
      serverId: conn.config.id,
      serverName: conn.config.name,
      config: conn.config,
      authProvider: this.buildOAuthProvider(conn.config),
      createClient: (s) => this.createClient(s),
      createTransport: (s, ap) => this.createTransport(s, ap),
    });
  }

  async completeOAuthCallback(state: string, code: string) {
    const { serverId, serverCfg } = await completeMcpOAuthCallback({
      store: this.store,
      env: this.env,
      state,
      code,
      buildOAuthProvider: (s) => this.buildOAuthProvider(s),
      createTransport: (s, ap) => this.createTransport(s, ap),
    });
    const conn = this.getOrCreateEntry(serverCfg);
    conn.isExplicitlyClosed = false;
    conn.reconnectAttempts = 0;
    await this.connectEntry(conn);
    return { serverId, serverName: conn.config.name, health: this.buildHealthEntry(conn) };
  }

  listAvailableTools(brandId?: string): DiscoveredMcpTool[] {
    return [...this.connections.values()].filter((c) => c.status === 'connected' && this.isBrandAllowed(c.config, brandId)).flatMap((c) => c.tools);
  }

  listAvailableResources(brandId?: string): DiscoveredMcpResource[] {
    return [...this.connections.values()].filter((c) => c.status === 'connected' && this.isBrandAllowed(c.config, brandId)).flatMap((c) => c.resources);
  }

  getTool(namespacedName: string, brandId?: string): DiscoveredMcpTool | undefined {
    const tool = this.toolIndex.get(namespacedName)
      ?? (namespacedName.startsWith('ext__') ? this.toolIndex.get(namespacedName.slice(5)) : undefined);
    if (!tool) return undefined;
    const conn = this.connections.get(tool.serverName);
    return conn && conn.status === 'connected' && this.isBrandAllowed(conn.config, brandId) ? tool : undefined;
  }

  async readResource(serverName: string, uri: string, options: { timeoutMs?: number; brandId?: string; approvalSatisfied?: boolean } = {}): Promise<McpResourceReadResult> {
    const start = performance.now();
    const conn = this.findEntryByIdOrName(serverName);
    if (!conn || !this.isBrandAllowed(conn.config, options.brandId)) {
      return { ok: false, contents: null, error: `MCP server '${serverName}' is not available`, durationMs: Math.round(performance.now() - start) };
    }
    await this.ensureConnected(conn);
    const client = conn.client;
    if (!client || conn.status !== 'connected' || typeof client.readResource !== 'function') {
      return { ok: false, contents: null, error: `MCP server '${serverName}' does not support resources or is disconnected`, durationMs: Math.round(performance.now() - start) };
    }
    if (toolApprovalRequired(conn.config, READ_RESOURCE_RAW_TOOL_NAME, 'readOnly') && options.approvalSatisfied !== true) {
      return { ok: false, contents: null, error: `Reading resources from '${serverName}' requires human approval`, durationMs: Math.round(performance.now() - start) };
    }
    const timeoutMs = options.timeoutMs ?? conn.config.timeoutMs ?? this.defaultTimeoutMs;
    try {
      const raw = await conn.breaker.execute(() => {
        if (!client.readResource) return Promise.reject(new Error('Resource reading not supported'));
        return raceWithTimeout(client.readResource({ uri }), timeoutMs, `MCP readResource timed out after ${timeoutMs}ms`);
      });
      const capped = capToolResult(raw, this.toolOutputMaxBytes);
      return {
        ok: true, contents: capped.content,
        ...(capped.truncated ? { truncated: true, outputBytes: capped.outputBytes, outputCapBytes: this.toolOutputMaxBytes } : {}),
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return { ok: false, contents: null, error: describeError(err), durationMs: Math.round(performance.now() - start) };
    }
  }

  async callTool(
    namespacedName: string, args: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal; brandId?: string; customerChatId?: string; approvalSatisfied?: boolean } = {},
  ): Promise<McpToolCallResult> {
    const start = performance.now();
    let tool = this.getTool(namespacedName, options.brandId);
    if (!tool) {
      const lookupKey = namespacedName.startsWith('ext__') ? namespacedName.slice(5) : namespacedName;
      const indexedTool = this.toolIndex.get(namespacedName) ?? this.toolIndex.get(lookupKey);
      const maybeConn = indexedTool ? this.connections.get(indexedTool.serverName) : undefined;
      if (maybeConn && this.isBrandAllowed(maybeConn.config, options.brandId)) {
        await this.ensureConnected(maybeConn);
        tool = this.getTool(namespacedName, options.brandId);
      }
    }
    if (!tool) return { ok: false, content: null, error: formatToolNotAvailable(namespacedName), durationMs: Math.round(performance.now() - start) };
    const conn = this.connections.get(tool.serverName);
    if (!conn || !this.isBrandAllowed(conn.config, options.brandId)) {
      return { ok: false, content: null, error: `External MCP server '${tool.serverName}' is not connected`, durationMs: Math.round(performance.now() - start) };
    }
    if (tool.requiresHumanApproval && options.approvalSatisfied !== true) {
      return { ok: false, content: null, error: `External MCP tool '${namespacedName}' requires human approval before execution`, durationMs: Math.round(performance.now() - start) };
    }
    await this.ensureConnected(conn);
    if (!conn.client || conn.status !== 'connected') {
      return { ok: false, content: null, error: `External MCP server '${tool.serverName}' is not connected`, durationMs: Math.round(performance.now() - start) };
    }
    if (tool.synthetic === true && typeof args.uri === 'string') {
      if (options.signal?.aborted) {
        return { ok: false, content: null, error: 'MCP tool execution aborted', durationMs: Math.round(performance.now() - start) };
      }
      const res = await this.readResource(tool.serverName, args.uri, options);
      const out: McpToolCallResult = { ok: res.ok, content: res.contents, error: res.error, durationMs: res.durationMs };
      if (res.truncated) { out.truncated = true; out.outputBytes = res.outputBytes; out.outputCapBytes = res.outputCapBytes; }
      return out;
    }
    const timeoutMs = options.timeoutMs ?? conn.config.timeoutMs ?? this.defaultTimeoutMs;
    const client = conn.client;
    try {
      const rawResult = await conn.breaker.execute(async () => {
        if (options.signal?.aborted) throw new Error('MCP tool execution aborted');
        return raceWithTimeout(
          client.callTool({ name: tool.rawToolName, arguments: args }),
          timeoutMs,
          `MCP tool '${namespacedName}' timed out after ${timeoutMs}ms`,
        );
      });
      const isError = Boolean(rawResult?.isError);
      const capped = capToolResult(rawResult, this.toolOutputMaxBytes);
      return {
        ok: !isError, isError, content: capped.content, rawResult: withoutContent(capped.rawResult),
        ...(capped.truncated ? { truncated: true, outputBytes: capped.outputBytes, outputCapBytes: this.toolOutputMaxBytes } : {}),
        error: isError ? `Tool '${namespacedName}' returned an error response` : undefined,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return { ok: false, content: null, error: err instanceof Error ? err.message : describeError(err), durationMs: Math.round(performance.now() - start) };
    }
  }

  getChatToolOverrides(chatId: string): McpChatToolOverride[] { return this.store?.getChatToolOverrides(chatId) ?? []; }
  setChatToolOverrides(chatId: string, overrides: McpChatToolOverride[]): McpChatToolOverride[] { return this.store ? this.store.setChatToolOverrides(chatId, overrides) : []; }
  consumeOnceToolOverrides(chatId: string, executedToolNames: readonly string[]): McpChatToolOverride[] { return this.store ? this.store.consumeOnceToolOverrides(chatId, executedToolNames) : []; }
  getStoredConnection(idOrName: string) { return this.store?.getConnection(idOrName); }
  toServerConfigFromStored(conn: Parameters<McpConnectionStoreLike['toServerConfig']>[0]) { return this.store ? this.store.toServerConfig(conn) : undefined; }
  listStoredConnectionSummaries() { const store = this.store; return store ? store.listConnections().map((c) => store.toSafeSummary(c)) : []; }
  private buildHealthEntry(conn: ServerConnection): McpServerHealth {
    return { id: conn.config.id, name: conn.config.name, presetId: conn.config.presetId, source: conn.config.source, transport: conn.config.transport, authMode: conn.config.authMode, approvalPolicy: conn.config.approvalPolicy ?? 'write_only', authStatus: conn.authStatus, status: conn.status, toolCount: conn.tools.length, resourceCount: conn.resources.length, circuitState: conn.breaker.getState(), lastError: conn.lastError, lastConnectedAt: conn.lastConnectedAt, lastPingAt: conn.lastPingAt, reconnectAttempts: conn.reconnectAttempts, nextReconnectAt: conn.nextReconnectAt };
  }
  getHealthReport(): McpServerHealth[] { return [...this.connections.values()].map((conn) => this.buildHealthEntry(conn)); }

  private async executeCloseAll(): Promise<void> {
    await Promise.allSettled([...this.connections.values()].map(async (conn) => {
      conn.isExplicitlyClosed = true;
      this.clearReconnectTimer(conn);
      if (!conn.client) { if (conn.status === 'reconnecting' || conn.status === 'connecting') conn.status = 'disconnected'; return; }
      try { await Promise.race([conn.client.close(), new Promise<void>((resolve) => setTimeout(resolve, 2_000))]); }
      catch (err) { this.log('warn', `shutdown close error: ${describeError(err)}`); }
      finally { conn.client = undefined; conn.transport = undefined; conn.status = 'disconnected'; }
    }));
  }

  async shutdown(): Promise<void> {
    this.isShuttingDown = true;
    if (this.keepAliveTimer) { clearInterval(this.keepAliveTimer); this.keepAliveTimer = undefined; }
    await this.executeCloseAll();
    this.toolIndex.clear();
  }
}
