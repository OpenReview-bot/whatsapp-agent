import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ProcessLifecycleCoordinator } from './lifecycle';

const MAX_BODY_BYTES = 4096;
const PROTOCOL_VERSION = 1;
const ATTACH_PATH = '/internal/runtime/v1/attach';
const ATTACH_SCOPE = 'runtime:attach';
const ATTACH_WRITE_SCOPE = 'runtime:attach:write';
/** #201 slice 3: pairing issues session credentials, so it is its own scope, never part of the write grant. */
const ATTACH_PAIR_SCOPE = 'runtime:attach:pair';
export const READ_MCP_PATH = '/internal/runtime/v1/mcp';
export type RuntimeReadMcpHandler = (request: Request, write: boolean, pair?: boolean) => Promise<Response>;

export interface RuntimeAttachConfig {
  token: string;
  runtimeId: string;
  port: number;
  tls?: { cert: string; key: string };
  /**
   * #200: opt-in. An attached client may send and approve drafts through the owner's own delivery
   * path. Off unless RUNTIME_ATTACH_WRITE=1, and never on a plaintext listener.
   */
  write?: boolean;
  /**
   * #201 slice 3: opt-in. An attached client may start pairing and read the pairing code or QR
   * text. Off unless RUNTIME_ATTACH_PAIR=1, never on a plaintext listener, and never with writes.
   */
  pair?: boolean;
  /**
   * #219: the registered account this runtime serves (WA_ACCOUNT_ID). Grants are signed over it and
   * every negotiation answer names it, so an attached client always knows which account it reached.
   */
  accountId?: string;
}

/** Tools a pair grant adds to the reads: start pairing, and read the code or QR text it produced. */
export const RUNTIME_ATTACH_PAIR_TOOLS = ['whatsapp_connect_whatsapp', 'whatsapp_get_pairing'] as const;

/** The tools an attach credential may call: reads only, unless the owner opted into writes or pairing. */
export function runtimeAttachAllowedTools(write: boolean, pair = false): ReadonlySet<string> {
  const readOnly = ['whatsapp_get_status', 'whatsapp_list_chats', 'whatsapp_get_messages', 'whatsapp_search_chat_memory', 'whatsapp_search_messages', 'whatsapp_get_message_context', 'whatsapp_download_media', 'whatsapp_get_chat_history_coverage'];
  if (pair) return new Set([...readOnly, ...RUNTIME_ATTACH_PAIR_TOOLS]);
  return new Set(write ? [...readOnly, 'whatsapp_send_message', 'whatsapp_approve_draft'] : readOnly);
}

function validateConfig(config: RuntimeAttachConfig, allowEphemeral: boolean): void {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(config.token) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(config.runtimeId) ||
      !Number.isInteger(config.port) || config.port < (allowEphemeral ? 0 : 1) || config.port > 65535) {
    throw new Error('Invalid runtime attach configuration; require a dedicated random token, runtime UUID and loopback port');
  }
}

