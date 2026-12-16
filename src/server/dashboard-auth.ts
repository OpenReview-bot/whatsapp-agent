import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from 'hono/bun';
import { hashChatId, logEvent } from '../observability/safe-log';
import { evaluateHostPinning, resolveCookieSecure, resolveHostPinningConfig, type HostPinningConfig } from './host-pinning';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';

const SESSION_COOKIE = 'wa_owner_session';
const SESSION_SECONDS = 12 * 60 * 60;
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

/** #445 M4: the login body is a token and a client id; a few KB is generous and the cap is the fix. */
const LOGIN_BODY_MAX_BYTES = 4 * 1024;

/**
 * #445 M6: who the login throttle counts, and who it may never lock out.
 *
 * Behind a reverse proxy every browser arrives from the proxy's address, so keying the throttle on
 * the transport peer let one attacker's five failures block the owner. A deployment that says it sits
 * behind a proxy gets the forwarded client address instead. Forwarded headers are caller input
 * everywhere else, so they count only when a proxy is declared, and only from that proxy.
 */
export interface LoginPolicy {
  /** Immediate peers whose X-Forwarded-For may be believed. */
  trustedProxies: string[];
  /** Trust the forwarded header from any immediate peer (a single-proxy deployment that cannot name it). */
  trustAnyProxy: boolean;
  /** Peers that are never blocked by the throttle, so the owner keeps a way in. */
  ownerPeers: string[];
}

function parsePeerList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);
}

export function resolveLoginPolicy(env: Record<string, string | undefined> = process.env): LoginPolicy {
  const proxies = parsePeerList(env.AGENT_DASHBOARD_TRUSTED_PROXY);
  const trustAnyProxy = proxies.some((entry) => entry === '1' || entry.toLowerCase() === 'true');
  return {
    trustedProxies: proxies.filter((entry) => entry !== '1' && entry.toLowerCase() !== 'true'),
    trustAnyProxy,
    ownerPeers: parsePeerList(env.AGENT_DASHBOARD_OWNER_PEERS)
  };
}

function isIpLiteral(value: string): boolean {
  const trimmed = value.replace(/^\[|\]$/g, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) {
    return trimmed.split('.').every((part) => Number(part) <= 255);
  }
  return trimmed.length <= 45 && trimmed.includes(':') && /^[0-9a-fA-F:.]+$/.test(trimmed);
}

/**
 * The peer a login attempt is counted against: the transport peer, or the client the trusted proxy
 * reports. A malformed or missing forwarded header falls back to the transport peer, never to a
 * value the caller chose freely.
 */
export function resolveLoginPeer(remoteAddress: string, forwardedFor: string | undefined, policy: LoginPolicy): string {
  const trusted = policy.trustAnyProxy || policy.trustedProxies.includes(remoteAddress);
  if (!trusted) return remoteAddress;
  for (const part of (forwardedFor ?? '').split(',')) {
    const candidate = part.trim();
    if (isIpLiteral(candidate)) return candidate;
  }
  return remoteAddress;
}

function loginPeer(c: Context): string {
  // Only trust the actual transport peer. Forwarded headers are caller input
  // unless a deployment separately establishes a trusted proxy boundary.
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

interface BrowserSession { expiresAt: number; epoch: number }

export interface DashboardAuth {
  (context: Context): boolean;
  /** Only for a currently live browser cookie verified by this registration. */
  browserSessionEpoch(context: Context): number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

export function registerDashboardAuth(
  app: Hono,
  token: string,
  hostPinning?: HostPinningConfig,
  loginPolicy?: LoginPolicy
): DashboardAuth {
  const pinning = hostPinning ?? resolveHostPinningConfig(process.env, { dashboardToken: token });
  const policy = loginPolicy ?? resolveLoginPolicy(process.env);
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
    // #445: an owner peer is throttled by its own failures but never locked out, so a burst from
    // someone else sharing the address cannot take the dashboard away from the owner.
    if (policy.ownerPeers.includes(peer)) return 0;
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
    if (session.expiresAt <= Date.now()) {
      sessions.delete(cookie);
      return undefined;
    }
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
        cookie: getCookie(c, SESSION_COOKIE)
      })
    });
  });

  app.post('/api/auth/session', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!token) return c.json({ authenticated: true });
    const peer = resolveLoginPeer(loginPeer(c), c.req.header('x-forwarded-for'), policy);
    const throttled = (seconds: number) => {
      c.header('Retry-After', String(seconds));
      return c.json({ error: 'Too many login attempts. Try again later.' }, 429);
    };
    const initialRetry = retryAfter(peer, Date.now());
    if (initialRetry > 0) return throttled(initialRetry);
    // #445 M4: the only unauthenticated mutation endpoint buffered up to Bun's default body limit
    // before parsing. Read it capped, and answer 413 rather than spending the memory.
    let payload: unknown = null;
    try {
      payload = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, LOGIN_BODY_MAX_BYTES));
    } catch (err: unknown) {
      if (err instanceof MediaTooLargeError) {
        logEvent('warn', 'dashboard_login_body_too_large', { peer: hashChatId(peer) });
        return c.json({ error: 'Login request too large' }, 413);
      }
      payload = null;
    }
    // Recheck after the asynchronous body read, so concurrent requests cannot
    // all pass the threshold before recording their failed attempts.
    const now = Date.now();
    const retry = retryAfter(peer, now);
    if (retry > 0) return throttled(retry);
    const presented = isRecord(payload) && typeof payload.token === 'string' ? payload.token : null;
    if (presented === null || presented.length > 512 || !matchesToken(presented, token)) {
      recordFailure(peer, now);
      return c.json({ error: 'Invalid owner access token' }, 401);
    }
    loginFailures.delete(peer);

    if (sessionEpochSequence >= SESSION_EPOCH_SPACE - 1) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Owner session unavailable' }, 503);
    }
    for (const [id, current] of sessions) {
      if (current.expiresAt <= Date.now()) sessions.delete(id);
    }
    if (sessions.size >= 64) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) sessions.delete(oldestKey);
    }

    const sessionId = crypto.randomUUID();
    const epoch = SESSION_EPOCH_BASE + ++sessionEpochSequence;
    sessions.set(sessionId, { expiresAt: Date.now() + SESSION_SECONDS * 1000, epoch });
    setCookie(c, SESSION_COOKIE, sessionId, {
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
    const cookie = getCookie(c, SESSION_COOKIE);
    if (cookie) sessions.delete(cookie);
    deleteCookie(c, SESSION_COOKIE, {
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
    '/api/brands/',
    '/api/agent/',
    '/api/v1/',
    '/api/health',
    '/api/healthz',
    '/api/readyz'
  ];

  app.use('/api/*', async (c, next) => {
    if (!token) return next();
    const path = c.req.path;
    if (EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      return next();
    }
    if (!authenticated({
      authorization: c.req.header('authorization'),
      cookie: getCookie(c, SESSION_COOKIE)
    })) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Owner authentication required' }, 401);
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
      cookie: getCookie(context, SESSION_COOKIE)
    });
  });

  return Object.assign((context: Context) => verifiedOwners.has(context), {
    browserSessionEpoch(context: Context): number | undefined {
      if (!verifiedOwners.has(context)) return undefined;
      return readSession(getCookie(context, SESSION_COOKIE))?.epoch;
    },
  });
}
