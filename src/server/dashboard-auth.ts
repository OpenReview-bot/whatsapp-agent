import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from 'hono/bun';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isRecord } from '../mcp/records';
import { hashChatId, logEvent } from '../observability/safe-log';
import { authorizeExecution, dashboardPrincipal } from '../security/execution-authorization';
import type { ClientTokenStore } from '../security/client-token-store';
import { resolveClientToken } from './client-token-auth';
import { evaluateHostPinning, resolveCookieSecure, resolveHostPinningConfig, type HostPinningConfig } from './host-pinning';

const SESSION_COOKIE = 'wa_owner_session';

/**
 * #219: a process bound to a registered account names its cookie after that account, so two account
 * processes on one host never overwrite or read each other's owner session. Unbound runtimes keep
 * the original name.
 */
export function ownerSessionCookieName(accountId?: string): string {
  return accountId ? `${SESSION_COOKIE}_${accountId.slice(5).replaceAll('-', '').slice(0, 16)}` : SESSION_COOKIE;
}
const SESSION_SECONDS = 12 * 60 * 60;
const SESSION_IDLE_MS = 2 * 60 * 60_000;
const MAX_SESSIONS = 64;
const LOGIN_BODY_LIMIT = 4096;
// Non-secret UI epoch: independent randomness from the cookie, never accepted as proof of access.
const SESSION_EPOCH_SPACE = 2 ** 21;
const SESSION_EPOCH_BASE = randomInt(0, 2 ** 32) * SESSION_EPOCH_SPACE;
let sessionEpochSequence = 0;

const FAILURE_LIMIT = 5;
const FAILURE_IDLE_MS = 15 * 60_000;
const MAX_FAILURE_PEERS = 1024;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;
interface LoginFailures { count: number; lastFailure: number; blockedUntil: number }

/** The adjacent TCP peer of the request, never a client-supplied header. */
export function requestTransportPeer(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function canonicalIp(address: string): string | undefined {
  const version = isIP(address);
  if (!version || address.includes('%')) return undefined;
  if (version === 4) return address;
  const mappedIpv4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mappedIpv4 && isIP(mappedIpv4) === 4) return mappedIpv4;
  return new URL(`http://[${address}]/`).hostname.slice(1, -1);
}

export function readTrustedLoginProxies(value: string | undefined): ReadonlySet<string> {
  const peers = new Set<string>();
  for (const item of (value ?? '').split(',')) {
    const address = canonicalIp(item.trim());
    if (address) peers.add(address);
  }
  return peers;
}

/** The configured proxy must append the actual adjacent client address or overwrite the header. */
export function dashboardLoginPeer(transportPeer: string, forwardedFor: string | undefined, trustedProxies: ReadonlySet<string>): string {
  const peer = canonicalIp(transportPeer) ?? transportPeer;
  if (!trustedProxies.has(peer) || !forwardedFor || forwardedFor.length > 1024) return peer;
  const adjacent = forwardedFor.slice(forwardedFor.lastIndexOf(',') + 1).trim();
  return canonicalIp(adjacent) ?? peer;
}

interface BrowserSession { expiresAt: number; lastSeenAt: number; epoch: number }

function isLiveSession(session: BrowserSession, now: number): boolean {
  return now < session.expiresAt && now - session.lastSeenAt < SESSION_IDLE_MS;
}

