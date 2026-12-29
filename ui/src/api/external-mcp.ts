import { ApiError } from './client';

export type McpTransportType = 'stdio' | 'sse' | 'streamable-http' | 'http' | 'builtin';
export type McpAuthMode = 'none' | 'headers' | 'bearer' | 'oauth2';
export type McpApprovalPolicy = 'always_ask' | 'write_only' | 'auto_approve';
export type McpToolRisk = 'readOnly' | 'mutating';
export type McpCustomerLaneScope = 'chat_scoped' | 'public_catalog' | 'approval' | 'excluded';
export type McpForceMode = 'once' | 'always' | 'prefer';

export interface MaskedMcpConfig {
  url?: string;
  command?: string;
  args?: string[];
  bearerToken?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  connectorConfig?: Record<string, string>;
}

export interface McpToolPolicyOverride {
  risk?: McpToolRisk;
  requiresHumanApproval?: boolean;
  customerLaneScope?: McpCustomerLaneScope;
}

export interface McpConnectorFieldSpec {
  key: string;
  labelAr: string;
  labelEn: string;
  placeholder?: string;
  kind: 'text' | 'url' | 'password' | 'select';
  required?: boolean;
  secret?: boolean;
  target: 'url' | 'command' | 'args' | 'bearerToken' | 'header' | 'env' | 'connectorConfig';
  headerName?: string;
  options?: Array<{ value: string; labelAr: string; labelEn: string }>;
  helpAr?: string;
  helpEn?: string;
}

