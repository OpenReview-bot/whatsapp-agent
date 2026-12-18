import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Agent as HttpsAgent, request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { connect as netConnect, isIP, Socket } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import { lookup } from 'node:dns/promises';
import { createBoundedDnsLookup, isMetadataOrLinkLocalIp, type DnsLookup } from '../security/ssrf-guard';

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
const MAX_CONNECT_RESPONSE_BYTES = 16_384;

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

/** Credential-free endpoint description safe for logs, doctor and APIs. */
export function describeEgressProxy(config: EgressProxyConfig): string {
  const host = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
  return `${config.scheme}://${host}:${config.port}`;
}

/** The full proxy URL for runtime fetch options only — never log this. */
export function egressProxyUrl(config: EgressProxyConfig): string {
  const auth = config.username !== undefined
    ? `${encodeURIComponent(config.username)}${config.password !== undefined ? `:${encodeURIComponent(config.password)}` : ''}@`
    : '';
  const host = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
  return `${config.scheme}://${auth}${host}:${config.port}`;
}

const defaultLookup: DnsLookup = createBoundedDnsLookup(async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
});

class EgressProxyError extends Error {
  readonly code = 'EGRESS_PROXY_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'EgressProxyError';
  }
}

function proxyError(config: EgressProxyConfig, detail: string): EgressProxyError {
  return new EgressProxyError(`Egress proxy ${describeEgressProxy(config)}: ${detail}`);
}

/**
 * Resolve + classify the proxy host and return the addresses the socket
 * may connect to. IP literals skip DNS but not classification. Any
 * metadata/link-local answer poisons the whole result (fail closed).
 */
async function resolveProxyAddresses(config: EgressProxyConfig, lookupImpl: DnsLookup): Promise<string[]> {
  if (isIP(config.host) !== 0) {
    if (isMetadataOrLinkLocalIp(config.host)) {
      throw proxyError(config, 'proxy host is a cloud-metadata or link-local address');
    }
    return [config.host];
  }
  let addresses: string[];
  try {
    addresses = await lookupImpl(config.host);
  } catch {
    throw proxyError(config, 'proxy host could not be resolved');
  }
  if (addresses.length === 0 || !addresses.every((a) => isIP(a) !== 0)) {
    throw proxyError(config, 'proxy host could not be resolved');
  }
  if (addresses.some((a) => isMetadataOrLinkLocalIp(a))) {
    throw proxyError(config, 'proxy host resolves to a cloud-metadata or link-local address');
  }
  return addresses;
}

interface Deadline {
  remainingMs: () => number;
  expired: () => boolean;
}

function makeDeadline(timeoutMs: number): Deadline {
  const startedAt = Date.now();
  return {
    remainingMs: () => Math.max(1, timeoutMs - (Date.now() - startedAt)),
    expired: () => Date.now() - startedAt >= timeoutMs,
  };
}

/** Connect a TCP socket to the first reachable validated proxy address. */
function connectToProxy(config: EgressProxyConfig, addresses: string[], deadline: Deadline): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = () => {
      if (deadline.expired()) {
        reject(proxyError(config, 'timed out connecting to proxy'));
        return;
      }
      const address = addresses[index];
      if (address === undefined) {
        reject(proxyError(config, 'proxy connect refused'));
        return;
      }
      index += 1;
      const socket = netConnect({ host: address, port: config.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(proxyError(config, 'timed out connecting to proxy'));
      }, deadline.remainingMs());
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        socket.destroy();
        attempt();
      });
    };
    attempt();
  });
}

/** Wrap a proxy socket in TLS (https proxy scheme). SNI stays on the configured host. */
function tlsToProxy(config: EgressProxyConfig, socket: Socket, deadline: Deadline): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tlsConnect({
      socket,
      ...(isIP(config.host) === 0 ? { servername: config.host } : {}),
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      tlsSocket.destroy();
      reject(proxyError(config, 'timed out during TLS handshake with proxy'));
    }, deadline.remainingMs());
    tlsSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(tlsSocket);
    });
    tlsSocket.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(proxyError(config, `TLS handshake with proxy failed (${err.message.slice(0, 80)})`));
    });
  });
}

