import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CircuitBreaker } from '../funnel/circuit-breaker';
import { describeError, logEvent, redactSensitiveText } from '../observability/safe-log';
import {
  checkOutboundUrl,
  checkOutboundUrlDeliverable,
  discardBody,
  pinnedSender,
  reportSsrfBlock,
  type DnsLookup,
  type GuardedSender,
  type SsrfBlockReason
} from '../security/ssrf-guard';
import { buildSpawnEnv } from '../spawn-env';
import { isRecord, isStringRecord } from './records';

const MCP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [name, value] of new Headers(headers).entries()) out[name] = value;
  return out;
}

async function bodyToString(body: BodyInit | null | undefined): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  // MCP JSON-RPC bodies are JSON text; anything else is refused rather
  // than silently mangled on the pinned transport.
  throw new TypeError('MCP guarded fetch supports text request bodies only');
}

function toReadableStream(body: AsyncIterable<Uint8Array> | null): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const iterator = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    async cancel() {
      await iterator.return?.().catch(() => undefined);
    }
  });
}

/**
 * The pinned sender hands back the raw wire bytes, so a compressed body must be decoded here
 * before the SDK parses JSON or SSE from it (fetch used to do this). Only the single codings
 * fetch itself decodes are accepted; anything else fails closed instead of reaching the parser
 * as opaque bytes. Cancelling the decoded stream also tears down the source body.
 */
function decodeContentEncoding(
  body: AsyncIterable<Uint8Array> | null,
  contentEncoding: string | null | undefined,
): AsyncIterable<Uint8Array> | null {
  const coding = (contentEncoding ?? '').trim().toLowerCase();
  if (!body || coding === '' || coding === 'identity') return body;
  const factory = coding === 'gzip' || coding === 'x-gzip' ? createGunzip
    : coding === 'deflate' ? createInflate
    : coding === 'br' ? createBrotliDecompress
    : null;
  if (!factory) throw new TypeError(`MCP endpoint used an unsupported Content-Encoding: ${coding.slice(0, 40)}`);
  const source = Readable.from(body, { objectMode: false });
  const decoder = factory();
  source.on('error', (err) => decoder.destroy(err));
  decoder.on('close', () => source.destroy());
  source.pipe(decoder);
  return decoder;
}

const DECODED_HEADERS_DROPPED = new Set(['content-encoding', 'content-length']);

function hostOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export interface McpGuardedFetchOptions {
  dnsLookupImpl?: DnsLookup;
  senderImpl?: GuardedSender;
  logSink?: (line: string) => void;
}

/**
 * Fetch for MCP HTTP/SSE transports under the SSRF guard (#222). MCP
 * server URLs are operator configuration and local servers are
 * legitimate, so the guard runs in metadata-only mode: private and
 * loopback destinations stay allowed, cloud-metadata and link-local
 * destinations never are. Every request — including the message
 * endpoint an SSE server hands back — is re-validated (literal + DNS
 * deliverability) and connected only to guard-validated addresses
 * (pinning parity with guardedFetch surfaces). Redirects are refused
 * so JSON-RPC traffic and its auth headers cannot bounce.
 */
