import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import type { FunnelCaptureResult } from '../attribution/funnel-capture';
import type { FunnelEntrySurface } from '../attribution/types';
import { dashboardLoginPeer, readTrustedLoginProxies, requestTransportPeer } from './dashboard-auth';

/**
 * #463 slice b: the public funnel-capture surface. Landing pages (/start, /lp/*)
 * report the ad click they were opened with; the response carries the one-time ref
 * token the page embeds in its WhatsApp handoff. The route is public by design —
 * an ad click arrives with no session — so abuse is bounded instead: a small body
 * cap, strict parameter parsing in the capture layer, a per-client rate window,
 * and a response that reveals nothing beyond the caller's own token.
 */
export interface FunnelCaptureDeps {
  capture: (input: {
    surface: FunnelEntrySurface;
    params: unknown;
    capturedAt: number;
  }) => FunnelCaptureResult;
  /**
   * Proxies allowed to name the client in X-Forwarded-For (same policy as the dashboard login,
   * AGENT_DASHBOARD_TRUSTED_PROXY). Without one, the limiter keys on the transport peer only.
   */
  trustedProxies?: ReadonlySet<string>;
}

const CAPTURE_MAX_BODY_BYTES = 4_096;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_WINDOW = 30;
const RATE_MAX_CLIENTS = 1_024;
const REF_COOKIE = 'wa_attr_ref';
const REF_COOKIE_MAX_AGE_S = 30 * 86_400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function surfaceOf(value: unknown): FunnelEntrySurface {
  return value === 'start' || value === 'lp' || value === 'api' ? value : 'api';
}

/**
 * The rate-limit key: the transport peer, or the address a trusted proxy appended. A client-set
 * X-Forwarded-For from an untrusted peer is ignored, so rotating it buys no fresh allowance.
 */
function clientKey(c: Context, trustedProxies: ReadonlySet<string>): string {
  return dashboardLoginPeer(requestTransportPeer(c), c.req.header('x-forwarded-for'), trustedProxies);
}

/** Fixed-window per-client limiter with bounded memory (O(1) eviction). */
export class FunnelCaptureRateLimiter {
  private readonly windows = new Map<string, { windowStart: number; count: number }>();

  allow(key: string, now = Date.now()): boolean {
    const current = this.windows.get(key);
    if (!current || now - current.windowStart >= RATE_WINDOW_MS) {
      if (this.windows.size >= RATE_MAX_CLIENTS && !current) {
        const oldest = this.windows.keys().next().value;
        if (oldest !== undefined) this.windows.delete(oldest);
      }
      this.windows.set(key, { windowStart: now, count: 1 });
      return true;
    }
    if (current.count >= RATE_MAX_PER_WINDOW) return false;
    current.count += 1;
    return true;
  }
}

function refCookieValue(c: Context): string | undefined {
  const header = c.req.header('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === REF_COOKIE && rest.length) return rest.join('=');
  }
  return undefined;
}

function setRefCookie(c: Context, token: string): void {
  // Not HttpOnly by design: the page script must read the token to embed it in the
  // WhatsApp prefill. The token is a public ref code, not a credential — it is
  // spent on first bind and reveals nothing about the click it names.
  c.header('Set-Cookie', `${REF_COOKIE}=${token}; Path=/; SameSite=Lax; Max-Age=${REF_COOKIE_MAX_AGE_S}`);
}

/**
 * Server-side first-touch capture for landing GETs: a click that arrives in the
 * query string is captured even if the page script never runs. An existing ref
 * cookie wins — first touch keeps the origin, so a later click never overwrites it.
 */
export function funnelCaptureMiddleware(
  deps: FunnelCaptureDeps,
  surface: FunnelEntrySurface,
  limiter: FunnelCaptureRateLimiter = new FunnelCaptureRateLimiter(),
  trustedProxies: ReadonlySet<string> = deps.trustedProxies ?? new Set<string>(),
) {
  return async (c: Context, next: () => Promise<void>): Promise<void> => {
    if (c.req.method === 'GET' && !refCookieValue(c)) {
      const query = c.req.query();
      // Throttled capture skips the write but still serves the page: the landing never breaks.
      if ((query.gclid || query.fbclid || query.ctwa_clid || query.utm_source) && limiter.allow(clientKey(c, trustedProxies))) {
        try {
          const result = deps.capture({ surface, params: query, capturedAt: Date.now() });
          if (result.token) setRefCookie(c, result.token);
        } catch {
          // A capture failure never breaks the landing page.
        }
      }
    }
    await next();
  };
}

export function registerFunnelCaptureRoutes(app: Hono, deps: FunnelCaptureDeps): void {
  // One limiter for every capture write, landing GETs and the POST alike.
  const limiter = new FunnelCaptureRateLimiter();
  const trustedProxies = deps.trustedProxies ?? readTrustedLoginProxies(process.env.AGENT_DASHBOARD_TRUSTED_PROXY);

  app.use('/start*', funnelCaptureMiddleware(deps, 'start', limiter, trustedProxies));
  app.use('/lp/*', funnelCaptureMiddleware(deps, 'lp', limiter, trustedProxies));

  app.post('/api/attribution/funnel-capture', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!limiter.allow(clientKey(c, trustedProxies))) return c.json({ captured: false }, 429);
    let body: unknown;
    try {
      body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, CAPTURE_MAX_BODY_BYTES));
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ captured: false }, 413);
      return c.json({ captured: false }, 400);
    }
    if (!isRecord(body)) return c.json({ captured: false }, 400);
    try {
      const result = deps.capture({
        surface: surfaceOf(body.surface),
        params: body.params,
        capturedAt: Date.now(),
      });
      if (!result.token) return c.json({ captured: false });
      setRefCookie(c, result.token);
      return c.json({ captured: true, token: result.token });
    } catch {
      return c.json({ captured: false }, 503);
    }
  });
}
