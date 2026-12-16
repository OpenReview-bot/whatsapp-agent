import { isIP } from 'node:net';

/**
 * Host pinning for the main listener (#442), mirroring the runtime-attach
 * gateway's authority pin: a request reaches the API only when its Host names
 * a loopback host or an operator-configured host. A DNS-rebinding origin
 * sends the attacker's domain in Host, so it can never match itself into a
 * same-origin pass. Forwarded headers (X-Forwarded-Host/Proto and the
 * RFC 7239 Forwarded header) are honored only in explicit trusted-proxy
 * mode; by default they are ignored for host, origin and cookie decisions
 * (#448 L1).
 */

export interface HostRule {
  hostname: string;
  /** Undefined matches any port; a set port must match exactly. */
  port?: number;
  /** `*.example.com` matches exactly one extra label. */
  wildcard: boolean;
}

export interface HostPinningConfig {
  trustedProxy: boolean;
  rules: HostRule[];
  allowedOrigins: ReadonlySet<string>;
  /** A dashboard token is set: non-loopback IP-literal hosts stay usable. */
  tokenMode: boolean;
}

export interface HostPinningOptions {
  dashboardToken?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  trustedProxy?: boolean;
  bindHost?: string;
}

export type HostPinningResult =
  | {
      ok: true;
      effectiveHostname: string;
      effectiveProto: 'http' | 'https';
      effectiveOrigin: string;
      viaForwarded: boolean;
    }
  | { ok: false; reason: 'malformed_host' | 'host_mismatch' | 'foreign_host' | 'malformed_forwarded_host' | 'forwarded_host_not_allowed' };

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

interface ParsedAuthority {
  hostname: string;
  port?: number;
  authority: string;
}

function defaultPort(proto: string): number {
  return proto === 'https' ? 443 : 80;
}

function stripTrailingDot(hostname: string): string {
  return hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
}

/** Bare hostname from a parsed URL: no IPv6 brackets, no trailing dot. */
function bareHostname(url: URL): string {
  return stripTrailingDot(url.hostname.replace(/^\[(.*)\]$/, '$1'));
}

/**
 * Parse a Host authority through the WHATWG URL parser so exotic IPv4 forms
 * (127.1, 0x7f000001, 2130706433) normalize to dotted loopback instead of
 * slipping past string checks. Returns null for anything malformed.
 */
export function parseHostAuthority(raw: string | undefined | null, proto = 'http'): ParsedAuthority | null {
  if (raw === undefined || raw === null) return null;
  const value = raw.trim();
  if (!value || value.length > 320 || /[\s,@/\\?#]/.test(value)) return null;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  let url: URL;
  try {
    url = new URL(`${proto === 'https' ? 'https' : 'http'}://${value}`);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const hostname = bareHostname(url);
  if (!hostname || hostname.endsWith('.') || hostname.includes('..')) return null;
  const port = url.port ? Number(url.port) : undefined;
  const authority = port !== undefined && port !== defaultPort(proto)
    ? `${hostname.includes(':') ? `[${hostname}]` : hostname}:${port}`
    : (hostname.includes(':') ? `[${hostname}]` : hostname);
  return { hostname, port, authority };
}

function ipv4Octets(hostname: string): number[] | null {
  if (isIP(hostname) !== 4) return null;
  return hostname.split('.').map(Number);
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = stripTrailingDot(hostname.toLowerCase());
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const octets = ipv4Octets(host);
  if (octets) return octets[0] === 127 || host === '0.0.0.0';
  if (isIP(host) === 6) {
    if (host === '::1' || host === '::') return true;
    // IPv4-mapped loopback, serialized by the URL parser as ::ffff:7f00:1.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const first = parseInt(mapped[1] ?? '', 16) >> 8;
      return first === 127;
    }
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (dotted) return ipv4Octets(dotted[1] ?? '')?.[0] === 127;
  }
  return false;
}

export function isIpLiteralHostname(hostname: string): boolean {
  return isIP(stripTrailingDot(hostname.toLowerCase())) !== 0;
}

function parseHostRule(entry: string, source: string): HostRule {
  const value = entry.trim();
  const wildcard = value.startsWith('*.');
  const bare = wildcard ? value.slice(2) : value;
  // Accept a full origin as an entry too; only its authority is pinned.
  const parsed = parseHostAuthority(bare.includes('://') ? new URL(bare).host : bare);
  if (!parsed) throw new Error(`Invalid ${source} entry: ${entry}`);
  return { hostname: parsed.hostname, port: parsed.port, wildcard };
}

function parseAllowedOrigin(entry: string): string {
  let url: URL;
  try {
    url = new URL(entry.trim());
  } catch {
    throw new Error(`Invalid AGENT_ALLOWED_ORIGINS entry: ${entry}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid AGENT_ALLOWED_ORIGINS entry: ${entry}`);
  }
  return url.origin;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
}

function parseTrustedProxy(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return false;
  const normalized = raw.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(normalized)) return true;
  if (['false', '0', 'no'].includes(normalized)) return false;
  throw new Error(`Invalid AGENT_TRUSTED_PROXY value: ${raw} (use true or false)`);
}

function bindHostRule(bindHost: string | undefined): HostRule | undefined {
  const host = (bindHost ?? '').trim();
  if (!host || host === '0.0.0.0' || host === '::' || host === '*') return undefined;
  const authority = isIP(host) === 6 ? `[${host}]` : host;
  const parsed = parseHostAuthority(authority);
  if (!parsed) throw new Error(`Invalid HOST value: ${bindHost}`);
  return { hostname: parsed.hostname, wildcard: false };
}

export function resolveHostPinningConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: HostPinningOptions = {},
): HostPinningConfig {
  const allowedOrigins = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  for (const entry of options.allowedOrigins ?? splitList(env.AGENT_ALLOWED_ORIGINS)) {
    allowedOrigins.add(parseAllowedOrigin(entry));
  }

  const rules: HostRule[] = [];
  for (const entry of options.allowedHosts ?? splitList(env.AGENT_ALLOWED_HOSTS)) {
    rules.push(parseHostRule(entry, 'AGENT_ALLOWED_HOSTS'));
  }
  for (const origin of allowedOrigins) {
    const url = new URL(origin);
    const hostname = bareHostname(url);
    if (!isLoopbackHostname(hostname)) {
      rules.push({ hostname, port: url.port ? Number(url.port) : undefined, wildcard: false });
    }
  }
  const bindRule = bindHostRule(options.bindHost ?? env.HOST);
  if (bindRule) rules.push(bindRule);

  return {
    trustedProxy: options.trustedProxy ?? parseTrustedProxy(env.AGENT_TRUSTED_PROXY),
    rules,
    allowedOrigins,
    tokenMode: (options.dashboardToken ?? env.AGENT_DASHBOARD_TOKEN ?? '').trim().length > 0,
  };
}