/** Opt-in only. Partial configuration must not silently enable or disable access. */
export function readRuntimeAttachConfig(env: Readonly<Record<string, string | undefined>>): RuntimeAttachConfig | undefined {
  const { RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_ID: runtimeId, RUNTIME_ATTACH_PORT: port } = env;
  const certFile = env.RUNTIME_ATTACH_CERT_FILE;
  const keyFile = env.RUNTIME_ATTACH_KEY_FILE;
  if (token === undefined && runtimeId === undefined && port === undefined && certFile === undefined && keyFile === undefined) return undefined;
  const config: RuntimeAttachConfig = { token: token ?? '', runtimeId: runtimeId ?? '', port: Number(port ?? '') };
  if (env.RUNTIME_ATTACH_WRITE === '1') config.write = true;
  if (env.RUNTIME_ATTACH_PAIR === '1') config.pair = true;
  const accountId = env.WA_ACCOUNT_ID?.trim();
  if (accountId) config.accountId = accountId;
  validateConfig(config, false);
  if (config.token === env.AGENT_DASHBOARD_TOKEN || config.token === env.AGENT_CAPABILITIES_OWNER_TOKEN) {
    throw new Error('Runtime attach requires a separate credential');
  }
  if (!port || !/^\d+$/.test(port)) throw new Error('Invalid runtime attach port');
  if (certFile !== undefined || keyFile !== undefined) {
    if (!certFile || !keyFile) throw new Error('Runtime attach TLS requires both certificate and key files');
    config.tls = { cert: readFileSync(certFile, 'utf8'), key: readFileSync(keyFile, 'utf8') };
  }
  // #200: a write grant is never carried on the plaintext listener.
  if (config.write && !config.tls) throw new Error('Runtime attach writes require the pinned TLS listener');
  if (config.pair && !config.tls) throw new Error('Runtime attach pairing requires the pinned TLS listener');
  return config;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

function reply(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

function denial(status: number, code: string): Response {
  return reply(status, { error: { code } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Local machine-to-machine negotiation boundary, separate from the dashboard.
 * G03 admits only the handshake, not tool execution or account access.
 * The token is supplied out of band and is never echoed or persisted here.
 */
export function startRuntimeAttachGateway(
  config: RuntimeAttachConfig,
  isReady: () => boolean = () => true,
  readMcp?: RuntimeReadMcpHandler,
) {
  validateConfig(config, true);
  const expected = digest(config.token);
  const runtimeId = config.runtimeId;
  if (config.write && !config.tls) throw new Error('Runtime attach writes require the pinned TLS listener');
  if (config.pair && !config.tls) throw new Error('Runtime attach pairing requires the pinned TLS listener');
  // Each gateway has a fresh, private signing key. The shared attach credential
  // alone grants reads; writes and pairing each require a proof issued by explicit
  // negotiation for that scope, so one proof never unlocks the other.
  const grantKey = randomBytes(32);
  const accountClaim = config.accountId ?? '';
  const sign = (scope: string, nonce: string) => createHmac('sha256', grantKey).update(`${runtimeId}:${accountClaim}:${scope}:${nonce}`).digest('base64url');
  const named = config.accountId ? { accountId: config.accountId } : {};
  const validGrant = (scope: string, proof: string): boolean => {
    const match = /^([A-Za-z0-9_-]{43})[.]([A-Za-z0-9_-]{43})$/.exec(proof);
    return Boolean(match?.[1] && match[2] && timingSafeEqual(digest(match[2]), digest(sign(scope, match[1]))));
  };
  const issueGrant = (scope: string) => {
    const nonce = randomBytes(32).toString('base64url');
    return `${nonce}.${sign(scope, nonce)}`;
  };
  return Bun.serve({
    hostname: '127.0.0.1',
    port: config.port,
    maxRequestBodySize: MAX_BODY_BYTES,
    idleTimeout: 5,
    ...(config.tls ? { tls: config.tls } : {}),
    async fetch(request, server) {
      const url = new URL(request.url);
      const authority = `127.0.0.1:${server.port}`;
      if (server.requestIP(request)?.address !== '127.0.0.1' ||
          request.headers.get('host') !== authority || url.host !== authority ||
          request.headers.has('origin') || request.headers.has('forwarded') ||
          Array.from(request.headers.keys()).some((name) => name.startsWith('x-forwarded-'))) {
        return denial(403, 'FORBIDDEN');
      }
      const isReadMcp = url.pathname === READ_MCP_PATH;
      if (url.pathname !== ATTACH_PATH && !isReadMcp) return denial(404, 'NOT_FOUND');
      if (url.search || request.method !== 'POST') return denial(isReadMcp ? 405 : 400, 'INVALID_ARGUMENT');
      const authorization = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(request.headers.get('authorization') ?? '');
      if (!authorization?.[1] || !timingSafeEqual(digest(authorization[1]), expected)) {
        return denial(401, 'UNAUTHENTICATED');
      }
      if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return denial(415, 'INVALID_ARGUMENT');
      }
      const length = request.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
        return denial(413, 'INVALID_ARGUMENT');
      }
      if (isReadMcp) {
        // No account data is served on the legacy plaintext handshake listener.
        if (!config.tls || !readMcp) return denial(404, 'NOT_FOUND');
        if (request.headers.get('x-runtime-id') !== runtimeId) return denial(403, 'FORBIDDEN');
        if (request.headers.get('x-runtime-protocol-version') !== String(PROTOCOL_VERSION)) return denial(409, 'VERSION_MISMATCH');
        if (!isReady()) return denial(503, 'UNAVAILABLE');
        const proof = request.headers.get('x-runtime-write-grant');
        const pairProof = request.headers.get('x-runtime-pair-grant');
        if (proof !== null && pairProof !== null) return denial(403, 'FORBIDDEN');
        const write = config.write === true && proof !== null && validGrant(ATTACH_WRITE_SCOPE, proof);
        if (proof !== null && !write) return denial(403, 'FORBIDDEN');
        const pair = config.pair === true && pairProof !== null && validGrant(ATTACH_PAIR_SCOPE, pairProof);
        if (pairProof !== null && !pair) return denial(403, 'FORBIDDEN');
        return readMcp(request, write, pair);
      }
      let body: unknown;
      try {
        // Bun enforces the configured byte limit on the actual request body,
        // including chunked transfer. Never trust Content-Length alone.
        const raw = await request.text();
        body = JSON.parse(raw);
        // The accepted schema is flat. Count raw member tokens before JSON.parse
        // can silently collapse duplicates (including escaped key aliases).
        let members = 0;
        for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"/gu)) {
          if (/^\s*:/.test(raw.slice(token.index + token[0].length))) members++;
        }
        if (members !== 3) return denial(400, 'INVALID_ARGUMENT');
      } catch {
        return denial(400, 'INVALID_ARGUMENT');
      }
      if (!isRecord(body) || Object.keys(body).length !== 3 ||
          typeof body.runtimeId !== 'string' || typeof body.protocolVersion !== 'number' ||
          typeof body.scope !== 'string') return denial(400, 'INVALID_ARGUMENT');
      const granted = body.scope === ATTACH_WRITE_SCOPE && config.write ? ATTACH_WRITE_SCOPE
        : body.scope === ATTACH_PAIR_SCOPE && config.pair ? ATTACH_PAIR_SCOPE
        : body.scope === ATTACH_SCOPE ? ATTACH_SCOPE : undefined;
      if (body.runtimeId !== runtimeId || !granted) return denial(403, 'FORBIDDEN');
      if (body.protocolVersion !== PROTOCOL_VERSION) return denial(409, 'VERSION_MISMATCH');
      if (!isReady()) return denial(503, 'UNAVAILABLE');
      if (granted === ATTACH_WRITE_SCOPE) {
        return reply(200, { runtimeId, ...named, protocolVersion: PROTOCOL_VERSION, grants: [granted], writeGrant: issueGrant(granted) });
      }
      if (granted === ATTACH_PAIR_SCOPE) {
        return reply(200, { runtimeId, ...named, protocolVersion: PROTOCOL_VERSION, grants: [granted], pairGrant: issueGrant(granted) });
      }
      return reply(200, { runtimeId, ...named, protocolVersion: PROTOCOL_VERSION, grants: [granted] });
    },
  });
}


/** Reserve the attach listener before starting any provider or background work. */
export async function bootWithRuntimeAttach<T>(
  config: RuntimeAttachConfig | undefined,
  lifecycle: Pick<ProcessLifecycleCoordinator, 'register'>,
  boot: (attachPort?: number, registerReadMcp?: (handler: RuntimeReadMcpHandler) => void) => Promise<T>
): Promise<T> {
  if (!config) return boot();
  let ready = false;
  let readMcp: RuntimeReadMcpHandler | undefined;
  const server = startRuntimeAttachGateway(config, () => ready, (request, write, pair) =>
    readMcp ? readMcp(request, write, pair) : Promise.resolve(denial(503, 'UNAVAILABLE')));
  const stop = async () => {
    ready = false;
    await server.stop(true);
  };
  const unregister = lifecycle.register('runtime_attach_gateway', 'stop_ingestion', stop);
  try {
    const result = await boot(server.port, config.tls ? (handler) => {
      if (readMcp) throw new Error('Runtime MCP handler already registered');
      readMcp = handler;
    } : undefined);
    ready = true;
    return result;
  } catch (error) {
    unregister();
    await stop();
    throw error;
  }
}
