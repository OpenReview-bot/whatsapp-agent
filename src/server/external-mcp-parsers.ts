/**
 * Request body parsing and merging helpers for external MCP & `/api/mcp-servers` routes.
 */
import type { Context } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import {
  isServerConfig,
  isToolPolicy,
  type McpApprovalPolicy,
  type McpAuthMode,
  type McpChatToolOverride,
  type McpServerConfig,
  type McpTransportType,
} from '../mcp/mcp-client-types';
import type { McpConnectionSecrets, StoredMcpConnection, UpsertMcpConnectionInput } from '../mcp/mcp-connection-store';
import { findConnectorPreset } from '../mcp/connector-catalog';
import { mergeConnectionSecrets } from '../mcp/mcp-store-helpers';
import { isRecord, isStringRecord } from '../mcp/records';

const MAX_BODY_BYTES = 32_768;

const TRANSPORT_LIST: readonly McpTransportType[] = ['stdio', 'sse', 'streamable-http', 'http', 'builtin'];
const AUTH_MODE_LIST: readonly McpAuthMode[] = ['none', 'headers', 'bearer', 'oauth2'];
const APPROVAL_POLICY_LIST: readonly McpApprovalPolicy[] = ['always_ask', 'write_only', 'auto_approve'];

export async function readBoundedJson(c: Context): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  try {
    const raw = await readRequestBodyTextWithCap(c.req.raw, MAX_BODY_BYTES);
    if (!raw.trim()) return { ok: false, response: c.json({ error: 'Request body is required' }, 400) };
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch (err) {
    if (err instanceof MediaTooLargeError) {
      return { ok: false, response: c.json({ error: 'Request body exceeds 32 KB limit' }, 413) };
    }
    return { ok: false, response: c.json({ error: 'Invalid JSON body' }, 400) };
  }
}

export function parseSecrets(raw: unknown): McpConnectionSecrets | undefined {
  if (!isRecord(raw)) return undefined;
  const secrets: McpConnectionSecrets = {};
  if (typeof raw.bearerToken === 'string') secrets.bearerToken = raw.bearerToken;
  if (isStringRecord(raw.headers)) secrets.headers = raw.headers;
  if (isStringRecord(raw.env)) secrets.env = raw.env;
  if (isStringRecord(raw.connectorConfig)) secrets.connectorConfig = raw.connectorConfig;
  return secrets;
}

export function parseApprovalPolicy(raw: unknown): McpApprovalPolicy | undefined {
  return typeof raw === 'string' ? APPROVAL_POLICY_LIST.find((p) => p === raw) : undefined;
}

export function parseUpsertInput(data: unknown, forcedId?: string): UpsertMcpConnectionInput | { error: string } {
  if (!isRecord(data)) return { error: 'Payload must be a JSON object' };
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || name.length > 80) return { error: 'name is required (1-80 chars)' };
  const transportRaw = typeof data.transport === 'string' ? data.transport : '';
  const transport = TRANSPORT_LIST.find((t) => t === transportRaw);
  if (!transport) return { error: 'transport must be streamable-http, sse, http, stdio, or builtin' };
  const authModeRaw = typeof data.authMode === 'string' ? data.authMode : 'none';
  const authMode = AUTH_MODE_LIST.find((m) => m === authModeRaw) ?? 'none';
  const approvalPolicy = parseApprovalPolicy(data.approvalPolicy) ?? 'write_only';

  const args = Array.isArray(data.args) && data.args.every((a) => typeof a === 'string') ? data.args : undefined;
  const toolPolicies: NonNullable<UpsertMcpConnectionInput['toolPolicies']> = {};
  if (isRecord(data.toolPolicies)) {
    for (const [key, val] of Object.entries(data.toolPolicies)) {
      if (isToolPolicy(val)) toolPolicies[key] = val;
    }
  }

  const input: UpsertMcpConnectionInput = {
    name,
    presetId: typeof data.presetId === 'string' && data.presetId.trim() ? data.presetId.trim() : undefined,
    transport,
    enabled: typeof data.enabled === 'boolean' ? data.enabled : true,
    brandId: typeof data.brandId === 'string' && data.brandId.trim() ? data.brandId.trim() : undefined,
    url: typeof data.url === 'string' && data.url.trim() ? data.url.trim() : undefined,
    command: typeof data.command === 'string' && data.command.trim() ? data.command.trim() : undefined,
    args,
    cwd: typeof data.cwd === 'string' && data.cwd.trim() ? data.cwd.trim() : undefined,
    authMode,
    approvalPolicy,
    defaultRisk: data.defaultRisk === 'readOnly' ? 'readOnly' : 'mutating',
    timeoutMs: typeof data.timeoutMs === 'number' && Number.isFinite(data.timeoutMs) ? Math.min(60_000, Math.max(1_000, Math.floor(data.timeoutMs))) : undefined,
    connectTimeoutMs: typeof data.connectTimeoutMs === 'number' && Number.isFinite(data.connectTimeoutMs) ? Math.min(30_000, Math.max(1_000, Math.floor(data.connectTimeoutMs))) : undefined,
    secrets: parseSecrets(data.secrets),
    replaceSecrets: data.replaceSecrets === true,
  };
  if (forcedId) input.id = forcedId;
  else if (typeof data.id === 'string' && data.id.trim()) input.id = data.id.trim();
  if (Object.keys(toolPolicies).length > 0) input.toolPolicies = toolPolicies;
  return input;
}

