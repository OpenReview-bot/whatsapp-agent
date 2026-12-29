/**
 * Pure helper utilities extracted from `McpClientManager` to keep the connection
 * supervisor cohesive and well below the repository file-size ceiling.
 */
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CallToolResultSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { describeError, logEvent } from '../observability/safe-log';
import {
  checkOutboundUrl,
  checkOutboundUrlDeliverable,
  type DnsLookup,
  type SsrfBlockReason,
} from '../security/ssrf-guard';
import { buildSpawnEnv } from '../spawn-env';
import {
  buildNamespacedName,
  classifyToolRisk,
  listAllResources,
  listAllTools,
} from './mcp-discovery-helpers';
import type { McpStoreOAuthProvider } from './mcp-oauth-provider';
import { timingSafeStateMatch } from './mcp-oauth-provider';
import { isRecord } from './records';
import {
  isServerConfig,
  type DiscoveredMcpResource,
  type DiscoveredMcpTool,
  type McpClientLike,
  type McpClientsConfig,
  type McpConnectionStoreLike,
  type McpServerConfig,
} from './mcp-client-types';

const SENSITIVE_KEY_RE = /(token|secret|key|auth|password|bearer|cookie|credential)/i;

const MCP_URL_REASON_MESSAGES: Partial<Record<SsrfBlockReason, string>> = {
  invalid_url: 'is not a valid URL',
  scheme_not_allowed: 'must use http(s)',
  credentials_not_allowed: 'must not contain credentials',
  metadata_literal: 'must not target cloud metadata or link-local addresses',
};

/** Redacts sensitive values from headers/env objects before logging. */
export function scrubSensitiveRecord(record?: Record<string, string>): Record<string, string> | undefined {
  if (!record) return undefined;
  const scrubbed: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    scrubbed[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : v;
  }
  return scrubbed;
}

/** Interpolates `${ENV_VAR}` placeholders using the provided environment map. */
export function interpolateEnvPlaceholders(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => env[key] ?? '');
}

export function resolveServerEnvPlaceholders(
  server: McpServerConfig,
  env: Readonly<Record<string, string | undefined>>,
): McpServerConfig {
  const resolveRecord = (rec?: Record<string, string>) => {
    if (!rec) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) out[k] = interpolateEnvPlaceholders(v, env);
    return out;
  };
  return {
    ...server,
    url: server.url ? interpolateEnvPlaceholders(server.url, env) : undefined,
    command: server.command ? interpolateEnvPlaceholders(server.command, env) : undefined,
    args: server.args?.map((a) => interpolateEnvPlaceholders(a, env)),
    headers: resolveRecord(server.headers),
    env: resolveRecord(server.env),
    connectorConfig: resolveRecord(server.connectorConfig),
  };
}

export function loadStaticMcpServers(
  explicitConfig: McpClientsConfig | undefined,
  configPath: string,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
): McpServerConfig[] {
  if (explicitConfig) return explicitConfig.servers.map((s) => ({ ...s, source: s.source ?? 'config' }));
  if (!configPath?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!isRecord(parsed) || !Array.isArray(parsed.servers)) {
      log('warn', `[McpClientManager] Invalid MCP config at ${configPath}: missing servers array`);
      return [];
    }
    const servers: McpServerConfig[] = [];
    for (const entry of parsed.servers) {
      if (isServerConfig(entry)) {
        servers.push(Object.assign({}, entry, { source: 'config' as const }));
      }
    }
    if (servers.length !== parsed.servers.length) log('warn', '[McpClientManager] Ignoring invalid MCP server entries');
    return servers;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return [];
    log('warn', `[McpClientManager] Failed to load MCP config (${configPath}): ${describeError(err)}`);
    return [];
  }
}

export function createNoopTransport(): Transport {
  return {
    async start() {},
    async send() {},
    async close() {},
  };
}

export function createDefaultSdkClient(): McpClientLike {
  const client = new Client({ name: 'fable-whatsapp-agent-client', version: '1.4.0' }, { capabilities: {} });
  return {
    connect: (transport) => client.connect(transport),
    listTools: (params) => client.listTools(params),
    callTool: async (params) => CallToolResultSchema.parse(await client.callTool(params)),
    ping: async (options) => { await client.ping(options); },
    listResources: (params) => client.listResources(params),
    listResourceTemplates: (params) => client.listResourceTemplates(params),
    readResource: (params) => client.readResource(params),
    setNotificationHandler: (schema, handler) => {
      if (schema === ToolListChangedNotificationSchema) {
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => void handler({}));
      } else if (schema === ResourceListChangedNotificationSchema) {
        client.setNotificationHandler(ResourceListChangedNotificationSchema, () => void handler({}));
      }
    },
    close: () => client.close(),
  };
}