export function createMcpGuardedFetch(options: McpGuardedFetchOptions = {}): typeof fetch {
  const sender = options.senderImpl ?? pinnedSender;
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = headersToRecord(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = await bodyToString(init?.body ?? (input instanceof Request ? await input.clone().text() : undefined));
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? new AbortController().signal;

    const deliverable = await checkOutboundUrlDeliverable(url, {
      blockMode: 'metadata-only',
      allowHttp: true,
      lookupImpl: options.dnsLookupImpl
    });
    if (!deliverable.ok) {
      reportSsrfBlock('mcp-client', deliverable.reason, hostOfUrl(url), options.logSink);
      throw new Error(`MCP endpoint blocked by SSRF guard: ${deliverable.message}`);
    }

    const response = await sender({
      url: deliverable.url,
      addresses: deliverable.addresses,
      host: deliverable.host,
      isIpLiteral: deliverable.isIpLiteral,
      method,
      headers,
      body,
      signal
    });

    if (MCP_REDIRECT_STATUSES.has(response.status) && response.headers.get('location')) {
      await discardBody(response.body);
      throw new TypeError('MCP endpoint attempted a redirect, which is not allowed');
    }

    const nullBody = NULL_BODY_STATUSES.has(response.status);
    if (nullBody) await discardBody(response.body);
    const contentEncoding = response.headers.get('content-encoding');
    let decoded: AsyncIterable<Uint8Array> | null = null;
    if (!nullBody) {
      try {
        decoded = decodeContentEncoding(response.body, contentEncoding);
      } catch (err) {
        await discardBody(response.body);
        throw err;
      }
    }
    const encoded = !nullBody && decoded !== response.body;
    return new Response(nullBody ? null : toReadableStream(decoded), {
      status: response.status,
      statusText: response.statusText ?? '',
      headers: response.headerEntries
        ? response.headerEntries
          .filter(([name]) => !encoded || !DECODED_HEADERS_DROPPED.has(name.toLowerCase()))
          .map(([name, value]): [string, string] => [name, value])
        : undefined
    });
  };
  return guarded;
}

const MCP_URL_REASON_MESSAGES: Partial<Record<SsrfBlockReason, string>> = {
  invalid_url: 'is not a valid URL',
  scheme_not_allowed: 'must use http(s)',
  credentials_not_allowed: 'must not contain credentials',
  metadata_literal: 'must not target cloud metadata or link-local addresses'
};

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

const DEFAULT_CONFIG_PATH = './config/mcp-clients.json';
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
/** Smallest cap that still fits the truncation marker plus some content. */
const MIN_TOOL_OUTPUT_MAX_BYTES = 1_024;
const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 65_536;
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

// --- Tool output cap (#222) -------------------------------------------
// External tool output flows into model context; an unbounded payload
// is a context-exhaustion and injection surface. The cap applies to
// the serialized content. Text blocks truncate at a UTF-8-safe
// boundary; non-text blocks (base64 media) are omitted whole, never
// partially emitted; a marker block states what was cut.

function serializedBytes(value: unknown): number {
  const serialized = JSON.stringify(value) ?? '';
  return Buffer.byteLength(serialized);
}

function truncateTextToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  let decoded = new TextDecoder().decode(encoded.subarray(0, maxBytes));
  // A mid-codepoint cut decodes with a replacement char; drop trailing
  // chars until the re-encoded size fits (bounded, a few iterations).
  while (decoded.length > 0 && Buffer.byteLength(decoded) > maxBytes) {
    decoded = decoded.slice(0, -1);
  }
  return decoded;
}

interface CappedContent {
  content: unknown;
  truncated: boolean;
  outputBytes: number;
}

function capToolContent(content: unknown, maxBytes: number): CappedContent {
  const outputBytes = serializedBytes(content);
  if (outputBytes <= maxBytes) return { content, truncated: false, outputBytes };

  const marker = (shownBytes: number, omittedBlocks: number) => ({
    type: 'text',
    text: `[MCP tool output truncated: showing ${shownBytes} of ${outputBytes} bytes; ${omittedBlocks} content block(s) omitted]`
  });
  // Reserve room for the marker block plus array punctuation.
  const markerReserve = serializedBytes(marker(outputBytes, 999)) + 2;
  const budget = Math.max(2, maxBytes - markerReserve);

  const blocks: unknown[] = Array.isArray(content) ? content : [{ type: 'text', text: JSON.stringify(content) ?? '' }];
  const capped: unknown[] = [];
  let usedBytes = 2; // "[]"
  let omittedBlocks = 0;
  for (const block of blocks) {
    const blockBytes = serializedBytes(block) + 1; // comma
    if (usedBytes + blockBytes <= budget) {
      capped.push(block);
      usedBytes += blockBytes;
      continue;
    }
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      const overhead = serializedBytes({ ...block, text: '' }) + 1;
      const textBudget = budget - usedBytes - overhead;
      if (textBudget > 0) {
        const truncatedBlock = { ...block, text: truncateTextToBytes(block.text, textBudget) };
        capped.push(truncatedBlock);
        usedBytes += serializedBytes(truncatedBlock) + 1;
        continue;
      }
    }
    omittedBlocks += 1;
  }

  capped.push(marker(usedBytes, omittedBlocks));
  // Digit growth in the marker can still push past the cap; shrink the
  // last text block (or drop blocks) until the serialized form fits.
  while (serializedBytes(capped) > maxBytes && capped.length > 1) {
    const lastTextIndex = capped.findLastIndex((b, i) => i < capped.length - 1 && isRecord(b) && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0);
    if (lastTextIndex === -1) {
      capped.splice(capped.length - 2, 1);
      omittedBlocks += 1;
      capped[capped.length - 1] = marker(usedBytes, omittedBlocks);
      continue;
    }
    const block = capped[lastTextIndex];
    if (!isRecord(block) || typeof block.text !== 'string') continue;
    const excess = serializedBytes(capped) - maxBytes;
    const shrunk = truncateTextToBytes(block.text, Math.max(0, Buffer.byteLength(block.text) - excess - 8));
    capped[lastTextIndex] = { ...block, text: shrunk };
  }
  return { content: capped, truncated: true, outputBytes };
}