/**
 * A trusted proxy implies the API is reachable beyond loopback, so it needs
 * the same strong-token guarantee as a non-loopback bind.
 */
export function assertTrustedProxyRequiresToken(env: Readonly<Record<string, string | undefined>>): void {
  if (parseTrustedProxy(env.AGENT_TRUSTED_PROXY) && (env.AGENT_DASHBOARD_TOKEN ?? '').length < 24) {
    throw new Error('AGENT_DASHBOARD_TOKEN of at least 24 characters is required when AGENT_TRUSTED_PROXY=true');
  }
}

function ruleMatches(rule: HostRule, hostname: string, effectivePort: number): boolean {
  if (rule.port !== undefined && rule.port !== effectivePort) return false;
  if (!rule.wildcard) return rule.hostname === hostname;
  if (!hostname.endsWith('.' + rule.hostname)) return false;
  const label = hostname.slice(0, -(rule.hostname.length + 1));
  return label.length > 0 && !label.includes('.');
}

function isAllowedHost(hostname: string, effectivePort: number, config: HostPinningConfig): boolean {
  if (isLoopbackHostname(hostname)) return true;
  if (config.rules.some((rule) => ruleMatches(rule, hostname, effectivePort))) return true;
  // Rebinding needs a domain name; an IP-literal Host cannot be a rebound
  // origin, and token mode still requires owner auth for the API.
  return config.tokenMode && isIpLiteralHostname(hostname);
}

function firstHeaderValue(raw: string | undefined): string | undefined {
  const first = raw?.split(',')[0]?.trim();
  return first ? first : undefined;
}

function parseForwardedHeader(raw: string | undefined): { host?: string; proto?: string } {
  const first = raw?.split(',')[0];
  if (!first) return {};
  const params: { host?: string; proto?: string } = {};
  for (const pair of first.split(';')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim().toLowerCase();
    const value = pair.slice(eq + 1).trim().replace(/^"|"$/g, '');
    if (name === 'host' && value) params.host = value;
    if (name === 'proto' && value) params.proto = value.toLowerCase();
  }
  return params;
}

function validProto(raw: string | undefined): 'http' | 'https' | undefined {
  const proto = raw?.trim().toLowerCase();
  return proto === 'http' || proto === 'https' ? proto : undefined;
}

