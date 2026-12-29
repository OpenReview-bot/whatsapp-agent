/**
 * Parses standard Claude Desktop `mcpServers` JSON configurations into
 * `UpsertMcpConnectionInput` records so the owner can paste existing MCP
 * configs in one step.
 */
import type { McpApprovalPolicy, McpTransportType } from './mcp-client-types';
import type { UpsertMcpConnectionInput } from './mcp-connection-store';
import { isRecord, isStringRecord } from './records';

const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function sanitizeSlug(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[_-]+/, '').slice(0, 80);
  if (!cleaned || !SAFE_SLUG_RE.test(cleaned)) {
    throw new Error(`Invalid MCP server name '${raw.slice(0, 40)}'`);
  }
  return cleaned;
}

function parseEntry(
  name: string,
  entry: unknown,
  approvalPolicy: McpApprovalPolicy,
): UpsertMcpConnectionInput {
  if (!isRecord(entry)) {
    throw new Error(`MCP server entry '${name}' must be an object`);
  }
  const slug = sanitizeSlug(name);
  const url = typeof entry.url === 'string' && entry.url.trim() ? entry.url.trim() : undefined;
  const command = typeof entry.command === 'string' && entry.command.trim() ? entry.command.trim() : undefined;

  if (command) {
    const args = Array.isArray(entry.args) && entry.args.every((a) => typeof a === 'string')
      ? entry.args
      : undefined;
    const env = isStringRecord(entry.env) ? entry.env : undefined;
    const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : undefined;
    return {
      name: slug,
      presetId: 'custom-stdio',
      transport: 'stdio',
      authMode: 'none',
      approvalPolicy,
      defaultRisk: 'mutating',
      enabled: entry.enabled !== false,
      command,
      args,
      cwd,
      ...(env ? { secrets: { env } } : {}),
    };
  }

  if (url) {
    const transportRaw = typeof entry.transport === 'string'
      ? entry.transport
      : typeof entry.type === 'string'
        ? entry.type
        : 'streamable-http';
    const transport: McpTransportType = transportRaw === 'sse'
      ? 'sse'
      : transportRaw === 'http'
        ? 'http'
        : 'streamable-http';
    const headers = isStringRecord(entry.headers) ? entry.headers : undefined;
    return {
      name: slug,
      presetId: 'custom-http',
      transport,
      authMode: headers && Object.keys(headers).length > 0 ? 'headers' : 'none',
      approvalPolicy,
      defaultRisk: 'mutating',
      enabled: entry.enabled !== false,
      url,
      ...(headers ? { secrets: { headers } } : {}),
    };
  }

  throw new Error(`MCP server entry '${name}' must define either 'url' or 'command'`);
}

export function parseClaudeDesktopMcpJson(
  rawJson: string | Record<string, unknown>,
  approvalPolicy: McpApprovalPolicy = 'write_only',
): UpsertMcpConnectionInput[] {
  let parsed: unknown;
  if (typeof rawJson === 'string') {
    if (!rawJson.trim()) throw new Error('mcpServers JSON cannot be empty');
    try {
      parsed = JSON.parse(rawJson) as unknown;
    } catch {
      throw new Error('Invalid JSON syntax in mcpServers payload');
    }
  } else {
    parsed = rawJson;
  }

  if (!isRecord(parsed)) {
    throw new Error('mcpServers JSON must be an object');
  }

  const container = isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
  const entries = Object.entries(container);
  if (entries.length === 0) {
    throw new Error('No MCP servers found in JSON payload');
  }
  if (entries.length > 25) {
    throw new Error('At most 25 MCP servers can be imported at once');
  }

  const inputs = entries.map(([name, entry]) => parseEntry(name, entry, approvalPolicy));
  // The store finds a connection by name, so two names that normalize alike would save as one.
  const seen = new Map<string, string>();
  inputs.forEach((input, index) => {
    const original = entries[index]?.[0] ?? input.name;
    const earlier = seen.get(input.name);
    if (earlier !== undefined) {
      throw new Error(`MCP servers '${earlier}' and '${original}' both import as '${input.name}'; rename one`);
    }
    seen.set(input.name, original);
  });
  return inputs;
}