export interface DashboardAuth {
  (context: Context): boolean;
  /** Only for a currently live browser cookie verified by this registration. */
  browserSessionEpoch(context: Context): number | undefined;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function matchesToken(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

function isLoopback(host: string, maxDepth = 1): boolean {
  if (maxDepth < 1) return false;
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase());
}

export function assertSafeDashboardBind(host: string, ownerToken: string): void {
  if (!isLoopback(host) && ownerToken.length < 24) {
    throw new Error('AGENT_DASHBOARD_TOKEN of at least 24 characters is required for a non-loopback HOST');
  }
}

// #448 L1: cookie Secure follows the pinned effective origin only. Forwarded
// headers count solely in trusted-proxy mode (inside evaluateHostPinning), so
// a spoofed X-Forwarded-Proto can neither upgrade nor downgrade the cookie.
function resolveCookieSecurity(
  c: { req: { url: string; header: (name: string) => string | undefined } },
  hostPinning: HostPinningConfig,
): boolean {
  const result = evaluateHostPinning({ url: c.req.url, header: (name) => c.req.header(name) }, hostPinning);
  // Host pinning already rejected unpinned hosts before auth routes run; an
  // unpinned evaluation here fails closed to Secure.
  return result.ok ? resolveCookieSecure(result) : true;
}

const appOwnerCheckers = new WeakMap<Hono, (context: Context) => boolean>();
const appOpenLocal = new WeakSet<Hono>();
const appLocalOwner = new WeakSet<Hono>();

export function isAppOwnerSession(app: Hono, context: Context): boolean {
  return appOwnerCheckers.get(app)?.(context) ?? false;
}

export function isAppOpenLocal(app: Hono): boolean {
  return appOpenLocal.has(app);
}

/**
 * Single-user local mode: no dashboard token (so the server is bound to loopback, see
 * assertSafeDashboardBind) and the operator opted in with AGENT_LOCAL_OWNER=true.
 * Same-origin requests then act as the owner without a sign-in; the cross-origin guard
 * in api.ts still refuses browser mutations from any other site.
 */
export function isAppLocalOwner(app: Hono): boolean {
  return appLocalOwner.has(app);
}

export interface DashboardAuthOptions {
  /** #1112: the store of scoped client tokens; without it only the owner is accepted. */
  clientTokens?: () => ClientTokenStore | undefined;
}

export function registerDashboardAuth(
  app: Hono, token: string, hostPinning?: HostPinningConfig, accountId?: string, options: DashboardAuthOptions = {},
): DashboardAuth {
  const sessionCookie = ownerSessionCookieName(accountId);
  const pinning = hostPinning ?? resolveHostPinningConfig(process.env, { dashboardToken: token });
  const trustedLoginProxies = readTrustedLoginProxies(process.env.AGENT_DASHBOARD_TRUSTED_PROXY);
  const sessions = new Map<string, BrowserSession>();
  const verifiedOwners = new WeakSet<Context>();
  const loginFailures = new Map<string, LoginFailures>();

  function readFailures(peer: string, now: number): LoginFailures | undefined {
    const record = loginFailures.get(peer);
    if (record && now - record.lastFailure >= FAILURE_IDLE_MS) {
      loginFailures.delete(peer);
      return undefined;
    }
    return record;
  }

  function retryAfter(peer: string, now: number): number {
    const record = readFailures(peer, now);
    if (!record) return 0;
    return Math.max(0, Math.ceil((record.blockedUntil - now) / 1000));
  }

  function recordFailure(peer: string, now: number): void {
    if (!loginFailures.has(peer) && loginFailures.size >= MAX_FAILURE_PEERS) {
      for (const [key, record] of loginFailures) {
        if (now - record.lastFailure >= FAILURE_IDLE_MS || (record.blockedUntil <= now && record.count < FAILURE_LIMIT)) {
          loginFailures.delete(key);
          if (loginFailures.size < MAX_FAILURE_PEERS) break;
        }
      }
      if (loginFailures.size >= MAX_FAILURE_PEERS) {
        const oldestKey = loginFailures.keys().next().value;
        if (oldestKey !== undefined) loginFailures.delete(oldestKey);
      }
    }
    const count = Math.min((readFailures(peer, now)?.count ?? 0) + 1, FAILURE_LIMIT + 4);
    const delay = count < FAILURE_LIMIT ? 0
      : Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (count - FAILURE_LIMIT));
    loginFailures.set(peer, { count, lastFailure: now, blockedUntil: now + delay });
    logEvent('warn', 'dashboard_login_failed', { peer: hashChatId(peer), failures: count });
  }


  function readSession(cookie: string | undefined): BrowserSession | undefined {
    if (!cookie) return undefined;
    const session = sessions.get(cookie);
    if (!session) return undefined;
    const now = Date.now();
    if (!isLiveSession(session, now)) {
      sessions.delete(cookie);
      return undefined;
    }
    session.lastSeenAt = Math.max(session.lastSeenAt, now);
    return session;
  }