export function buildMcpTransport(input: {
  server: McpServerConfig;
  env: Readonly<Record<string, string | undefined>>;
  guardedFetch: typeof fetch;
  transportFactory?: (server: McpServerConfig) => Transport;
  authProvider?: McpStoreOAuthProvider;
}): Transport {
  const { server, env, guardedFetch, transportFactory, authProvider } = input;
  if (transportFactory) return transportFactory(server);
  if (server.transport === 'builtin') return createNoopTransport();
  if (server.transport === 'stdio') {
    if (!server.command) throw new Error(`stdio MCP server '${server.name}' requires 'command'`);
    return new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: buildSpawnEnv(env, { set: server.env }),
      cwd: server.cwd,
    });
  }
  if (!server.url) throw new Error(`${server.transport} MCP server '${server.name}' requires 'url'`);
  const urlCheck = checkOutboundUrl(server.url, { blockMode: 'metadata-only', allowHttp: true });
  if (!urlCheck.ok) {
    throw new Error(`MCP server '${server.name}' URL ${MCP_URL_REASON_MESSAGES[urlCheck.reason] ?? 'is not allowed'}`);
  }
  const parsedUrl = new URL(urlCheck.url);
  // Bearer tokens, OAuth tokens and credential headers ride on every request, so plain http is
  // allowed only to this machine; anywhere else it would send them in the clear.
  const credentialed = Boolean(authProvider) || server.authMode === 'oauth2' || Object.keys(server.headers ?? {}).length > 0;
  if (credentialed && parsedUrl.protocol === 'http:' && !isLoopbackHost(parsedUrl.hostname)) {
    throw new Error(`MCP server '${server.name}' sends credentials, so its URL must use https`);
  }
  const requestInit: RequestInit = { redirect: 'error' };
  if (server.headers) requestInit.headers = server.headers;
  if (server.transport === 'sse') {
    const sseOpts: NonNullable<ConstructorParameters<typeof SSEClientTransport>[1]> = {
      requestInit,
      fetch: guardedFetch,
    };
    if (authProvider) sseOpts.authProvider = authProvider;
    return new SSEClientTransport(parsedUrl, sseOpts);
  }
  const httpOpts: NonNullable<ConstructorParameters<typeof StreamableHTTPClientTransport>[1]> = {
    requestInit,
    fetch: guardedFetch,
    redirectPolicy: 'same-origin',
    reconnectionOptions: {
      initialReconnectionDelay: 1_000,
      maxReconnectionDelay: 30_000,
      reconnectionDelayGrowFactor: 1.5,
      maxRetries: 3,
    },
  };
  if (server.sessionId) httpOpts.sessionId = server.sessionId;
  if (authProvider) httpOpts.authProvider = authProvider;
  return new StreamableHTTPClientTransport(parsedUrl, httpOpts);
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export async function runTestServerConfig(input: {
  rawServer: McpServerConfig;
  env: Readonly<Record<string, string | undefined>>;
  defaultConnectTimeoutMs: number;
  hasCustomTransportFactory: boolean;
  dnsLookupImpl?: DnsLookup;
  createClient: (server: McpServerConfig) => McpClientLike;
  createTransport: (server: McpServerConfig) => Transport;
}): Promise<{ ok: boolean; tools: DiscoveredMcpTool[]; resources: DiscoveredMcpResource[]; error?: string }> {
  const server = resolveServerEnvPlaceholders(input.rawServer, input.env);
  let client: McpClientLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (server.transport !== 'stdio' && server.transport !== 'builtin' && !input.hasCustomTransportFactory) {
      const deliverable = await checkOutboundUrlDeliverable(server.url ?? '', {
        blockMode: 'metadata-only',
        allowHttp: true,
        lookupImpl: input.dnsLookupImpl,
      });
      if (!deliverable.ok) throw new Error(`URL blocked by SSRF guard: ${deliverable.message}`);
    }
    client = input.createClient(server);
    const transport = input.createTransport(server);
    const timeoutMs = server.connectTimeoutMs ?? input.defaultConnectTimeoutMs;
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Connection timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    const listedTools = await listAllTools(client);
    const tools = listedTools.map((t) => {
      const { risk, requiresHumanApproval, customerLaneScope } = classifyToolRisk(server, t.name, t.annotations);
      return {
        namespacedName: buildNamespacedName(server.name, t.name),
        serverName: server.name,
        rawToolName: t.name,
        description: t.description?.trim() || t.name,
        inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
        risk,
        requiresHumanApproval,
        customerLaneScope,
      };
    });
    const resources = await listAllResources(client, server).catch(() => []);
    return { ok: true, tools, resources };
  } catch (err) {
    return { ok: false, tools: [], resources: [], error: describeError(err) };
  } finally {
    if (timer) clearTimeout(timer);
    try { await client?.close(); } catch (err) { logEvent('warn', 'mcp_test_client_close_failed', { error: describeError(err) }); }
  }
}

