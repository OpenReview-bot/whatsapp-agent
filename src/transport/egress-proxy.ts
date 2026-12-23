import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  Agent as HttpsAgent,
  request as httpsRequest,
  type RequestOptions as HttpsRequestOptions,
} from 'node:https';
import { isIP, Socket } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import { isMetadataOrLinkLocalIp, type DnsLookup } from '../security/ssrf-guard';
import {
  type EgressProxyAgentOptions,
  defaultLookup,
  describeEgressProxy,
  egressProxyUrl,
  proxyError,
  tunnelTo,
} from './egress-tunnel';
export { describeEgressProxy, egressProxyUrl } from './egress-tunnel';
export type { EgressProxyAgentOptions } from './egress-tunnel';

// --- Egress proxy for the Baileys socket (#494) ---------------------------
// Owner-configured HTTP(S) CONNECT / SOCKS5 proxy for socket egress, for
// deployments that must leave through a fixed IP or regional route. The
// contract is fail-closed: when a proxy is configured, every socket and
// media connection goes through it or fails — there is no code path that
// retries direct. Proxy credentials live only in the env value and in the
// handshake bytes; every description, error and status surface carries
// scheme + host + port at most.
//
// SSRF posture (consistent with the #420 guard): the proxy endpoint is
// operator infrastructure, so private/loopback proxy hosts are legitimate
// (a local or LAN proxy is the point), but cloud-metadata and link-local
// destinations are never legitimate proxy endpoints. Hostnames are
// resolved once per connection through the guard's bounded lookup, every
// answer is classified, and the socket connects to a validated address —
// no re-resolution at connect time (no DNS-rebinding TOCTOU window).
//
// Implemented on the Node standard library: Baileys needs an http.Agent,
// and the platform has no CONNECT/SOCKS agent, but the handshakes are
// small, bounded and fully testable against local servers. No new
// dependency enters the tree for two short protocol exchanges.

export type EgressProxyScheme = 'http' | 'https' | 'socks5' | 'socks5h';

export interface EgressProxyConfig {
  scheme: EgressProxyScheme;
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** Per-handshake deadline: DNS + proxy connect + protocol exchange. */
  timeoutMs: number;
}

export type EgressProxyResolution =
  | { kind: 'none' }
  | { kind: 'configured'; config: EgressProxyConfig }
  | { kind: 'invalid'; error: string };

export type EgressProxyState = 'none' | 'invalid' | 'unknown' | 'reachable' | 'unreachable';

export interface EgressProxyStatus {
  configured: boolean;
  state: EgressProxyState;
  scheme?: EgressProxyScheme;
  /** Redacted endpoint (scheme://host:port) — never carries credentials. */
  endpoint?: string;
  lastError?: string;
  lastCheckedAt?: number;
}

export type EgressProxyProbeResult =
  | { ok: true; latencyMs: number }
  | { ok: false; error: string };

const DEFAULT_PORTS: Record<EgressProxyScheme, number> = {
  http: 8080,
  https: 443,
  socks5: 1080,
  socks5h: 1080,
};

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 60_000;
const MAX_PROXY_URL_LENGTH = 2_048;
const MAX_HOST_LENGTH = 253;
const MAX_CREDENTIAL_BYTES = 255; // RFC 1929 length fields are one byte.

function invalid(error: string): EgressProxyResolution {
  return { kind: 'invalid', error };
}

