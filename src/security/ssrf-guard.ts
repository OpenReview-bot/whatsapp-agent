import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { logEvent } from '../observability/safe-log';

// --- SSRF guard -------------------------------------------------------
// Server-side requests to caller-influenced URLs (webhook endpoints,
// broadcast media, funnel targets) must never reach loopback/private/
// link-local space (e.g. the cloud metadata address 169.254.169.254).
// Addresses are classified from their parsed octets, never string
// prefixes: the same address has many spellings (`::ffff:127.0.0.1`
// normalizes to `::ffff:7f00:1`), and the IPv6 transition prefixes
// (6to4, NAT64, Teredo) embed an IPv4 inside a global-looking prefix.
// Anything that fails to parse is treated as reserved — this is an
// allowlist of publicly routable space, so "unrecognised" means
// "do not connect".

/** The four octets of a strict dotted-quad IPv4 literal, else null. */
function parseIPv4(ip: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

/** True for IPv4 outside global unicast (RFC 6890 special-purpose). */
function isReservedIPv4(octets: number[]): boolean {
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  const c = octets[2] ?? 0;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 192 && b === 31 && c === 196) return true; // AS112 anycast
  if (a === 192 && b === 52 && c === 193) return true; // AMT anycast
  if (a === 192 && b === 175 && c === 48) return true; // AS112 direct delegation
  if (a === 192 && b === 12 && c === 109) return true; // AS112-v4
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast 224/4 + reserved 240/4 + broadcast
  return false;
}

/**
 * Expand an IPv6 literal to its 16 octets, else null. Handles `::`
 * compression, a trailing dotted-quad, and a `%zone` id (dropped; the
 * address bytes are what get classified).
 */
function parseIPv6Groups(part: string): number[][] | null {
  if (part === '') return [];
  const out: number[][] = [];
  const chunks = part.split(':');
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i] ?? '';
    if (i === chunks.length - 1 && chunk.includes('.')) {
      const v4 = parseIPv4(chunk);
      if (!v4) return null;
      out.push([v4[0] ?? 0, v4[1] ?? 0], [v4[2] ?? 0, v4[3] ?? 0]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(chunk)) return null;
    const n = Number.parseInt(chunk, 16);
    out.push([n >> 8, n & 0xff]);
  }
  return out;
}

function parseIPv6(ip: string): number[] | null {
  const addr = ip.split('%')[0] ?? '';
  if (addr.length === 0) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const head = parseIPv6Groups(halves[0] ?? '');
  const tail = halves.length === 2 ? parseIPv6Groups(halves[1] ?? '') : [];
  if (!head || !tail) return null;
  if (halves.length === 1) {
    return head.length === 8 ? head.flat() : null;
  }
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null; // "::" must stand for at least one group
  return [...head.flat(), ...Array.from({ length: fill * 2 }, () => 0), ...tail.flat()];
}

