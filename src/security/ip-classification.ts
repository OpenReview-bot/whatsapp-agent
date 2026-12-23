
// --- SSRF address classification (split out of ssrf-guard.ts for #270) ---------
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