function authorityFor(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * Handshake reads run in paused mode via read(): bytes past the
 * handshake stay in the stream buffer for the eventual consumer (HTTP
 * parser, ws, TLS) instead of being consumed and pushed back. Pushback
 * via unshift() does not reliably re-emit under Bun, so it is never
 * used here.
 */
function readExact(socket: Socket, count: number, deadline: Deadline, config: EgressProxyConfig, stage: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const timer = setTimeout(() => {
      finish(proxyError(config, `timed out during ${stage}`));
    }, deadline.remainingMs());
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
    };
    const finish = (err?: EgressProxyError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(Buffer.concat(chunks, count));
      }
    };
    const onError = () => finish(proxyError(config, `proxy connection failed during ${stage}`));
    const onEnd = () => finish(proxyError(config, `proxy closed the connection during ${stage}`));
    const onReadable = () => {
      while (received < count) {
        const chunk: unknown = socket.read(count - received);
        if (!Buffer.isBuffer(chunk) || chunk.length === 0) break;
        chunks.push(chunk);
        received += chunk.length;
      }
      if (received >= count) finish();
    };
    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    onReadable();
  });
}

/** HTTP CONNECT handshake. On success the socket is a raw tunnel to the target. */
function httpConnect(config: EgressProxyConfig, socket: Socket, targetHost: string, targetPort: number, deadline: Deadline): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const authority = authorityFor(targetHost, targetPort);
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
    ];
    if (config.username !== undefined) {
      const credentials = Buffer.from(`${config.username}:${config.password ?? ''}`).toString('base64');
      lines.push(`Proxy-Authorization: Basic ${credentials}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    // Consume the response headers one byte at a time so tunnel bytes
    // that arrive in the same packet stay buffered for the consumer.
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      finish(proxyError(config, 'timed out waiting for proxy CONNECT response'));
    }, deadline.remainingMs());
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
    };
    const finish = (err?: EgressProxyError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(socket);
      }
    };
    const onError = () => finish(proxyError(config, 'proxy connection failed during CONNECT'));
    const onEnd = () => finish(proxyError(config, 'proxy closed the connection during CONNECT'));
    const onReadable = () => {
      for (;;) {
        const chunk: unknown = socket.read(1);
        if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_CONNECT_RESPONSE_BYTES) {
          finish(proxyError(config, 'proxy CONNECT response too large'));
          return;
        }
        if (buffer.subarray(-4).equals(Buffer.from('\r\n\r\n'))) break;
      }
      const statusLine = buffer.subarray(0, buffer.indexOf('\r\n')).toString('latin1');
      const status = Number(statusLine.split(' ')[1]);
      if (status !== 200) {
        finish(proxyError(config, `proxy refused CONNECT with status ${Number.isInteger(status) ? status : 'unknown'}`));
        return;
      }
      finish();
    };
    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    onReadable();
  });
}

/** Expand one side of an IPv6 literal (before/after `::`) to octets. */
function expandIPv6Side(part: string): number[] {
  if (part === '') return [];
  return part.split(':').flatMap((group) => {
    if (group.includes('.')) return group.split('.').map(Number);
    const n = Number.parseInt(group, 16);
    return [n >> 8, n & 0xff];
  });
}

/** Encode a SOCKS5 target address; returns null for unencodable hosts. */
function socksAddress(host: string): Buffer | null {
  const family = isIP(host);
  if (family === 4) {
    return Buffer.from([0x01, ...host.split('.').map(Number)]);
  }
  if (family === 6) {
    const halves = host.split('::');
    const head = expandIPv6Side(halves[0] ?? '');
    const tail = halves.length === 2 ? expandIPv6Side(halves[1] ?? '') : [];
    const fill = 16 - head.length - tail.length;
    if (fill < 0 || (halves.length === 1 && head.length !== 16)) return null;
    return Buffer.from([0x04, ...head, ...Array.from({ length: fill }, () => 0), ...tail]);
  }
  const encoded = Buffer.from(host, 'utf8');
  if (encoded.length === 0 || encoded.length > 255) return null;
  return Buffer.concat([Buffer.from([0x03, encoded.length]), encoded]);
}

/** SOCKS5 handshake (RFC 1928 + RFC 1929 auth). On success the socket tunnels to the target. */
async function socksConnect(
  config: EgressProxyConfig,
  socket: Socket,
  targetHost: string,
  targetPort: number,
  deadline: Deadline,
  lookupImpl: DnsLookup,
): Promise<Socket> {
  const hasCredentials = config.username !== undefined;
  socket.write(Buffer.from(hasCredentials ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
  const greeting = await readExact(socket, 2, deadline, config, 'greeting');
  if (greeting[0] !== 0x05) throw proxyError(config, 'proxy did not answer as SOCKS5');
  const method = greeting[1];
  if (method === 0x02) {
    if (!hasCredentials) throw proxyError(config, 'proxy requires SOCKS5 credentials but none are configured');
    const user = Buffer.from(config.username ?? '', 'utf8');
    const pass = Buffer.from(config.password ?? '', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const auth = await readExact(socket, 2, deadline, config, 'authentication');
    if (auth[1] !== 0x00) throw proxyError(config, 'proxy rejected SOCKS5 credentials');
  } else if (method !== 0x00) {
    throw proxyError(config, 'proxy offered no acceptable SOCKS5 auth method');
  }

  // socks5 resolves the target locally; socks5h delegates resolution to
  // the proxy by sending the hostname (ATYP 0x03).
  let connectHost = targetHost;
  if (config.scheme === 'socks5' && isIP(targetHost) === 0) {
    let addresses: string[];
    try {
      addresses = await lookupImpl(targetHost);
    } catch {
      throw proxyError(config, 'target host could not be resolved for SOCKS5');
    }
    const first = addresses.find((a) => isIP(a) !== 0);
    if (!first) throw proxyError(config, 'target host could not be resolved for SOCKS5');
    connectHost = first;
  }
  const address = socksAddress(connectHost);
  if (!address) throw proxyError(config, 'target host cannot be encoded for SOCKS5');
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(targetPort);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]));

  const replyHead = await readExact(socket, 4, deadline, config, 'connect reply');
  if (replyHead[0] !== 0x05) throw proxyError(config, 'proxy did not answer as SOCKS5');
  if (replyHead[1] !== 0x00) throw proxyError(config, `proxy refused SOCKS5 connect (reply ${replyHead[1]})`);
  const atyp = replyHead[3];
  if (atyp === 0x01) {
    await readExact(socket, 6, deadline, config, 'connect reply');
  } else if (atyp === 0x04) {
    await readExact(socket, 18, deadline, config, 'connect reply');
  } else if (atyp === 0x03) {
    const length = await readExact(socket, 1, deadline, config, 'connect reply');
    await readExact(socket, (length[0] ?? 0) + 2, deadline, config, 'connect reply');
  } else {
    throw proxyError(config, 'proxy sent a malformed SOCKS5 reply');
  }
  return socket;
}

/** Open a tunneled socket to (targetHost, targetPort) through the proxy. */
async function tunnelTo(
  config: EgressProxyConfig,
  targetHost: string,
  targetPort: number,
  lookupImpl: DnsLookup,
): Promise<Socket> {
  const deadline = makeDeadline(config.timeoutMs);
  const addresses = await resolveProxyAddresses(config, lookupImpl);
  let socket = await connectToProxy(config, addresses, deadline);
  try {
    if (config.scheme === 'https') socket = await tlsToProxy(config, socket, deadline);
    if (config.scheme === 'http' || config.scheme === 'https') {
      return await httpConnect(config, socket, targetHost, targetPort, deadline);
    }
    return await socksConnect(config, socket, targetHost, targetPort, deadline, lookupImpl);
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

export interface EgressProxyAgentOptions {
  lookupImpl?: DnsLookup;
  /** Called after every tunnel attempt; error text is credential-free. */
  onOutcome?: (outcome: { ok: true } | { ok: false; error: string }) => void;
  /**
   * Internal: node:http refuses an agent whose protocol differs from the
   * request's, so plain-http dispatch uses a sibling instance carrying
   * 'http:'. Baileys egress is wss/https, which the default serves.
   */
  protocol?: 'http:' | 'https:';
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