/** True for IPv6 outside global unicast, incl. transition embeddings. */
function isReservedIPv6(b: number[]): boolean {
  const zerosThrough = (n: number) => b.slice(0, n).every((x) => x === 0);

  // ::/128 unspecified and ::1/128 loopback.
  if (zerosThrough(15) && (b[15] ?? 0) <= 1) return true;

  // IPv4-mapped ::ffff:0:0/96 — classify the address it actually names.
  if (zerosThrough(10) && b[10] === 0xff && b[11] === 0xff) {
    return isReservedIPv4(b.slice(12));
  }

  // The rest of ::/96 is deprecated IPv4-compatible plus reserved space.
  if (zerosThrough(12)) return true;

  // NAT64 64:ff9b::/32 (well-known /96 and local-use 64:ff9b:1::/48):
  // RFC 6052 permits the embedded IPv4 at several offsets, so block the
  // whole prefix rather than guessing which one is in play.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return true;

  // 6to4 2002::/16 — the embedded IPv4 (bits 16..47) is the destination.
  if (b[0] === 0x20 && b[1] === 0x02) return isReservedIPv4(b.slice(2, 6));

  if (b[0] === 0x20 && b[1] === 0x01) {
    // 2001::/23 IETF protocol assignments, incl. Teredo 2001::/32
    // (embeds a bit-inverted client IPv4; deprecated) and the
    // port-control anycast 2001:1::1/2.
    if (b[2] === 0x00 && ((b[3] ?? 0) & 0xfe) === 0x00) return true;
    // Benchmarking 2001:2::/48 and AMT 2001:3::/32.
    if (b[2] === 0x00 && ((b[3] ?? 0) === 0x02 || (b[3] ?? 0) === 0x03)) return true;
    // AS112 2001:4:112::/48.
    if (b[2] === 0x00 && b[3] === 0x04) return true;
    // ORCHID 2001:10::/28 and 2001:20::/28 — non-routed identifiers.
    if (b[2] === 0x00 && ((b[3] ?? 0) & 0xf0) === 0x10) return true;
    if (b[2] === 0x00 && ((b[3] ?? 0) & 0xf0) === 0x20) return true;
    // Documentation 2001:db8::/32.
    if (b[2] === 0x0d && b[3] === 0xb8) return true;
  }

  // Documentation 3fff::/20 (RFC 9637): 3fff:0000::–3fff:0fff::.
  if (b[0] === 0x3f && b[1] === 0xff && ((b[2] ?? 0) & 0xf0) === 0x00) return true;

  if (b[0] === 0xfe && ((b[1] ?? 0) & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (((b[0] ?? 0) & 0xfe) === 0xfc) return true; // fc00::/7 ULA
  if (b[0] === 0xff) return true; // ff00::/8 multicast
  if (b[0] === 0x01 && b.slice(1, 8).every((x) => x === 0)) return true; // 100::/64 discard-only
  if (b[0] === 0x5f && b[1] === 0x00) return true; // 5f00::/16 SRv6 SIDs

  // Everything else outside global unicast 2000::/3 is special-purpose.
  return ((b[0] ?? 0) & 0xe0) !== 0x20;
}

/**
 * True for loopback / private / link-local / reserved IPv4 or IPv6,
 * including the IPv6 transition encodings that embed such an IPv4.
 * Fails closed: an unparseable address is reported as reserved.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(bare);
  if (v4) return isReservedIPv4(v4);
  const v6 = parseIPv6(bare);
  if (v6) return isReservedIPv6(v6);
  return true;
}

/**
 * True only for cloud-metadata / link-local / unspecified destinations
 * (169.254.0.0/16 incl. 169.254.169.254, 100.100.100.200, fe80::/10,
 * 0.0.0.0, ::, and IPv6 embeddings of those). Used by surfaces whose
 * legitimate targets are internal (the funnel), where private/loopback
 * backends are the point but metadata never is. Unparseable input is
 * NOT metadata by this predicate — callers that need fail-closed use
 * isPrivateOrReservedIp.
 */
export function isMetadataOrLinkLocalIp(ip: string): boolean {
  const bare = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(bare);
  if (v4) return isMetadataIPv4(v4);
  const v6 = parseIPv6(bare);
  if (!v6) return false;
  const zerosThrough = (n: number) => v6.slice(0, n).every((x) => x === 0);
  if (zerosThrough(16)) return true; // :: unspecified
  if (zerosThrough(10) && v6[10] === 0xff && v6[11] === 0xff) return isMetadataIPv4(v6.slice(12));
  if (v6[0] === 0x20 && v6[1] === 0x02) return isMetadataIPv4(v6.slice(2, 6));
  // fd00:ec2::254 — the EC2 Instance Metadata Service IPv6 endpoint.
  // It sits inside ULA space (legitimate for internal backends), so it
  // needs this exact carve-out in metadata-only mode (#446).
  if (
    v6[0] === 0xfd && v6[1] === 0x00 && v6[2] === 0x0e && v6[3] === 0xc2 &&
    v6.slice(4, 14).every((x) => x === 0) && v6[14] === 0x02 && v6[15] === 0x54
  ) return true;
  return v6[0] === 0xfe && ((v6[1] ?? 0) & 0xc0) === 0x80;
}

function isMetadataIPv4(octets: number[]): boolean {
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return octets.every((o) => o === 0);
}

// --- URL + DNS checks ---------------------------------------------------

export type SsrfBlockReason =
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'credentials_not_allowed'
  | 'private_literal'
  | 'internal_name'
  | 'metadata_literal'
  | 'dns_resolution_failed'
  | 'dns_private_address'
  | 'dns_metadata_address'
  | 'redirect_blocked'
  | 'too_many_redirects';

/** Resolves a hostname to all of its addresses; injectable for tests. */
export type DnsLookup = (hostname: string) => Promise<string[]>;

const DEFAULT_DNS_TIMEOUT_MS = 5_000;
const DEFAULT_DNS_MAX_CONCURRENCY = 8;
const DEFAULT_DNS_MAX_QUEUE = 64;

export interface BoundedDnsLookupOptions {
  timeoutMs?: number;
  maxConcurrency?: number;
  maxQueue?: number;
}

/**
 * Wraps a DNS lookup with a per-call deadline and bounded concurrency/queue
 * so stalled resolvers or bursts cannot accumulate unbounded pending work.
 */
export function createBoundedDnsLookup(
  rawLookup: DnsLookup,
  options: BoundedDnsLookupOptions = {},
): DnsLookup {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS;
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_DNS_MAX_CONCURRENCY);
  const maxQueue = Math.max(0, options.maxQueue ?? DEFAULT_DNS_MAX_QUEUE);
  let active = 0;
  const waiters: Array<() => void> = [];

  const release = () => {
    const next = waiters.shift();
    if (next) {
      next();
    } else {
      active -= 1;
    }
  };

  return async (hostname: string): Promise<string[]> => {
    const startedAt = Date.now();
    if (active < maxConcurrency) {
      active += 1;
    } else {
      if (waiters.length >= maxQueue) {
        throw new Error('DNS lookup concurrency queue full');
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onGrant = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const idx = waiters.indexOf(onGrant);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('DNS lookup timed out waiting for slot'));
        }, timeoutMs);
        waiters.push(onGrant);
      });
    }

    const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const lookupPromise = rawLookup(hostname);
      // Prevent unhandled rejection if timeout settles first and lookup later rejects.
      lookupPromise.catch(() => undefined);
      return await Promise.race([
        lookupPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('DNS lookup timed out')), remainingMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release();
    }
  };
}

