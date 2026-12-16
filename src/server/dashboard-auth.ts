import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from 'hono/bun';
import { hashChatId, logEvent } from '../observability/safe-log';
import { evaluateHostPinning, resolveCookieSecure, resolveHostPinningConfig, type HostPinningConfig } from './host-pinning';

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

function loginPeer(c: Context): string {
  // Only trust the actual transport peer. Forwarded headers are caller input
  // unless a deployment separately establishes a trusted proxy boundary.
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * #448 L8: a session lives 12 hours at most and dies after 2 hours without a request, so a cookie
 * left on a shared machine does not stay usable for the rest of the day.
 */
const SESSION_IDLE_MS = 2 * 60 * 60_000;
const MAX_SESSIONS = 64;
interface BrowserSession { expiresAt: number; lastSeenAt: number; epoch: number }

/** True while the session is inside both its absolute life and its idle window. */
export function sessionIsLive(session: { expiresAt: number; lastSeenAt: number }, now: number): boolean {
  return session.expiresAt > now && now - session.lastSeenAt < SESSION_IDLE_MS;
}

/**
 * Makes room for one more session: expired ones first, then the longest-idle one. Never the session
 * that just signed in, so a burst of logins cannot evict the browser using the dashboard.
 */
export function evictSessions(
  sessions: Map<string, { expiresAt: number; lastSeenAt: number }>,
  now: number,
  keep: string | null,
  cap: number = MAX_SESSIONS
): void {
  for (const [id, session] of sessions) {
    if (id !== keep && !sessionIsLive(session, now)) sessions.delete(id);
  }
  while (sessions.size >= cap) {
    let oldestId: string | null = null;
    let oldestSeen = Number.POSITIVE_INFINITY;
    for (const [id, session] of sessions) {
      if (id === keep) continue;
      if (session.lastSeenAt < oldestSeen) {
        oldestSeen = session.lastSeenAt;
        oldestId = id;
      }
    }
    if (oldestId === null) return;
    sessions.delete(oldestId);
  }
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

export function registerDashboardAuth(app: Hono, token: string, hostPinning?: HostPinningConfig): DashboardAuth {
  const pinning = hostPinning ?? resolveHostPinningConfig(process.env, { dashboardToken: token });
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
    if (!sessionIsLive(session, now)) {
      sessions.delete(cookie);
      return undefined;
    }
    session.lastSeenAt = now;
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
    const peer = loginPeer(c);
    const throttled = (seconds: number) => {
      c.header('Retry-After', String(seconds));
      return c.json({ error: 'Too many login attempts. Try again later.' }, 429);
    };
    const initialRetry = retryAfter(peer, Date.now());
    if (initialRetry > 0) return throttled(initialRetry);
    const payload = await c.req.json().catch(() => null);
    // Recheck after the asynchronous body read, so concurrent requests cannot
    // all pass the threshold before recording their failed attempts.
    const now = Date.now();
    const retry = retryAfter(peer, now);
    if (retry > 0) return throttled(retry);
    if (!payload || typeof payload.token !== 'string' || payload.token.length > 512 ||
        !matchesToken(payload.token, token)) {
      recordFailure(peer, now);
      return c.json({ error: 'Invalid owner access token' }, 401);
    }
    loginFailures.delete(peer);

    if (sessionEpochSequence >= SESSION_EPOCH_SPACE - 1) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Owner session unavailable' }, 503);
    }
    const sessionId = crypto.randomUUID();
    evictSessions(sessions, Date.now(), sessionId);
    const epoch = SESSION_EPOCH_BASE + ++sessionEpochSequence;
    sessions.set(sessionId, { expiresAt: Date.now() + SESSION_SECONDS * 1000, lastSeenAt: Date.now(), epoch });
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