/**
 * A new connection created from a preset starts with that preset's tool policies, as the Dashboard
 * dialog does, so a connection made through the API keeps the preset's customer-lane exclusions.
 * An explicit `toolPolicies` map, or an `id` that updates a saved connection, is left as sent.
 */
export function withPresetToolDefaults(input: UpsertMcpConnectionInput): UpsertMcpConnectionInput {
  if (input.id || input.toolPolicies) return input;
  const defaults = findConnectorPreset(input.presetId)?.defaultToolPolicies;
  if (!defaults) return input;
  return { ...input, toolPolicies: structuredClone(defaults) };
}

export function mergePatchInput(existing: StoredMcpConnection, patch: unknown): UpsertMcpConnectionInput | { error: string } {
  if (!isRecord(patch)) return { error: 'Patch payload must be a JSON object' };
  const nextTransport = typeof patch.transport === 'string'
    ? TRANSPORT_LIST.find((t) => t === patch.transport)
    : existing.transport;
  if (!nextTransport) return { error: 'Invalid transport' };
  const nextAuth = typeof patch.authMode === 'string'
    ? AUTH_MODE_LIST.find((m) => m === patch.authMode)
    : existing.authMode;
  if (!nextAuth) return { error: 'Invalid authMode' };
  const nextApproval = patch.approvalPolicy !== undefined
    ? parseApprovalPolicy(patch.approvalPolicy)
    : existing.approvalPolicy;
  if (!nextApproval) return { error: 'approvalPolicy must be always_ask, write_only, or auto_approve' };
  const toolPolicies = patch.toolPolicies === undefined ? undefined : parseToolPolicyMap(patch.toolPolicies);
  if (toolPolicies && 'error' in toolPolicies) return toolPolicies;

  return {
    id: existing.id,
    name: typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : existing.name,
    presetId: typeof patch.presetId === 'string' ? (patch.presetId.trim() || undefined) : existing.presetId,
    transport: nextTransport,
    // Omitted means "keep": the store keeps the saved flag, never the temporary false it reports
    // while the credentials cannot be decrypted.
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : undefined,
    brandId: typeof patch.brandId === 'string' ? (patch.brandId.trim() || undefined) : existing.brandId,
    url: typeof patch.url === 'string' ? (patch.url.trim() || undefined) : existing.url,
    command: typeof patch.command === 'string' ? (patch.command.trim() || undefined) : existing.command,
    args: Array.isArray(patch.args) && patch.args.every((a) => typeof a === 'string') ? patch.args : existing.args,
    cwd: typeof patch.cwd === 'string' ? (patch.cwd.trim() || undefined) : existing.cwd,
    authMode: nextAuth,
    approvalPolicy: nextApproval,
    defaultRisk: patch.defaultRisk === 'readOnly' ? 'readOnly' : patch.defaultRisk === 'mutating' ? 'mutating' : existing.defaultRisk,
    timeoutMs: typeof patch.timeoutMs === 'number' && Number.isFinite(patch.timeoutMs) ? Math.min(60_000, Math.max(1_000, Math.floor(patch.timeoutMs))) : existing.timeoutMs,
    connectTimeoutMs: typeof patch.connectTimeoutMs === 'number' && Number.isFinite(patch.connectTimeoutMs) ? Math.min(30_000, Math.max(1_000, Math.floor(patch.connectTimeoutMs))) : existing.connectTimeoutMs,
    secrets: parseSecrets(patch.secrets),
    replaceSecrets: patch.replaceSecrets === true,
    toolPolicies: toolPolicies?.policies,
  };
}