const defaultDnsLookup: DnsLookup = createBoundedDnsLookup(async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
});

export interface OutboundUrlOptions {
  /** Test/local mode: allow plain HTTP and private destinations. Credentials stay blocked. */
  allowPrivate?: boolean;
  /** Allow plain HTTP even outside allowPrivate (operator-internal surfaces). */
  allowHttp?: boolean;
  /**
   * 'public-only' (default): every destination must be publicly routable.
   * 'metadata-only': private/loopback allowed, metadata/link-local never.
   */
  blockMode?: 'public-only' | 'metadata-only';
}

export type OutboundUrlCheck =
  | { ok: true; url: string; host: string; isIpLiteral: boolean }
  | { ok: false; reason: SsrfBlockReason; message: string };

export type OutboundDeliverableCheck =
  | { ok: true; url: string; host: string; isIpLiteral: boolean; addresses: string[] }
  | { ok: false; reason: SsrfBlockReason; message: string };

const REASON_MESSAGES: Record<SsrfBlockReason, string> = {
  invalid_url: 'Invalid URL',
  scheme_not_allowed: 'URL must use HTTPS',
  credentials_not_allowed: 'URL must not contain credentials',
  private_literal: 'Private or loopback hosts are not allowed',
  internal_name: 'Private or loopback hosts are not allowed',
  metadata_literal: 'Cloud metadata and link-local hosts are not allowed',
  dns_resolution_failed: 'Host could not be resolved to a public address',
  dns_private_address: 'Private or loopback hosts are not allowed',
  dns_metadata_address: 'Host resolves to a cloud metadata or link-local address',
  redirect_blocked: 'Redirect to an unvalidated destination is not allowed',
  too_many_redirects: 'Too many redirects',
};

function blocked(reason: SsrfBlockReason): { ok: false; reason: SsrfBlockReason; message: string } {
  return { ok: false, reason, message: REASON_MESSAGES[reason] };
}