  function authenticated(headers: { authorization?: string; cookie?: string }, maxDepth = 1): boolean {
    if (maxDepth < 1) return false;
    const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? '');
    return (bearer?.[1] !== undefined && matchesToken(bearer[1], token)) ||
      readSession(headers.cookie) !== undefined;
  }

  app.get('/api/auth/status', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      required: Boolean(token),
      authenticated: !token || authenticated({
        authorization: c.req.header('authorization'),
        cookie: getCookie(c, sessionCookie)
      })
    });
  });

  app.post('/api/auth/session', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!token) return c.json({ authenticated: true });
    const peer = dashboardLoginPeer(requestTransportPeer(c), c.req.header('x-forwarded-for'), trustedLoginProxies);
    const throttled = (seconds: number) => {
      c.header('Retry-After', String(seconds));
      return c.json({ error: 'Too many login attempts. Try again later.' }, 429);
    };
    const initialRetry = retryAfter(peer, Date.now());
    if (initialRetry > 0) return throttled(initialRetry);
    let payload: unknown;
    try {
      payload = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, LOGIN_BODY_LIMIT));
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Login request too large' }, 413);
      payload = null;
    }
    // Recheck after the asynchronous body read, so concurrent requests cannot
    // all pass the threshold before recording their failed attempts.
    const now = Date.now();
    const retry = retryAfter(peer, now);
    if (retry > 0) return throttled(retry);
    if (!isRecord(payload) || typeof payload.token !== 'string' || payload.token.length > 512 ||
        !matchesToken(payload.token, token)) {
      recordFailure(peer, now);
      return c.json({ error: 'Invalid owner access token' }, 401);
    }
    loginFailures.delete(peer);

    if (sessionEpochSequence >= SESSION_EPOCH_SPACE - 1) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Owner session unavailable' }, 503);
    }
    let leastRecent: { id: string; at: number } | undefined;
    for (const [id, current] of sessions) {
      if (!isLiveSession(current, now)) {
        sessions.delete(id);
      } else if (!leastRecent || current.lastSeenAt < leastRecent.at) {
        leastRecent = { id, at: current.lastSeenAt };
      }
    }
    if (sessions.size >= MAX_SESSIONS && leastRecent) sessions.delete(leastRecent.id);

    const sessionId = crypto.randomUUID();
    const epoch = SESSION_EPOCH_BASE + ++sessionEpochSequence;
    sessions.set(sessionId, { expiresAt: now + SESSION_SECONDS * 1000, lastSeenAt: now, epoch });
    setCookie(c, sessionCookie, sessionId, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: resolveCookieSecurity(c, pinning),
      path: '/api',
      maxAge: SESSION_SECONDS
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ authenticated: true });
  });

  app.delete('/api/auth/session', (c) => {
    const cookie = getCookie(c, sessionCookie);
    if (cookie) sessions.delete(cookie);
    deleteCookie(c, sessionCookie, {
      path: '/api',
      httpOnly: true,
      sameSite: 'Strict',
      secure: resolveCookieSecurity(c, pinning)
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ authenticated: false });
  });

  const EXEMPT_PREFIXES = [
    '/api/auth/',
    '/api/webhooks/',
    '/api/funnel/',
    // #463 slice b: landing pages report ad clicks with no session; the route
    // authorizes by rate bound + strict parsing, never by owner credential.
    '/api/attribution/funnel-capture',
    '/api/brands/',
    '/api/agent/',
    // #461: public booking pages authorize per-request (slug enabled +
    // signed manage token + rate limits), never by owner session.
    '/api/public/',
    '/api/v1/',
    '/api/health',
    '/api/healthz',
    '/api/readyz'
  ];
  // The OAuth provider redirects the browser here cross-site, and the SameSite=Strict owner cookie
  // does not ride on that redirect. The route authorizes by the single-use OAuth state instead, so
  // only this exact GET is exempt; every other MCP route stays owner-only.
  const EXEMPT_EXACT_GET = new Set(['/api/mcp/external/oauth/callback']);

  app.use('/api/*', async (c, next) => {
    if (!token) return next();
    const path = c.req.path;
    if (EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      return next();
    }
    if (c.req.method === 'GET' && EXEMPT_EXACT_GET.has(path)) return next();
    const client = options.clientTokens
      ? resolveClientToken(c, requestTransportPeer(c), { tokens: options.clientTokens, accountId, trustedProxies: trustedLoginProxies })
      : { kind: 'none' as const };
    if (client.kind !== 'none') {
      c.header('Cache-Control', 'no-store');
      if (client.kind === 'insecure_transport') {
        return c.json({ error: 'Client tokens are accepted only over HTTPS or from this machine', code: 'insecure_transport' }, 403);
      }
      if (client.kind === 'unauthenticated') return c.json({ error: 'Owner authentication required' }, 401);
      const scoped = authorizeExecution(client.principal, { surface: 'rest', method: c.req.method, path });
      if (!scoped.allowed) return c.json({ error: scoped.message, code: scoped.code }, 403);
      return next();
    }
    if (!authenticated({
      authorization: c.req.header('authorization'),
      cookie: getCookie(c, sessionCookie)
    })) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Owner authentication required' }, 401);
    }
    // #205 slice 2: the authenticated session resolves to a principal and
    // asks the shared execution gate, like MCP and v1 do.
    const principal = dashboardPrincipal(true);
    const decision = principal
      ? authorizeExecution(principal, { surface: 'rest', method: c.req.method, path })
      : undefined;
    if (!decision?.allowed) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: decision?.message ?? 'Not permitted', code: decision?.code ?? 'surface_not_permitted' }, 403);
    }
    verifiedOwners.add(c);
    return next();
  });

  if (!token) appOpenLocal.add(app);
  if (!token && process.env.AGENT_LOCAL_OWNER === 'true') appLocalOwner.add(app);
  appOwnerCheckers.set(app, (context: Context) => {
    if (!token) return false;
    return verifiedOwners.has(context) || authenticated({
      authorization: context.req.header('authorization'),
      cookie: getCookie(context, sessionCookie)
    });
  });

  return Object.assign((context: Context) => verifiedOwners.has(context), {
    browserSessionEpoch(context: Context): number | undefined {
      if (!verifiedOwners.has(context)) return undefined;
      return readSession(getCookie(context, sessionCookie))?.epoch;
    },
  });
}