export async function startMcpOAuthFlow(input: {
  store: McpConnectionStoreLike | undefined;
  serverId: string | undefined;
  serverName: string;
  config: McpServerConfig;
  authProvider: McpStoreOAuthProvider | undefined;
  createClient: (server: McpServerConfig) => McpClientLike;
  createTransport: (server: McpServerConfig, authProvider?: McpStoreOAuthProvider) => Transport;
}): Promise<{ authorizeUrl: string }> {
  if (!input.store) throw new Error('MCP connection store is not configured');
  if (!input.serverId) throw new Error(`MCP server '${input.serverName}' not found`);
  if (!input.authProvider) throw new Error(`MCP server '${input.serverName}' is not configured for OAuth 2.1`);
  input.store.saveOAuthState(input.serverId, { pendingState: null, pendingAuthUrl: null });
  input.authProvider.state();
  try {
    const client = input.createClient(input.config);
    await client.connect(input.createTransport(input.config, input.authProvider));
    await client.close();
    throw new Error('OAuth server authorized without redirect');
  } catch (err) {
    if (err && typeof err === 'object' && 'authorizationUrl' in err && typeof err.authorizationUrl === 'string') {
      return { authorizeUrl: err.authorizationUrl };
    }
    const savedUrl = input.authProvider.getLastRedirectUrl();
    if (savedUrl) return { authorizeUrl: savedUrl };
    throw err;
  }
}

export async function completeMcpOAuthCallback(input: {
  store: McpConnectionStoreLike | undefined;
  env: Readonly<Record<string, string | undefined>>;
  state: string;
  code: string;
  buildOAuthProvider: (server: McpServerConfig) => McpStoreOAuthProvider | undefined;
  createTransport: (server: McpServerConfig, authProvider?: McpStoreOAuthProvider) => Transport;
}): Promise<{ serverId: string; serverCfg: McpServerConfig }> {
  if (!input.store) throw new Error('MCP connection store is not configured');
  const serverId = input.store.findServerIdByOAuthState(input.state);
  if (!serverId) throw new Error('Invalid or expired OAuth state');
  const oauthState = input.store.getOAuthState(serverId);
  if (!oauthState?.pendingState || !timingSafeStateMatch(input.state, oauthState.pendingState)) {
    throw new Error('Invalid OAuth state');
  }
  // Claim the single-use state before the first await, so a second callback carrying the same
  // state finds nothing; the code verifier stays stored for this exchange.
  input.store.saveOAuthState(serverId, { pendingState: null, pendingAuthUrl: null });
  const stored = input.store.getConnection(serverId);
  if (!stored) throw new Error('MCP server no longer exists');
  const serverCfg = resolveServerEnvPlaceholders(input.store.toServerConfig(stored), input.env);
  const authProvider = input.buildOAuthProvider(serverCfg);
  if (!authProvider) throw new Error('OAuth provider unavailable');
  const transport = input.createTransport(serverCfg, authProvider);
  if (transport instanceof StreamableHTTPClientTransport || transport instanceof SSEClientTransport) {
    await transport.finishAuth(input.code);
  } else {
    throw new Error('Transport does not support OAuth finishAuth');
  }
  return { serverId, serverCfg };
}

export function formatToolNotAvailable(namespacedName: string): string {
  return `External MCP tool '${namespacedName}' is not available`;
}

export function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