function bareHostname(parsed: URL): string {
  return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isIpLiteralHost(host: string): boolean {
  // A colon only appears in IPv6 literals (incl. zone ids isIP rejects).
  return isIP(host) !== 0 || host.includes(':');
}

function isInternalName(host: string): boolean {
  return (
    host === 'localhost' ||
    host === 'broadcasthost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  );
}

/**
 * Literal (no-network) outbound URL check: scheme, credentials, IP
 * literal classification and internal names. WHATWG URL parsing has
 * already normalized integer/hex/octal IPv4 spellings and IPv6 forms,
 * so the classifier sees canonical addresses.
 */
export function checkOutboundUrl(rawUrl: unknown, options: OutboundUrlOptions = {}): OutboundUrlCheck {
  const { allowPrivate = process.env.NODE_ENV === 'test', allowHttp = false, blockMode = 'public-only' } = options;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return blocked('invalid_url');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return blocked('invalid_url');
  }
  const httpAllowed = allowHttp || allowPrivate;
  if (parsed.protocol !== 'https:' && !(httpAllowed && parsed.protocol === 'http:')) {
    return blocked('scheme_not_allowed');
  }
  if (parsed.username || parsed.password) return blocked('credentials_not_allowed');
  if (!parsed.hostname) return blocked('invalid_url');

  const host = bareHostname(parsed);
  const ipLiteral = isIpLiteralHost(host);
  if (blockMode === 'metadata-only') {
    if (ipLiteral && isMetadataOrLinkLocalIp(host)) return blocked('metadata_literal');
  } else if (!allowPrivate) {
    if (ipLiteral) {
      if (isPrivateOrReservedIp(host)) return blocked('private_literal');
    } else if (isInternalName(host)) {
      return blocked('internal_name');
    }
  }

  parsed.hash = '';
  return { ok: true, url: parsed.toString(), host, isIpLiteral: ipLiteral };
}

/**
 * DNS stage: resolve the host and classify every answer. In
 * public-only mode any non-public answer blocks, and resolution
 * failure/empty blocks (fail closed). In metadata-only mode private
 * answers are permitted but metadata/link-local addresses and invalid
 * or absent DNS answers still block; never re-resolve at connect time.
 */
export async function resolveOutboundAddresses(
  check: Extract<OutboundUrlCheck, { ok: true }>,
  options: OutboundUrlOptions & { lookupImpl?: DnsLookup } = {},
): Promise<OutboundDeliverableCheck> {
  const { allowPrivate = process.env.NODE_ENV === 'test', blockMode = 'public-only', lookupImpl = defaultDnsLookup } = options;
  if (check.isIpLiteral) return { ...check, addresses: [check.host] };
  if (allowPrivate && blockMode === 'public-only') return { ...check, addresses: [] };

  let addresses: unknown;
  try {
    addresses = await lookupImpl(check.host);
  } catch {
    return blocked('dns_resolution_failed');
  }
  if (!Array.isArray(addresses) || addresses.length === 0 || !addresses.every((a) => typeof a === 'string' && isIP(a) !== 0)) {
    return blocked('dns_resolution_failed');
  }
  const list: string[] = addresses;
  if (blockMode === 'metadata-only') {
    if (list.some((address) => isMetadataOrLinkLocalIp(address))) return blocked('dns_metadata_address');
  } else if (list.some((address) => isPrivateOrReservedIp(address))) {
    return blocked('dns_private_address');
  }
  return { ...check, addresses: list };
}

/** Literal check + DNS deliverability check, with validated addresses for pinning. */
export async function checkOutboundUrlDeliverable(
  rawUrl: unknown,
  options: OutboundUrlOptions & { lookupImpl?: DnsLookup } = {},
): Promise<OutboundDeliverableCheck> {
  const literal = checkOutboundUrl(rawUrl, options);
  if (!literal.ok) return literal;
  return resolveOutboundAddresses(literal, options);
}

// --- Observability ------------------------------------------------------

/**
 * Records a blocked outbound attempt through the structured safe
 * logger. Only the surface, reason category and bare hostname are
 * logged — never the full URL (paths/queries can carry tokens) and
 * never credentials.
 */
export function reportSsrfBlock(
  surface: string,
  reason: SsrfBlockReason,
  host: string,
  sink?: (line: string) => void,
): void {
  logEvent('warn', 'ssrf_blocked', { surface, reason, host: host.slice(0, 253) }, sink);
}

function hostOf(rawUrl: string): string {
  try {
    return bareHostname(new URL(rawUrl));
  } catch {
    return '';
  }
}

// --- Pinned transport ---------------------------------------------------

export interface GuardedSenderRequest {
  url: string;
  /** DNS answers validated by the guard; the sender must connect only to these. */
  addresses: string[];
  host: string;
  isIpLiteral: boolean;
  method: string;
  headers: Record<string, string>;
  /** #504: binary bodies (multipart uploads) ride the same pinned sender. */
  body?: string | Uint8Array;
  signal: AbortSignal;
}

export interface GuardedSenderResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
  /** Full header list for adapters rebuilding a fetch Response (#222 MCP fetch). */
  headerEntries?: Array<readonly [string, string]>;
  statusText?: string;
}

export type GuardedSender = (req: GuardedSenderRequest) => Promise<GuardedSenderResponse>;