function hasControlCharacters(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Resolve the egress proxy from the environment. Unset/blank means direct
 * egress (the pre-#494 behavior). A present but unusable value is
 * `invalid`, never silently ignored: the caller must refuse to connect.
 * Error text names the defect only — the raw value (which may carry
 * credentials) is never echoed.
 */
export function resolveEgressProxyConfig(env: Record<string, string | undefined>): EgressProxyResolution {
  const raw = env.WA_EGRESS_PROXY_URL?.trim();
  if (!raw) return { kind: 'none' };
  if (raw.length > MAX_PROXY_URL_LENGTH) return invalid(`WA_EGRESS_PROXY_URL exceeds ${MAX_PROXY_URL_LENGTH} characters`);
  if (hasControlCharacters(raw)) return invalid('WA_EGRESS_PROXY_URL contains control characters');

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return invalid('WA_EGRESS_PROXY_URL is not a valid URL (expected scheme://[user:pass@]host[:port])');
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'socks5' && scheme !== 'socks5h') {
    return invalid('WA_EGRESS_PROXY_URL scheme must be http, https, socks5 or socks5h');
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') return invalid('WA_EGRESS_PROXY_URL must not contain a path');
  if (parsed.search) return invalid('WA_EGRESS_PROXY_URL must not contain a query string');
  if (parsed.hash) return invalid('WA_EGRESS_PROXY_URL must not contain a fragment');

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return invalid('WA_EGRESS_PROXY_URL is missing a host');
  if (host.length > MAX_HOST_LENGTH) return invalid('WA_EGRESS_PROXY_URL host is too long');
  if (/\s/.test(host)) return invalid('WA_EGRESS_PROXY_URL host contains whitespace');
  // A colon only survives URL parsing inside an IPv6 literal; anything
  // else with a colon is a malformed authority.
  if (host.includes(':') && isIP(host) !== 6) return invalid('WA_EGRESS_PROXY_URL host is not a valid IPv6 literal');
  if (isIP(host) !== 0 && isMetadataOrLinkLocalIp(host)) {
    return invalid('WA_EGRESS_PROXY_URL points at a cloud-metadata or link-local address, which is never a legitimate proxy endpoint');
  }

  let port = DEFAULT_PORTS[scheme];
  if (parsed.port) {
    port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return invalid('WA_EGRESS_PROXY_URL port must be between 1 and 65535');
  }

  let username: string | undefined;
  let password: string | undefined;
  try {
    username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  } catch {
    return invalid('WA_EGRESS_PROXY_URL credentials are not valid percent-encoding');
  }
  if (username !== undefined && Buffer.byteLength(username) > MAX_CREDENTIAL_BYTES) {
    return invalid('WA_EGRESS_PROXY_URL username exceeds 255 bytes');
  }
  if (password !== undefined && Buffer.byteLength(password) > MAX_CREDENTIAL_BYTES) {
    return invalid('WA_EGRESS_PROXY_URL password exceeds 255 bytes');
  }
  if ((username !== undefined && hasControlCharacters(username)) || (password !== undefined && hasControlCharacters(password))) {
    return invalid('WA_EGRESS_PROXY_URL credentials contain control characters');
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rawTimeout = env.WA_EGRESS_PROXY_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    timeoutMs = Number(rawTimeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      return invalid(`WA_EGRESS_PROXY_TIMEOUT_MS must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
    }
  }

  return {
    kind: 'configured',
    config: {
      scheme,
      host,
      port,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      timeoutMs,
    },
  };
}

interface AgentConnectOptions {
  host?: string;
  port?: number;
  secureEndpoint?: boolean;
  servername?: string;
  rejectUnauthorized?: boolean;
  ca?: string | Buffer | Array<string | Buffer>;
  ALPNProtocols?: string[];
  timeout?: number;
}

function agentConnectOptions(options: HttpsRequestOptions & { secureEndpoint?: boolean; ALPNProtocols?: string[] }): AgentConnectOptions {
  // ws passes the port as a string; dropping it would silently retarget
  // the tunnel to the default port.
  const port = typeof options.port === 'number'
    ? options.port
    : typeof options.port === 'string' && /^\d+$/.test(options.port)
      ? Number(options.port)
      : undefined;
  return {
    ...(typeof options.host === 'string' ? { host: options.host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(typeof options.secureEndpoint === 'boolean' ? { secureEndpoint: options.secureEndpoint } : {}),
    ...(typeof options.servername === 'string' ? { servername: options.servername } : {}),
    ...(typeof options.rejectUnauthorized === 'boolean' ? { rejectUnauthorized: options.rejectUnauthorized } : {}),
    ...(typeof options.ca === 'string' || Buffer.isBuffer(options.ca) || Array.isArray(options.ca) ? { ca: options.ca } : {}),
    ...(Array.isArray(options.ALPNProtocols) ? { ALPNProtocols: options.ALPNProtocols } : {}),
  };
}

/**
 * http.Agent that tunnels every connection through the egress proxy.
 * Used as Baileys' `agent` (the ws upgrade) and `fetchAgent` (media
 * upload/download). Also exposes an undici-style `dispatch` so fetch
 * implementations that accept a dispatcher (Baileys' uploadWithFetch)
 * ride the same tunnel instead of going direct.
 */
export class EgressProxyAgent extends HttpsAgent {
  // Set by the Agent constructor at runtime ('https:'); declared here
  // because the sibling override below needs a typed assignment target.
  declare protocol: string;
  readonly config: EgressProxyConfig;
  private readonly lookupImpl: DnsLookup;
  private readonly onOutcome?: EgressProxyAgentOptions['onOutcome'];

  private httpSibling?: EgressProxyAgent;

  constructor(config: EgressProxyConfig, options: EgressProxyAgentOptions = {}) {
    super({ keepAlive: false });
    this.config = config;
    this.lookupImpl = options.lookupImpl ?? defaultLookup;
    this.onOutcome = options.onOutcome;
    if (options.protocol) this.protocol = options.protocol;
  }

  /** The instance whose protocol matches the request's (see options.protocol). */
  private agentForProtocol(isHttps: boolean): EgressProxyAgent {
    if (isHttps) return this;
    this.httpSibling ??= new EgressProxyAgent(this.config, {
      lookupImpl: this.lookupImpl,
      ...(this.onOutcome ? { onOutcome: this.onOutcome } : {}),
      protocol: 'http:',
    });
    return this.httpSibling;
  }

  override createConnection(
    rawOptions: HttpsRequestOptions & { secureEndpoint?: boolean },
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const options = agentConnectOptions(rawOptions);
    // https.Agent implies a TLS endpoint even when the runtime does not
    // stamp secureEndpoint onto the options (Bun does not); the http
    // sibling implies plaintext. An explicit flag always wins.
    const secureEndpoint = options.secureEndpoint ?? this.protocol === 'https:';
    const targetHost = options.host ?? 'localhost';
    const targetPort = options.port ?? (secureEndpoint ? 443 : 80);
    void (async () => {
      try {
        const tunnel = await tunnelTo(this.config, targetHost, targetPort, this.lookupImpl);
        const socket = secureEndpoint ? await this.wrapTargetTls(tunnel, targetHost, options) : tunnel;
        this.onOutcome?.({ ok: true });
        callback?.(null, socket);
      } catch (err: unknown) {
        const error = err instanceof Error ? err : proxyError(this.config, 'proxy connection failed');
        this.onOutcome?.({ ok: false, error: error.message });
        const dead = new Socket();
        dead.destroy();
        callback?.(error, dead);
      }
    })();
    // Callback-only delivery: http.Agent binds the request to a
    // synchronously returned socket, which cannot exist until DNS +
    // the proxy handshake complete (and TLS wrapping needs the tunnel
    // first). Returning nothing makes the agent wait for the callback,
    // the same contract https-proxy-agent relies on.
    return undefined;
  }

  private wrapTargetTls(tunnel: Socket, targetHost: string, options: AgentConnectOptions): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const tlsOptions: TlsConnectionOptions = {
        socket: tunnel,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        ...(options.ca ? { ca: options.ca } : {}),
        ...(options.ALPNProtocols ? { ALPNProtocols: options.ALPNProtocols } : {}),
      };
      const servername = options.servername ?? (isIP(targetHost) === 0 ? targetHost : undefined);
      if (servername) tlsOptions.servername = servername;
      const tlsSocket = tlsConnect(tlsOptions);
      const timer = setTimeout(() => {
        tlsSocket.destroy();
        reject(proxyError(this.config, 'timed out during TLS handshake with target'));
      }, this.config.timeoutMs);
      tlsSocket.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(tlsSocket);
      });
      tlsSocket.once('error', (err: Error) => {
        clearTimeout(timer);
        reject(proxyError(this.config, `TLS handshake with target failed (${err.message.slice(0, 80)})`));
      });
    });
  }

  /**
   * Undici dispatcher contract (subset): fetch implementations that take
   * a dispatcher call this instead of opening a direct connection. The
   * request rides node:http(s) with this agent, so it tunnels identically.
   */
  dispatch(
    options: {
      origin: string | URL;
      path?: string;
      method?: string;
      headers?: Record<string, string> | string[];
      body?: string | Buffer | Uint8Array | AsyncIterable<Uint8Array> | null;
      signal?: AbortSignal;
    },
    handler: {
      onConnect?: (abort: () => void) => void;
      onHeaders?: (statusCode: number, rawHeaders: string[], resume: () => void, statusText: string) => boolean;
      onData?: (chunk: Buffer) => boolean;
      onComplete?: (trailers: string[]) => void;
      onError?: (err: Error) => void;
    },
  ): boolean {
    try {
      return this.dispatchInner(options, handler);
    } catch (err) {
      // A synchronous throw here can leave fetch pending forever; the
      // dispatcher contract reports failures through onError instead.
      handler.onError?.(err instanceof Error ? err : proxyError(this.config, 'proxy dispatch failed'));
      return true;
    }
  }

  private dispatchInner(
    options: {
      origin: string | URL;
      path?: string;
      method?: string;
      headers?: Record<string, string> | string[];
      body?: string | Buffer | Uint8Array | AsyncIterable<Uint8Array> | null;
      signal?: AbortSignal;
    },
    handler: {
      onConnect?: (abort: () => void) => void;
      onHeaders?: (statusCode: number, rawHeaders: string[], resume: () => void, statusText: string) => boolean;
      onData?: (chunk: Buffer) => boolean;
      onComplete?: (trailers: string[]) => void;
      onError?: (err: Error) => void;
    },
  ): boolean {
    const origin = typeof options.origin === 'string' ? new URL(options.origin) : options.origin;
    const isHttps = origin.protocol === 'https:';
    const headers: Record<string, string> = {};
    if (Array.isArray(options.headers)) {
      for (let i = 0; i + 1 < options.headers.length; i += 2) {
        headers[options.headers[i] ?? ''] = options.headers[i + 1] ?? '';
      }
    } else if (options.headers) {
      Object.assign(headers, options.headers);
    }
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const req: ClientRequest = requestFn(
      {
        host: origin.hostname.replace(/^\[|\]$/g, ''),
        port: origin.port ? Number(origin.port) : isHttps ? 443 : 80,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers,
        agent: this.agentForProtocol(isHttps),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (res: IncomingMessage) => {
        const rawHeaders: string[] = [];
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          rawHeaders.push(res.rawHeaders[i] ?? '', res.rawHeaders[i + 1] ?? '');
        }
        handler.onHeaders?.(res.statusCode ?? 0, rawHeaders, () => res.resume(), res.statusMessage ?? '');
        res.on('data', (chunk: Buffer) => {
          const wantsMore = handler.onData?.(chunk);
          if (wantsMore === false) res.pause();
        });
        res.on('end', () => handler.onComplete?.([]));
        res.on('error', (err) => handler.onError?.(err));
      },
    );
    handler.onConnect?.(() => req.destroy());
    req.on('error', (err) => handler.onError?.(err));
    const body = options.body;
    if (body === null || body === undefined) {
      req.end();
    } else if (typeof body === 'string' || body instanceof Uint8Array) {
      req.end(body);
    } else {
      void (async () => {
        try {
          for await (const chunk of body) req.write(chunk);
          req.end();
        } catch (err) {
          handler.onError?.(err instanceof Error ? err : new Error('request body failed'));
          req.destroy();
        }
      })();
    }
    return true;
  }
}

export function createEgressProxyAgent(config: EgressProxyConfig, options: EgressProxyAgentOptions = {}): EgressProxyAgent {
  return new EgressProxyAgent(config, options);
}

/**
 * Prove the proxy can tunnel to the WhatsApp endpoint (or an injected
 * target in tests). Success means TCP + proxy handshake completed; the
 * tunnel is closed immediately — no WhatsApp protocol bytes are sent.
 */
export async function probeEgressProxy(
  config: EgressProxyConfig,
  options: { targetHost?: string; targetPort?: number; lookupImpl?: DnsLookup } = {},
): Promise<EgressProxyProbeResult> {
  const startedAt = Date.now();
  try {
    const socket = await tunnelTo(
      config,
      options.targetHost ?? 'web.whatsapp.com',
      options.targetPort ?? 443,
      options.lookupImpl ?? defaultLookup,
    );
    socket.destroy();
    return { ok: true, latencyMs: Date.now() - startedAt };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'proxy probe failed' };
  }
}

/**
 * Fetch options that route a fetch through the proxy on both runtimes:
 * Bun honors `proxy`, undici-based fetch honors `dispatcher`. Unknown
 * keys are ignored by the runtime that does not know them, so carrying
 * both keeps media downloads proxied everywhere. The URL form carries
 * credentials — pass it to fetch only, never to a log or response.
 */
export function egressProxyFetchOptions(
  agent: EgressProxyAgent,
  config: EgressProxyConfig,
): RequestInit & { proxy: string; dispatcher: EgressProxyAgent } {
  return { proxy: egressProxyUrl(config), dispatcher: agent };
}

/** Status surface shared by readiness, /api/status and doctor. */
export function egressProxyStatus(
  resolution: EgressProxyResolution,
  outcome: { reachable: boolean; at: number; error?: string } | undefined,
): EgressProxyStatus {
  if (resolution.kind === 'none') return { configured: false, state: 'none' };
  if (resolution.kind === 'invalid') return { configured: true, state: 'invalid', lastError: resolution.error };
  const base: EgressProxyStatus = {
    configured: true,
    state: 'unknown',
    scheme: resolution.config.scheme,
    endpoint: describeEgressProxy(resolution.config),
  };
  if (!outcome) return base;
  return {
    ...base,
    state: outcome.reachable ? 'reachable' : 'unreachable',
    lastCheckedAt: outcome.at,
    ...(outcome.error ? { lastError: outcome.error } : {}),
  };
}
