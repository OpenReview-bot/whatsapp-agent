/**
 * Pure parsing, secret masking, and config merging helpers for `McpConnectionStore`.
 */
import {
  isToolPolicy,
  type McpApprovalPolicy,
  type McpAuthMode,
  type McpToolPolicyOverride,
  type McpTransportType,
} from './mcp-client-types';
import { isRecord, isStringRecord } from './records';

export const SECRET_MASK = '••••••••';

const NON_SECRET_CONNECTOR_KEYS = new Set([
  'storeDomain',
  'storeUrl',
  'region',
  'marketplaceId',
  'storeId',
]);

export interface McpConnectionSecrets {
  headers?: Record<string, string>;
  env?: Record<string, string>;
  bearerToken?: string;
  connectorConfig?: Record<string, string>;
}

export interface MaskedMcpConfig {
  url?: string;
  command?: string;
  args?: string[];
  bearerToken?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  connectorConfig?: Record<string, string>;
}

export function parseJsonUnknown(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function pruneStringRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k.trim() && typeof v === 'string' && v.trim()) out[k.trim()] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseSecretsRecord(raw: unknown): McpConnectionSecrets {
  if (!isRecord(raw)) return {};
  const out: McpConnectionSecrets = {};
  if (typeof raw.bearerToken === 'string') out.bearerToken = raw.bearerToken;
  if (isStringRecord(raw.headers)) out.headers = raw.headers;
  if (isStringRecord(raw.env)) out.env = raw.env;
  if (isStringRecord(raw.connectorConfig)) out.connectorConfig = raw.connectorConfig;
  return out;
}

export function parseToolPoliciesRecord(raw: unknown): Record<string, McpToolPolicyOverride> {
  if (!isRecord(raw)) return {};
  const out: Record<string, McpToolPolicyOverride> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isToolPolicy(v)) out[k] = v;
  }
  return out;
}

export function collectSecretKeys(secrets: McpConnectionSecrets): string[] {
  const keys = new Set<string>();
  if (secrets.bearerToken) keys.add('bearerToken');
  for (const k of Object.keys(secrets.headers ?? {})) keys.add(`header:${k}`);
  for (const k of Object.keys(secrets.env ?? {})) keys.add(`env:${k}`);
  for (const k of Object.keys(secrets.connectorConfig ?? {})) keys.add(`config:${k}`);
  return [...keys];
}

export function normalizeTransport(value: string): McpTransportType {
  if (value === 'stdio' || value === 'sse' || value === 'streamable-http' || value === 'http' || value === 'builtin') {
    return value;
  }
  return 'streamable-http';
}

export function normalizeAuthMode(value: string): McpAuthMode {
  if (value === 'none' || value === 'headers' || value === 'bearer' || value === 'oauth2') {
    return value;
  }
  return 'none';
}

export function normalizeApprovalPolicy(value: string | null | undefined): McpApprovalPolicy {
  if (value === 'always_ask' || value === 'write_only' || value === 'auto_approve') {
    return value;
  }
  return 'write_only';
}

export function mergeConnectionSecrets(
  existing: McpConnectionSecrets | undefined,
  incoming: McpConnectionSecrets | undefined,
  replaceSecrets: boolean | undefined,
): McpConnectionSecrets {
  const merged: McpConnectionSecrets = {};
  if (replaceSecrets) {
    if (incoming?.bearerToken !== undefined) merged.bearerToken = incoming.bearerToken;
    if (incoming?.headers) merged.headers = { ...incoming.headers };
    if (incoming?.env) merged.env = { ...incoming.env };
    if (incoming?.connectorConfig) merged.connectorConfig = { ...incoming.connectorConfig };
  } else {
    const bearer = incoming?.bearerToken !== undefined ? incoming.bearerToken : existing?.bearerToken;
    if (bearer) merged.bearerToken = bearer;
    if (existing?.headers || incoming?.headers) {
      merged.headers = Object.assign({}, existing?.headers, incoming?.headers);
    }
    if (existing?.env || incoming?.env) {
      merged.env = Object.assign({}, existing?.env, incoming?.env);
    }
    if (existing?.connectorConfig || incoming?.connectorConfig) {
      merged.connectorConfig = Object.assign({}, existing?.connectorConfig, incoming?.connectorConfig);
    }
  }
  const finalSecrets: McpConnectionSecrets = {};
  if (merged.bearerToken?.trim()) finalSecrets.bearerToken = merged.bearerToken.trim();
  const headers = pruneStringRecord(merged.headers);
  const env = pruneStringRecord(merged.env);
  const cfg = pruneStringRecord(merged.connectorConfig);
  if (headers) finalSecrets.headers = headers;
  if (env) finalSecrets.env = env;
  if (cfg) finalSecrets.connectorConfig = cfg;
  return finalSecrets;
}

function maskRecord(rec?: Record<string, string>, preserveKeys?: ReadonlySet<string>): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = preserveKeys?.has(k) ? v : SECRET_MASK;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildMaskedConfig(input: {
  url?: string;
  command?: string;
  args?: string[];
  secrets: McpConnectionSecrets;
}): MaskedMcpConfig {
  const masked: MaskedMcpConfig = {};
  if (input.url) masked.url = input.url;
  if (input.command) masked.command = input.command;
  if (input.args?.length) masked.args = input.args;
  if (input.secrets.bearerToken) masked.bearerToken = SECRET_MASK;
  const headers = maskRecord(input.secrets.headers);
  if (headers) masked.headers = headers;
  const env = maskRecord(input.secrets.env);
  if (env) masked.env = env;
  const cfg = maskRecord(input.secrets.connectorConfig, NON_SECRET_CONNECTOR_KEYS);
  if (cfg) masked.connectorConfig = cfg;
  return masked;
}