function nodeResponseBody(stream: AsyncIterable<Buffer>, destroy: () => void): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = stream[Symbol.asyncIterator]();
      return {
        next: () => iterator.next(),
        return: async () => {
          destroy();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function pinnedAttempt(req: GuardedSenderRequest, address: string): Promise<GuardedSenderResponse> {
  const parsed = new URL(req.url);
  const isHttps = parsed.protocol === 'https:';
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
  const headers: Record<string, string> = { ...req.headers, Host: parsed.host };
  if (req.body !== undefined) headers['Content-Length'] = String(typeof req.body === 'string' ? Buffer.byteLength(req.body) : req.body.byteLength);

  return new Promise<GuardedSenderResponse>((resolve, reject) => {
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const clientReq = requestFn(
      {
        host: address,
        port,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        // TLS SNI + certificate validation stay bound to the original
        // hostname, not the pinned address (verified under Bun: a
        // wrong-name certificate is rejected). IP-literal hosts get no
        // SNI and validate against the IP SAN.
        ...(isHttps && !req.isIpLiteral ? { servername: req.host } : {}),
        ...(isHttps ? { rejectUnauthorized: true } : {}),
      },
      (res) => {
        const rawHeaders = res.headers;
        const headerEntries: Array<readonly [string, string]> = [];
        for (const [name, value] of Object.entries(rawHeaders)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const entry of value) headerEntries.push([name, entry]);
          } else {
            headerEntries.push([name, value]);
          }
        }
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headerEntries,
          headers: {
            get: (name: string) => {
              const value = rawHeaders[name.toLowerCase()];
              return Array.isArray(value) ? value.join(', ') : (value ?? null);
            },
          },
          body: nodeResponseBody(res, () => res.destroy()),
        });
      },
    );
    const onAbort = () => {
      const reason: unknown = req.signal.reason;
      const error = reason instanceof Error ? reason : new DOMException('Request aborted', 'AbortError');
      reject(error);
      clientReq.destroy(error);
    };
    clientReq.on('error', (err) => {
      req.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    clientReq.on('close', () => req.signal.removeEventListener('abort', onAbort));
    if (req.signal.aborted) {
      onAbort();
      return;
    }
    req.signal.addEventListener('abort', onAbort, { once: true });
    if (req.body !== undefined) clientReq.write(req.body);
    clientReq.end();
  });
}

/**
 * Default sender: connects directly to a guard-validated address
 * (resolve-then-connect pinning, closing the DNS-rebinding TOCTOU
 * window), preserving TLS SNI/certificate/Host semantics. Addresses
 * are tried in order for safe reads and confirmed pre-send failures.
 * Ambiguous write failures are never replayed. Note: direct
 * connections do not honor HTTP(S)_PROXY env settings — a proxy would
 * re-resolve DNS and defeat pinning.
 */
export const pinnedSender: GuardedSender = async (req) => {
  const addresses = req.addresses.length > 0 ? req.addresses : [req.host];
  let lastError: unknown;
  for (const address of addresses) {
    try {
      return await pinnedAttempt(req, address);
    } catch (err) {
      lastError = err;
      if (req.signal.aborted) throw err;
      const safeRead = req.method === 'GET' || req.method === 'HEAD';
      // Refusal at connect time proves no request reached the peer. Other
      // errors can occur after the remote side applied a write.
      const preSendRefusal = err instanceof Error && 'code' in err && err.code === 'ECONNREFUSED'
        && 'syscall' in err && err.syscall === 'connect';
      if (!safeRead && !preSendRefusal) throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Connection failed');
};

/** Adapts a fetch implementation into a sender (test seam; no pinning). */
export function fetchSender(fetchImpl: typeof fetch): GuardedSender {
  return async (req) => {
    const res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      // Uint8Array<ArrayBufferLike> is not a BodyInit in the lib types; a
      // fresh copy is Uint8Array<ArrayBuffer>, which is.
      body: req.body instanceof Uint8Array ? Uint8Array.from(req.body) : req.body,
      redirect: 'manual',
      signal: req.signal,
    });
    let body: AsyncIterable<Uint8Array> | null = null;
    if (res.body) {
      const reader = res.body.getReader();
      body = {
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              const { done, value } = await reader.read();
              return done ? { done: true, value: undefined } : { done: false, value };
            },
            return: async () => {
              await reader.cancel().catch(() => undefined);
              reader.releaseLock();
              return { done: true, value: undefined };
            },
          };
        },
      };
    }
    return {
      status: res.status,
      statusText: res.statusText,
      headerEntries: [...res.headers.entries()],
      headers: { get: (name: string) => res.headers.get(name) },
      body
    };
  };
}