export interface McpConnectorPreset {
  id: string;
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  category: 'ecommerce' | 'productivity' | 'crm' | 'developer' | 'custom';
  defaultTransport: McpTransportType;
  supportedTransports: McpTransportType[];
  defaultAuthMode: McpAuthMode;
  supportedAuthModes: McpAuthMode[];
  defaultUrl?: string;
  urlTemplate?: string;
  docsUrl?: string;
  supportsOAuth: boolean;
  defaultToolPolicies?: Record<string, McpToolPolicyOverride>;
  fields: McpConnectorFieldSpec[];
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

export interface SafeMcpConnectionSummary {
  id: string;
  name: string;
  presetId?: string;
  transport: McpTransportType;
  enabled: boolean;
  url?: string;
  command?: string;
  args?: string[];
  authMode: McpAuthMode;
  approvalPolicy?: McpApprovalPolicy;
  defaultRisk: McpToolRisk;
  toolPolicies: Record<string, McpToolPolicyOverride>;
  hasSecrets: boolean;
  secretKeys: string[];
  maskedConfig?: MaskedMcpConfig;
  hasOAuthTokens: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DiscoveredMcpTool {
  namespacedName: string;
  serverName: string;
  rawToolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: McpToolRisk;
  requiresHumanApproval: boolean;
  customerLaneScope?: McpCustomerLaneScope | 'unknown';
}

export interface DiscoveredMcpResource {
  serverName: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  isTemplate?: boolean;
}

export interface McpChatToolOverride {
  namespacedName: string;
  mode: McpForceMode;
  note?: string;
}

export interface UpsertMcpServerPayload {
  id?: string;
  name: string;
  presetId?: string;
  transport: McpTransportType;
  enabled?: boolean;
  url?: string;
  command?: string;
  args?: string[];
  authMode?: McpAuthMode;
  approvalPolicy?: McpApprovalPolicy;
  defaultRisk?: McpToolRisk;
  toolPolicies?: Record<string, McpToolPolicyOverride>;
  secrets?: {
    bearerToken?: string;
    headers?: Record<string, string>;
    env?: Record<string, string>;
    connectorConfig?: Record<string, string>;
  };
}

export interface ExternalMcpSnapshot {
  servers: McpServerHealth[];
  storedServers: SafeMcpConnectionSummary[];
  tools: DiscoveredMcpTool[];
  resources: DiscoveredMcpResource[];
  presetsCount: number;
}

export interface McpTestResult {
  ok: boolean;
  tools: DiscoveredMcpTool[];
  resources: DiscoveredMcpResource[];
  error?: string;
}

export interface McpRunResult {
  ok: boolean;
  content: unknown;
  error?: string;
  durationMs: number;
  truncated?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isStr = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const invalid = () => new ApiError('Invalid MCP response', 200);

const TRANSPORTS: readonly McpTransportType[] = ['stdio', 'sse', 'streamable-http', 'http', 'builtin'];
const AUTH_MODES: readonly McpAuthMode[] = ['none', 'headers', 'bearer', 'oauth2'];
const APPROVAL_POLICIES: readonly McpApprovalPolicy[] = ['always_ask', 'write_only', 'auto_approve'];
const FORCE_MODES: readonly McpForceMode[] = ['once', 'always', 'prefer'];
const STATUSES: readonly McpServerHealth['status'][] = ['connected', 'connecting', 'reconnecting', 'needs_oauth', 'disconnected', 'error', 'disabled'];
const CIRCUIT_STATES: readonly McpServerHealth['circuitState'][] = ['CLOSED', 'OPEN', 'HALF_OPEN'];

export function asMcpTransport(value: string): McpTransportType | undefined {
  return TRANSPORTS.find((t) => t === value);
}
export function asMcpAuthMode(value: string): McpAuthMode | undefined {
  return AUTH_MODES.find((m) => m === value);
}
export function asMcpApprovalPolicy(value: string): McpApprovalPolicy | undefined {
  return APPROVAL_POLICIES.find((p) => p === value);
}
export function asMcpForceMode(value: string): McpForceMode | undefined {
  return FORCE_MODES.find((m) => m === value);
}
const SCOPES: readonly McpCustomerLaneScope[] = ['chat_scoped', 'public_catalog', 'approval', 'excluded'];
export function asMcpCustomerLaneScope(value: string): McpCustomerLaneScope | undefined {
  return SCOPES.find((s) => s === value);
}

const isHealth = (v: unknown): v is McpServerHealth =>
  isObj(v) && isStr(v.name) && TRANSPORTS.some((t) => t === v.transport)
  && STATUSES.some((s) => s === v.status) && typeof v.toolCount === 'number'
  && CIRCUIT_STATES.some((c) => c === v.circuitState);

const isSummary = (v: unknown): v is SafeMcpConnectionSummary =>
  isObj(v) && isStr(v.id) && isStr(v.name) && TRANSPORTS.some((t) => t === v.transport)
  && isBool(v.enabled) && AUTH_MODES.some((m) => m === v.authMode) && isBool(v.hasSecrets)
  && Array.isArray(v.secretKeys) && isBool(v.hasOAuthTokens);

const isTool = (v: unknown): v is DiscoveredMcpTool =>
  isObj(v) && isStr(v.namespacedName) && isStr(v.serverName) && isStr(v.rawToolName) && isStr(v.description) && isBool(v.requiresHumanApproval);

const isOverride = (v: unknown): v is McpChatToolOverride =>
  isObj(v) && isStr(v.namespacedName) && FORCE_MODES.some((m) => m === v.mode);

const isPreset = (v: unknown): v is McpConnectorPreset =>
  isObj(v) && isStr(v.id) && isStr(v.nameAr) && isStr(v.nameEn) && Array.isArray(v.fields);

const isResource = (v: unknown): v is DiscoveredMcpResource =>
  isObj(v) && isStr(v.serverName) && isStr(v.uri) && isStr(v.name);

async function requestJson(url: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers,
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = isObj(payload) && isStr(payload.error) ? payload.error : undefined;
    throw new ApiError(code ?? `HTTP ${response.status}`, response.status, code);
  }
  return payload;
}

function decodeServerSaved(value: unknown): { summary: SafeMcpConnectionSummary; health: McpServerHealth } {
  if (!isObj(value) || !isSummary(value.summary) || !isHealth(value.health)) throw invalid();
  return { summary: value.summary, health: value.health };
}

export const externalMcpApi = {
  async getSnapshot(signal?: AbortSignal): Promise<ExternalMcpSnapshot> {
    const v = await requestJson('/api/mcp/external', { method: 'GET', signal });
    if (!isObj(v) || !Array.isArray(v.servers) || !v.servers.every(isHealth)
      || !Array.isArray(v.storedServers) || !v.storedServers.every(isSummary)
      || !Array.isArray(v.tools) || !v.tools.every(isTool)
      || !Array.isArray(v.resources) || !v.resources.every(isResource)
      || typeof v.presetsCount !== 'number') throw invalid();
    return { servers: v.servers, storedServers: v.storedServers, tools: v.tools, resources: v.resources, presetsCount: v.presetsCount };
  },
  async getPresets(signal?: AbortSignal): Promise<{ presets: McpConnectorPreset[] }> {
    const v = await requestJson('/api/mcp/external/presets', { method: 'GET', signal });
    if (!isObj(v) || !Array.isArray(v.presets) || !v.presets.every(isPreset)) throw invalid();
    return { presets: v.presets };
  },
  async testServer(payload: UpsertMcpServerPayload, signal?: AbortSignal): Promise<McpTestResult> {
    const v = await requestJson('/api/mcp/external/servers/test', {
      method: 'POST', body: JSON.stringify(payload), signal,
    });
    if (!isObj(v) || !isBool(v.ok) || !Array.isArray(v.tools) || !v.tools.every(isTool)
      || !Array.isArray(v.resources) || !v.resources.every(isResource)) throw invalid();
    return { ok: v.ok, tools: v.tools, resources: v.resources, error: isStr(v.error) ? v.error : undefined };
  },
  async createServer(payload: UpsertMcpServerPayload) {
    return decodeServerSaved(await requestJson('/api/mcp/external/servers', { method: 'POST', body: JSON.stringify(payload) }));
  },
  async updateServer(id: string, payload: UpsertMcpServerPayload) {
    return decodeServerSaved(await requestJson(`/api/mcp/external/servers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }));
  },
  async patchServer(id: string, patch: Partial<UpsertMcpServerPayload>) {
    return decodeServerSaved(await requestJson(`/api/mcp-servers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }));
  },
  async testExistingServer(id: string): Promise<McpTestResult & { toolNames: string[] }> {
    const v = await requestJson(`/api/mcp-servers/${encodeURIComponent(id)}/test`, { method: 'POST' });
    if (!isObj(v) || !isBool(v.ok) || !Array.isArray(v.tools) || !v.tools.every(isTool)
      || !Array.isArray(v.resources) || !v.resources.every(isResource)) throw invalid();
    const toolNames = Array.isArray(v.toolNames) ? v.toolNames.filter(isStr) : v.tools.map((t) => t.rawToolName);
    return { ok: v.ok, tools: v.tools, toolNames, resources: v.resources, error: isStr(v.error) ? v.error : undefined };
  },
  async importClaudeDesktopJson(mcpServersJson: string, approvalPolicy: McpApprovalPolicy = 'write_only'): Promise<{ imported: number }> {
    const v = await requestJson('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({ mcpServersJson, approvalPolicy }),
    });
    if (!isObj(v) || typeof v.imported !== 'number') throw invalid();
    return { imported: v.imported };
  },
  async deleteServer(id: string): Promise<{ ok: boolean }> {
    const v = await requestJson(`/api/mcp/external/servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!isObj(v) || !isBool(v.ok)) throw invalid();
    return { ok: v.ok };
  },
  async reconnectServer(id: string): Promise<{ ok: boolean; health: McpServerHealth }> {
    const v = await requestJson(`/api/mcp/external/servers/${encodeURIComponent(id)}/reconnect`, { method: 'POST' });
    if (!isObj(v) || !isBool(v.ok) || !isHealth(v.health)) throw invalid();
    return { ok: v.ok, health: v.health };
  },
  async disconnectServer(id: string): Promise<{ ok: boolean }> {
    const v = await requestJson(`/api/mcp/external/servers/${encodeURIComponent(id)}/disconnect`, { method: 'POST' });
    if (!isObj(v) || !isBool(v.ok)) throw invalid();
    return { ok: v.ok };
  },
  async refreshServer(id: string): Promise<{ ok: boolean }> {
    const v = await requestJson(`/api/mcp/external/servers/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
    if (!isObj(v) || !isBool(v.ok)) throw invalid();
    return { ok: v.ok };
  },
  async updateToolPolicy(serverId: string, toolName: string, policy: McpToolPolicyOverride): Promise<{ ok: boolean }> {
    const v = await requestJson(`/api/mcp/external/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}`, {
      method: 'PUT', body: JSON.stringify(policy),
    });
    if (!isObj(v) || !isBool(v.ok)) throw invalid();
    return { ok: v.ok };
  },
  async startOAuth(serverId: string): Promise<{ authorizeUrl: string }> {
    const v = await requestJson(`/api/mcp/external/servers/${encodeURIComponent(serverId)}/oauth/start`, { method: 'POST' });
    if (!isObj(v) || !isStr(v.authorizeUrl)) throw invalid();
    return { authorizeUrl: v.authorizeUrl };
  },
  async getChatTools(chatId: string, signal?: AbortSignal): Promise<{ chatId: string; overrides: McpChatToolOverride[]; availableTools: DiscoveredMcpTool[] }> {
    const v = await requestJson(`/api/chats/${encodeURIComponent(chatId)}/mcp-tools`, { method: 'GET', signal });
    if (!isObj(v) || !isStr(v.chatId) || !Array.isArray(v.overrides) || !v.overrides.every(isOverride)
      || !Array.isArray(v.availableTools) || !v.availableTools.every(isTool)) throw invalid();
    return { chatId: v.chatId, overrides: v.overrides, availableTools: v.availableTools };
  },
  async setChatTools(chatId: string, forcedTools: McpChatToolOverride[]): Promise<{ chatId: string; overrides: McpChatToolOverride[] }> {
    const v = await requestJson(`/api/chats/${encodeURIComponent(chatId)}/mcp-tools`, {
      method: 'PUT', body: JSON.stringify({ forcedTools }),
    });
    if (!isObj(v) || !isStr(v.chatId) || !Array.isArray(v.overrides) || !v.overrides.every(isOverride)) throw invalid();
    return { chatId: v.chatId, overrides: v.overrides };
  },
  /** One entry, applied to the stored list on the server, so a stale panel never restores a used override. */
  async updateChatTool(
    chatId: string, update: { upsert: McpChatToolOverride } | { remove: string },
  ): Promise<{ chatId: string; overrides: McpChatToolOverride[] }> {
    const v = await requestJson(`/api/chats/${encodeURIComponent(chatId)}/mcp-tools`, {
      method: 'PATCH', body: JSON.stringify(update),
    });
    if (!isObj(v) || !isStr(v.chatId) || !Array.isArray(v.overrides) || !v.overrides.every(isOverride)) throw invalid();
    return { chatId: v.chatId, overrides: v.overrides };
  },
  async runChatTool(chatId: string, namespacedName: string, args: Record<string, unknown>): Promise<McpRunResult> {
    const v = await requestJson(`/api/chats/${encodeURIComponent(chatId)}/mcp-tools/run`, {
      method: 'POST', body: JSON.stringify({ namespacedName, args }),
    });
    if (!isObj(v) || !isBool(v.ok) || typeof v.durationMs !== 'number') throw invalid();
    return {
      ok: v.ok,
      content: v.content,
      error: isStr(v.error) ? v.error : undefined,
      durationMs: v.durationMs,
      truncated: isBool(v.truncated) ? v.truncated : undefined,
    };
  },
};