/** A PATCH replaces the whole per-tool map, so one bad entry fails the request instead of being dropped. */
function parseToolPolicyMap(value: unknown): { policies: NonNullable<UpsertMcpConnectionInput['toolPolicies']> } | { error: string } {
  if (!isRecord(value)) return { error: 'toolPolicies must be an object of per-tool policies' };
  const policies: NonNullable<UpsertMcpConnectionInput['toolPolicies']> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!isToolPolicy(val)) return { error: `Invalid toolPolicies entry for '${key}'` };
    policies[key] = val;
  }
  return { policies };
}

/**
 * The configuration to test. Editing a saved connection leaves its credentials blank in the form,
 * so a test that names a saved connection merges those credentials under the draft, the way a
 * save would.
 */
function sameEndpoint(saved: StoredMcpConnection, draft: UpsertMcpConnectionInput): boolean {
  if (saved.transport !== draft.transport) return false;
  if (draft.transport === 'stdio') return saved.command === draft.command;
  return Boolean(saved.url) && saved.url === draft.url;
}

export function buildTestConfig(
  data: unknown,
  findSaved?: (id: string) => StoredMcpConnection | undefined,
): McpServerConfig | { error: string } {
  const draft = parseUpsertInput(data);
  if ('error' in draft) return draft;
  const found = draft.id ? findSaved?.(draft.id) : undefined;
  // Saved credentials go only to the saved endpoint; a draft that points elsewhere tests with what
  // was typed, so a changed URL can never receive the stored token.
  const saved = found && sameEndpoint(found, draft) ? found : undefined;
  const parsed: UpsertMcpConnectionInput = saved
    ? { ...draft, secrets: mergeConnectionSecrets(saved.secrets, draft.secrets, draft.replaceSecrets) }
    : draft;
  const headers: Record<string, string> = parsed.secrets?.headers ? { ...parsed.secrets.headers } : {};
  if (parsed.authMode === 'bearer' && parsed.secrets?.bearerToken) {
    headers.Authorization = `Bearer ${parsed.secrets.bearerToken}`;
  }
  const candidate: McpServerConfig = {
    name: parsed.name,
    presetId: parsed.presetId,
    transport: parsed.transport,
    authMode: parsed.authMode,
    approvalPolicy: parsed.approvalPolicy,
    url: parsed.url,
    command: parsed.command,
    args: parsed.args,
    cwd: parsed.cwd,
    env: parsed.secrets?.env,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    connectorConfig: parsed.secrets?.connectorConfig,
    timeoutMs: parsed.timeoutMs,
    connectTimeoutMs: parsed.connectTimeoutMs,
    defaultRisk: parsed.defaultRisk,
    tools: parsed.toolPolicies,
  };
  if (!isServerConfig(candidate)) return { error: 'Invalid MCP server configuration' };
  return candidate;
}

/** `{ upsert: { namespacedName, mode, note? } }` or `{ remove: namespacedName }`, never both. */
export function parseChatToolUpdate(data: unknown): { upsert?: McpChatToolOverride; remove?: string } | { error: string } {
  if (!isRecord(data)) return { error: 'Update payload must be a JSON object' };
  if (typeof data.remove === 'string' && data.remove.trim() && data.upsert === undefined) return { remove: data.remove.trim() };
  const item = data.upsert;
  if (
    data.remove === undefined && isRecord(item) && typeof item.namespacedName === 'string' && item.namespacedName.trim()
    && (item.mode === 'once' || item.mode === 'always' || item.mode === 'prefer')
  ) {
    const upsert: McpChatToolOverride = { namespacedName: item.namespacedName.trim(), mode: item.mode };
    if (typeof item.note === 'string' && item.note.trim()) upsert.note = item.note.trim().slice(0, 300);
    return { upsert };
  }
  return { error: 'Send either upsert with namespacedName and mode, or remove with a tool name' };
}

export function oauthCallbackHtml(ok: boolean, detail: string): string {
  const title = ok ? 'MCP Connected' : 'MCP Authorization Failed';
  const color = ok ? '#0f766e' : '#b91c1c';
  const safeDetail = detail
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:460px;margin:64px auto;padding:24px;color:#111;line-height:1.5}
h1{color:${color};font-size:20px;margin:0 0 8px}p{margin:0 0 16px;font-size:14px;color:#374151}
a{display:inline-block;padding:8px 14px;border-radius:8px;background:#111827;color:#fff;text-decoration:none;font-size:13px}</style>
</head><body><h1>${title}</h1><p>${safeDetail}</p><a href="/integrations">Back to Integrations</a></body></html>`;
}