// --- Guarded fetch ------------------------------------------------------

export type RedirectPolicy = 'webhook' | 'media' | 'none';

export interface GuardedFetchOptions extends OutboundUrlOptions {
  surface: string;
  lookupImpl?: DnsLookup;
  senderImpl?: GuardedSender;
  fetchImpl?: typeof fetch;
  redirectPolicy: RedirectPolicy;
  maxRedirects?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  logSink?: (line: string) => void;
}

export type GuardedFetchResult =
  | {
      ok: true;
      status: number;
      headers: { get(name: string): string | null };
      body: AsyncIterable<Uint8Array> | null;
      finalUrl: string;
      redirectCount: number;
    }
  | { ok: false; reason: SsrfBlockReason; message: string; status?: number };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-wa-signature-256']);

export async function discardBody(body: AsyncIterable<Uint8Array> | null): Promise<void> {
  if (!body) return;
  const iterator = body[Symbol.asyncIterator]();
  await iterator.return?.().catch(() => undefined);
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

/** Stop waiting on an asynchronous operation when the request deadline expires. */
async function awaitWithAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    return await Promise.race([pending, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Sends one outbound request under the SSRF guard: literal + DNS
 * validation before every connection, pinned connect to validated
 * addresses, and manual bounded redirects where every hop is
 * re-validated. Policies: 'webhook' follows only same-origin
 * 307/308 (method/body preserved, signature stays on-origin);
 * 'media' follows GET redirects cross-origin with sensitive headers
 * stripped; 'none' rejects any redirect.
 */
export async function guardedFetch(
  rawUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {},
  options: GuardedFetchOptions,
): Promise<GuardedFetchResult> {
  const method = (init.method ?? 'GET').toUpperCase();
  const maxRedirects = options.maxRedirects ?? (options.redirectPolicy === 'media' ? 5 : 3);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const sender = options.senderImpl ?? (options.fetchImpl ? fetchSender(options.fetchImpl) : pinnedSender);
  const deadline = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  const fail = (reason: SsrfBlockReason, url: string, status?: number): GuardedFetchResult => {
    reportSsrfBlock(options.surface, reason, hostOf(url), options.logSink);
    return { ok: false, reason, message: REASON_MESSAGES[reason], ...(status !== undefined ? { status } : {}) };
  };

  let current = rawUrl;
  let headers: Record<string, string> = { ...init.headers };
  const visited = new Set<string>();

  for (let hop = 0; ; hop++) {
    deadline.throwIfAborted();
    const deliverable = await awaitWithAbort(checkOutboundUrlDeliverable(current, options), deadline);
    deadline.throwIfAborted();
    if (!deliverable.ok) return fail(deliverable.reason, current);
    if (visited.has(deliverable.url)) return fail('too_many_redirects', current);
    visited.add(deliverable.url);

    const response = await sender({
      url: deliverable.url,
      addresses: deliverable.addresses,
      host: deliverable.host,
      isIpLiteral: deliverable.isIpLiteral,
      method,
      headers,
      body: init.body,
      signal: deadline,
    });

    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
    if (!location) {
      return {
        ok: true,
        status: response.status,
        headers: response.headers,
        body: response.body,
        finalUrl: deliverable.url,
        redirectCount: hop,
      };
    }

    let next: URL;
    try {
      next = new URL(location, deliverable.url);
    } catch {
      await discardBody(response.body);
      return fail('redirect_blocked', current, response.status);
    }

    const sameOrigin = next.origin === new URL(deliverable.url).origin;
    const policyAllows =
      options.redirectPolicy === 'webhook'
        ? (response.status === 307 || response.status === 308) && sameOrigin
        : options.redirectPolicy === 'media'
          ? method === 'GET' || method === 'HEAD'
          : false;
    if (!policyAllows) {
      await discardBody(response.body);
      return fail('redirect_blocked', next.toString(), response.status);
    }
    if (hop >= maxRedirects) {
      await discardBody(response.body);
      return fail('too_many_redirects', next.toString(), response.status);
    }

    await discardBody(response.body);
    if (!sameOrigin) headers = stripSensitiveHeaders(headers);
    current = next.toString();
  }
}

/** Reads a guarded response body with a hard cap enforced during transfer. */
export async function readBodyCapped(body: AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new Error(`Response body exceeds ${maxBytes} byte limit`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}