/**
 * Scheme for a directly addressed pinned host: a configured allowed origin
 * for the same host names the browser-facing scheme (the documented proxy
 * shape sets AGENT_ALLOWED_ORIGINS to the public HTTPS origin), otherwise
 * the transport scheme stands.
 */
function configuredOriginProto(hostname: string, effectivePort: number, config: HostPinningConfig): 'http' | 'https' | undefined {
  let fallback: 'http' | 'https' | undefined;
  for (const origin of config.allowedOrigins) {
    const url = new URL(origin);
    if (bareHostname(url) !== hostname) continue;
    const proto = url.protocol === 'https:' ? 'https' : 'http';
    const originPort = url.port ? Number(url.port) : defaultPort(proto);
    if (originPort === effectivePort) return proto;
    fallback ??= proto;
  }
  return fallback;
}

function originFor(hostname: string, port: number | undefined, proto: 'http' | 'https'): string {
  const host = hostname.includes(':') ? `[${hostname}]` : hostname;
  return port !== undefined && port !== defaultPort(proto) ? `${proto}://${host}:${port}` : `${proto}://${host}`;
}

export interface HostPinningRequest {
  url: string;
  header: (name: string) => string | undefined;
}

export function evaluateHostPinning(request: HostPinningRequest, config: HostPinningConfig): HostPinningResult {
  let reqUrl: URL;
  try {
    reqUrl = new URL(request.url);
  } catch {
    return { ok: false, reason: 'malformed_host' };
  }
  const scheme: 'http' | 'https' = reqUrl.protocol === 'https:' ? 'https' : 'http';
  const urlAuthority = parseHostAuthority(reqUrl.host, scheme);
  if (!urlAuthority) return { ok: false, reason: 'malformed_host' };

  const hostHeader = request.header('host');
  if (hostHeader !== undefined && hostHeader.trim() !== '') {
    const parsed = parseHostAuthority(hostHeader, scheme);
    if (!parsed) return { ok: false, reason: 'malformed_host' };
    const sameAuthority = parsed.hostname === urlAuthority.hostname &&
      (parsed.port ?? defaultPort(scheme)) === (urlAuthority.port ?? defaultPort(scheme));
    if (!sameAuthority) return { ok: false, reason: 'host_mismatch' };
  }

  const rawPort = urlAuthority.port ?? defaultPort(scheme);

  if (config.trustedProxy) {
    const forwarded = parseForwardedHeader(request.header('forwarded'));
    const forwardedHost = firstHeaderValue(request.header('x-forwarded-host')) ?? forwarded.host;
    const forwardedProto = validProto(firstHeaderValue(request.header('x-forwarded-proto')) ?? forwarded.proto);
    if (forwardedHost !== undefined) {
      const parsed = parseHostAuthority(forwardedHost, forwardedProto ?? scheme);
      if (!parsed) return { ok: false, reason: 'malformed_forwarded_host' };
      const effectivePort = parsed.port ?? defaultPort(forwardedProto ?? scheme);
      if (!isAllowedHost(parsed.hostname, effectivePort, config)) {
        return { ok: false, reason: 'forwarded_host_not_allowed' };
      }
      const proto = forwardedProto ?? scheme;
      return {
        ok: true,
        effectiveHostname: parsed.hostname,
        effectiveProto: proto,
        effectiveOrigin: originFor(parsed.hostname, parsed.port, proto),
        viaForwarded: true,
      };
    }
    if (!isAllowedHost(urlAuthority.hostname, rawPort, config)) return { ok: false, reason: 'foreign_host' };
    const proto = forwardedProto ?? scheme;
    return {
      ok: true,
      effectiveHostname: urlAuthority.hostname,
      effectiveProto: proto,
      effectiveOrigin: originFor(urlAuthority.hostname, urlAuthority.port, proto),
      viaForwarded: forwardedProto !== undefined,
    };
  }

  if (!isAllowedHost(urlAuthority.hostname, rawPort, config)) return { ok: false, reason: 'foreign_host' };
  const proto = configuredOriginProto(urlAuthority.hostname, rawPort, config) ?? scheme;
  return {
    ok: true,
    effectiveHostname: urlAuthority.hostname,
    effectiveProto: proto,
    effectiveOrigin: originFor(urlAuthority.hostname, urlAuthority.port, proto),
    viaForwarded: false,
  };
}

/**
 * Cookie `Secure` from the pinned effective origin only (#448 L1): HTTPS
 * origins and non-loopback pinned hosts (TLS-terminated deployments) get
 * Secure cookies; plain loopback HTTP stays usable for local development.
 */
export function resolveCookieSecure(result: Extract<HostPinningResult, { ok: true }>): boolean {
  return result.effectiveProto === 'https' || !isLoopbackHostname(result.effectiveHostname);
}
