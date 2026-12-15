import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { WEBHOOK_EVENTS, type WebhookEndpoint, type WebhookEventName } from './types';

export const WEBHOOK_SECRET_PREFIX = 'whsec_';
const WEBHOOK_TIMEOUT_MS = 5000;

export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('base64url')}`;
}

export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
  const signed = `${timestamp}.${body}`;
  return `sha256=${createHmac('sha256', secret).update(signed).digest('hex')}`;
}

export function isWebhookEvent(value: unknown): value is WebhookEventName {
  return typeof value === 'string' && (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

export function normalizeWebhookEvents(input: unknown): WebhookEventName[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out: WebhookEventName[] = [];
  for (const item of input) {
    if (!isWebhookEvent(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

// --- SSRF guard -------------------------------------------------------
// A registered webhook URL is attacker-influenced and this server makes
// the request, so delivery must never reach loopback/private/link-local
// space (e.g. the cloud metadata address 169.254.169.254). Addresses are
// classified from their parsed octets, never string prefixes: the same
// address has many spellings (`::ffff:127.0.0.1` normalizes to
// `::ffff:7f00:1`), and the IPv6 transition prefixes (6to4, NAT64,
// Teredo) embed an IPv4 inside a global-looking prefix. Anything that
// fails to parse is treated as reserved — this is an allowlist of
// publicly routable space, so "unrecognised" means "do not deliver".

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
    // Teredo 2001::/32 embeds a (bit-inverted) client IPv4; deprecated.
    if (b[2] === 0x00 && b[3] === 0x00) return true;
    // Benchmarking 2001:2::/48.
    if (b[2] === 0x00 && b[3] === 0x02) return true;
    // ORCHID 2001:10::/28 and 2001:20::/28 — non-routed identifiers.
    if (b[2] === 0x00 && ((b[3] ?? 0) & 0xf0) === 0x10) return true;
    if (b[2] === 0x00 && ((b[3] ?? 0) & 0xf0) === 0x20) return true;
    // Documentation 2001:db8::/32.
    if (b[2] === 0x0d && b[3] === 0xb8) return true;
  }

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

const PRIVATE_HOST_MESSAGE = 'Private or loopback webhook hosts are not allowed';

function bareHostname(parsed: URL): string {
  return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isIpLiteralHost(host: string): boolean {
  // A colon only appears in IPv6 literals (incl. zone ids isIP rejects).
  return isIP(host) !== 0 || host.includes(':');
}

export function checkWebhookUrl(
  rawUrl: unknown,
  { allowPrivate = process.env.NODE_ENV === 'test' }: { allowPrivate?: boolean } = {},
): { ok: true; url: string } | { ok: false; message: string } {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, message: 'Webhook URL is required' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, message: 'Invalid webhook URL' };
  }
  if (parsed.protocol !== 'https:' && !(allowPrivate && parsed.protocol === 'http:')) {
    return { ok: false, message: 'Webhook URL must use HTTPS' };
  }
  if (!allowPrivate) {
    const host = bareHostname(parsed);
    const blocked = isIpLiteralHost(host)
      ? isPrivateOrReservedIp(host)
      : host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal');
    if (blocked) {
      return { ok: false, message: PRIVATE_HOST_MESSAGE };
    }
  }
  return { ok: true, url: parsed.toString() };
}

/** Resolves a hostname to all of its addresses; injectable for tests. */
export type WebhookDnsLookup = (hostname: string) => Promise<string[]>;

const defaultDnsLookup: WebhookDnsLookup = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
};

/**
 * `checkWebhookUrl` plus a DNS deliverability check: the hostname must
 * resolve, and every resolved address must be publicly routable. This
 * closes the public-name-to-private-address (DNS rebinding at
 * registration/delivery time) gap the literal check cannot see. The
 * residual resolve-to-connect TOCTOU window needs a pinned lookup in
 * the fetch agent and is left as a follow-up.
 */
export async function checkWebhookUrlDeliverable(
  rawUrl: unknown,
  {
    allowPrivate = process.env.NODE_ENV === 'test',
    lookupImpl = defaultDnsLookup,
  }: { allowPrivate?: boolean; lookupImpl?: WebhookDnsLookup } = {},
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  const literal = checkWebhookUrl(rawUrl, { allowPrivate });
  if (!literal.ok || allowPrivate) return literal;

  const host = bareHostname(new URL(literal.url));
  if (isIpLiteralHost(host)) return literal; // already classified above

  let addresses: string[];
  try {
    addresses = await lookupImpl(host);
  } catch {
    return { ok: false, message: 'Webhook host could not be resolved to a public address' };
  }
  if (addresses.length === 0) {
    return { ok: false, message: 'Webhook host could not be resolved to a public address' };
  }
  if (addresses.some((address) => isPrivateOrReservedIp(address))) {
    return { ok: false, message: PRIVATE_HOST_MESSAGE };
  }
  return literal;
}

export interface WebhookDeliveryResult {
  statusCode?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export interface WebhookDeliveryOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: WebhookDnsLookup;
  allowPrivate?: boolean;
}

export async function deliverWebhookEvent(
  endpoint: Pick<WebhookEndpoint, 'url'>,
  secret: string,
  event: string,
  payload: Record<string, unknown>,
  fetchImplOrOptions: typeof fetch | WebhookDeliveryOptions = fetch,
): Promise<WebhookDeliveryResult> {
  const started = Date.now();
  const options: WebhookDeliveryOptions =
    typeof fetchImplOrOptions === 'function' ? { fetchImpl: fetchImplOrOptions } : fetchImplOrOptions;
  const fetchImpl = options.fetchImpl ?? fetch;

  // Re-validate at delivery time, not just registration: DNS answers
  // change, and a name that was public when registered may resolve
  // inward by the time an event fires.
  const deliverable = await checkWebhookUrlDeliverable(endpoint.url, {
    allowPrivate: options.allowPrivate,
    lookupImpl: options.lookupImpl,
  });
  if (!deliverable.ok) {
    return { ok: false, error: deliverable.message, durationMs: Date.now() - started };
  }

  const timestamp = Math.floor(started / 1000);
  const body = JSON.stringify({ event, timestamp, data: payload });
  const signature = signWebhookPayload(secret, timestamp, body);

  try {
    const res = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-WA-Event': event,
        'X-WA-Timestamp': String(timestamp),
        'X-WA-Signature-256': signature,
      },
      body,
      // A public URL must not 3xx-bounce the delivery inward.
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    return {
      statusCode: res.status,
      ok: res.ok,
      error: res.ok ? undefined : `HTTP ${res.status}`,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Webhook request failed',
      durationMs: Date.now() - started,
    };
  }
}