/** The capped result minus `content`, which the call result already carries at the top level. */
function withoutContent(rawResult: unknown): unknown {
  if (!isRecord(rawResult)) return rawResult;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawResult)) if (key !== 'content') rest[key] = value;
  return rest;
}

/** Result keys the agent reads; everything else (`_meta`, extension fields) is optional. */
const RESULT_CORE_KEYS = new Set(['content', 'structuredContent', 'isError']);

function capToolResult(rawResult: unknown, maxBytes: number): { content: unknown; rawResult: unknown; truncated: boolean; outputBytes: number } {
  const rawContent = isRecord(rawResult) ? (rawResult.content ?? rawResult) : rawResult;
  const capped = capToolContent(rawContent, maxBytes);
  if (!isRecord(rawResult)) {
    return { content: capped.content, rawResult: capped.truncated ? capped.content : rawResult, truncated: capped.truncated, outputBytes: capped.outputBytes };
  }
  const outputBytes = serializedBytes(rawResult);
  let truncated = capped.truncated;
  let content = capped.content;
  let nextRaw: Record<string, unknown> = { ...rawResult, content };
  if (rawResult.structuredContent !== undefined && serializedBytes(rawResult.structuredContent) > maxBytes) {
    nextRaw.structuredContent = {
      truncated: true,
      note: 'structuredContent exceeded the MCP tool output cap and was omitted',
      outputBytes: serializedBytes(rawResult.structuredContent)
    };
    truncated = true;
  }
  // The bound covers the whole returned result, not only `content`: oversized `_meta` or
  // extension fields would otherwise ride along uncapped.
  if (serializedBytes(nextRaw) > maxBytes) {
    const dropped = Object.keys(nextRaw).filter((key) => !RESULT_CORE_KEYS.has(key));
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(nextRaw)) if (RESULT_CORE_KEYS.has(key)) kept[key] = value;
    if (dropped.length > 0) {
      kept['_meta'] = { truncated: true, note: 'result metadata exceeded the MCP tool output cap and was omitted' };
    }
    const alreadyNoted = isRecord(kept.structuredContent) && kept.structuredContent.truncated === true;
    if (serializedBytes(kept) > maxBytes && kept.structuredContent !== undefined && !alreadyNoted) {
      kept.structuredContent = { truncated: true, note: 'structuredContent was omitted to fit the MCP tool output cap' };
    }
    const envelopeBytes = serializedBytes({ ...kept, content: [] });
    if (serializedBytes(kept) > maxBytes) {
      content = capToolContent(rawContent, Math.max(MIN_TOOL_OUTPUT_MAX_BYTES / 2, maxBytes - envelopeBytes)).content;
      kept.content = content;
    }
    nextRaw = kept;
    truncated = true;
  }
  return { content, rawResult: nextRaw, truncated, outputBytes: truncated ? Math.max(outputBytes, capped.outputBytes) : capped.outputBytes };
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
  private readonly dnsLookupImpl?: DnsLookup;
  private readonly guardedFetch: typeof fetch;
  private readonly toolOutputMaxBytes: number;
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
    this.dnsLookupImpl = options.dnsLookupImpl;
    this.guardedFetch = createMcpGuardedFetch({ dnsLookupImpl: options.dnsLookupImpl, senderImpl: options.senderImpl });
    const envCap = Number(this.env.MCP_TOOL_OUTPUT_MAX_BYTES);
    const requestedCap = options.toolOutputMaxBytes ?? (Number.isInteger(envCap) && envCap > 0 ? envCap : DEFAULT_TOOL_OUTPUT_MAX_BYTES);
    // Below the floor the truncation marker alone would not fit, so the cap could not hold.
    this.toolOutputMaxBytes = Math.max(MIN_TOOL_OUTPUT_MAX_BYTES, requestedCap);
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
    // #222: MCP server URLs are operator configuration and local servers
    // are legitimate, so the SSRF guard runs metadata-only — private and
    // loopback destinations stay allowed, cloud-metadata and link-local
    // destinations never are. The DNS deliverability stage runs in
    // initialize() before connect and again per request in the guarded
    // fetch.
    const urlCheck = checkOutboundUrl(server.url, { blockMode: 'metadata-only', allowHttp: true });
    if (!urlCheck.ok) {
      throw new Error(`MCP server '${server.name}' URL ${MCP_URL_REASON_MESSAGES[urlCheck.reason] ?? 'is not allowed'}`);
    }
    const parsedUrl = new URL(urlCheck.url);
    const requestInit = { ...(server.headers ? { headers: server.headers } : {}), redirect: 'error' as const };

    if (server.transport === 'sse') {
      return new SSEClientTransport(parsedUrl, { requestInit, fetch: this.guardedFetch });
    }

    return new StreamableHTTPClientTransport(parsedUrl, { requestInit, fetch: this.guardedFetch });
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
          // #222: fail fast on undeliverable or metadata-bound HTTP/SSE
          // endpoints so server health reports the SSRF verdict at
          // startup, not on the first tool call. Skipped when a test
          // transport factory owns the wire.
          if (server.transport !== 'stdio' && !this.transportFactory) {
            const deliverable = await checkOutboundUrlDeliverable(server.url ?? '', {
              blockMode: 'metadata-only',
              allowHttp: true,
              lookupImpl: this.dnsLookupImpl
            });
            if (!deliverable.ok) {
              reportSsrfBlock('mcp-client', deliverable.reason, hostOfUrl(server.url ?? ''));
              throw new Error(`MCP server '${server.name}' URL blocked by SSRF guard: ${deliverable.message}`);
            }
          }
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
    // #222: approvalSatisfied asserts an upstream approval gate already
    // authorized this call (permission-engine execute decision, an
    // approved draft, or an explicit owner assertion). Without it, a
    // tool flagged requiresHumanApproval refuses here — defense in
    // depth behind the upstream gates.
    options: { timeoutMs?: number; signal?: AbortSignal; brandId?: string; customerChatId?: string; approvalSatisfied?: boolean } = {}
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

    // #222: approval defense-in-depth. A policy hold is not a server
    // failure, so it returns before the breaker and never trips it.
    if (tool.requiresHumanApproval && options.approvalSatisfied !== true) {
      return {
        ok: false,
        content: null,
        error: `External MCP tool '${namespacedName}' requires human approval before execution`,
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
      const capped = capToolResult(rawResult, this.toolOutputMaxBytes);
      return {
        ok: !isError,
        isError,
        content: capped.content,
        // `content` is returned once, at the top level: repeating it inside rawResult would serialize
        // it twice and push the response the MCP host receives past the cap.
        rawResult: withoutContent(capped.rawResult),
        ...(capped.truncated ? { truncated: true, outputBytes: capped.outputBytes, outputCapBytes: this.toolOutputMaxBytes } : {}),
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
