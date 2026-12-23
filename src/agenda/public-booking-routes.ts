import type { Context, Hono } from 'hono';
import { getConnInfo } from 'hono/bun';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isRecord } from '../domain/sqlite-values';
import { dashboardLoginPeer, readTrustedLoginProxies } from '../server/dashboard-auth';
import { MAX_BODY_BYTES, MIN } from './public-booking-input';
import type { PublicBooking } from './public-booking';

/** HTTP routes for the public booking page (#461). */

export function peerOf(c: Context): string {
  let transport = 'unknown';
  try {
    transport = getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    transport = 'unknown';
  }
  return dashboardLoginPeer(transport, c.req.header('x-forwarded-for'),
    readTrustedLoginProxies(process.env.AGENT_DASHBOARD_TRUSTED_PROXY));
}

export function statusFor(error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'):
  400 | 404 | 409 | 429 | 503 {
  return error === 'not_found' ? 404 : error === 'invalid' ? 400
    : error === 'rate_limited' ? 429 : error === 'calendar_unverified' ? 503 : 409;
}

export function errorBody(error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'): { error: string } {
  return {
    error: error === 'not_found' ? 'Not found'
      : error === 'calendar_unverified' ? 'temporarily_unavailable' : error,
  };
}

/** Bounded JSON read (FL-072): declared length pre-check + capped stream. */
export async function readPublicJson(c: Context): Promise<{ tooLarge: boolean; body: Record<string, unknown> | null }> {
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return { tooLarge: true, body: null };
  try {
    const parsed: unknown = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, MAX_BODY_BYTES));
    return { tooLarge: false, body: isRecord(parsed) ? parsed : null };
  } catch (err) {
    return { tooLarge: err instanceof MediaTooLargeError, body: null };
  }
}

export function rangeOf(c: Context): { fromMs: number; toMs: number } | null {
  const fromMs = Number(c.req.query('fromMs'));
  const toMs = Number(c.req.query('toMs'));
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs <= fromMs ||
      toMs - fromMs > 7 * 24 * 60 * MIN) return null;
  return { fromMs, toMs };
}

export function registerPublicBookingRoutes(app: Hono, booking: PublicBooking): void {
  app.use('/api/public/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const retry = booking.guardPeer(peerOf(c), c.req.method === 'GET' ? 'read' : 'write');
    if (retry) {
      c.header('Retry-After', String(retry));
      return c.json({ error: 'rate_limited' }, 429);
    }
    await next();
    return undefined;
  });

  app.post('/api/public/booking/:slug/waitlist', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body) return c.json({ error: 'invalid' }, 400);
    const result = await booking.joinWaitlist(c.req.param('slug'), body, peerOf(c));
    if (!result.ok) {
      if (result.retryAfterSec) c.header('Retry-After', String(result.retryAfterSec));
      return c.json(errorBody(result.error), statusFor(result.error));
    }
    return c.json({ token: result.token, waitlist: result.waitlist }, 201);
  });

  app.get('/api/public/booking/waitlist/:token', (c) => {
    const view = booking.waitlistView(c.req.param('token'));
    return view ? c.json({ waitlist: view }) : c.json({ error: 'Not found' }, 404);
  });

  app.post('/api/public/booking/waitlist/:token/claim', async (c) => {
    const result = await booking.claimWaitlist(c.req.param('token'));
    return result.ok ? c.json({ booking: result.booking, token: result.token })
      : c.json(errorBody(result.error), statusFor(result.error));
  });

  app.post('/api/public/booking/waitlist/:token/leave', async (c) => {
    const result = await booking.leaveWaitlist(c.req.param('token'));
    return result.ok ? c.json({ waitlist: result.waitlist })
      : c.json(errorBody(result.error), statusFor(result.error));
  });

  app.get('/api/public/booking/:slug', (c) => {
    const page = booking.publicPage(c.req.param('slug'));
    return page ? c.json({ page }) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/api/public/booking/:slug/slots', async (c) => {
    const range = rangeOf(c);
    if (!range) return c.json({ error: 'invalid' }, 400);
    const result = await booking.publicSlots(c.req.param('slug'), range.fromMs, range.toMs);
    if (!result) return c.json({ error: 'Not found' }, 404);
    if (result.status === 'sync_stale') return c.json({ error: 'temporarily_unavailable' }, 503);
    return c.json(result);
  });

  app.post('/api/public/booking/:slug/hold', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body) return c.json({ error: 'invalid' }, 400);
    const result = await booking.hold(c.req.param('slug'), body, peerOf(c));
    if (!result.ok) {
      if (result.retryAfterSec) c.header('Retry-After', String(result.retryAfterSec));
      return c.json(errorBody(result.error), statusFor(result.error));
    }
    return c.json({ holdId: result.holdId, expiresAtMs: result.expiresAtMs, token: result.token }, 201);
  });

  app.post('/api/public/booking/confirm', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body || typeof body.token !== 'string' || Object.keys(body).length !== 1) {
      return c.json({ error: 'invalid' }, 400);
    }
    const result = await booking.confirm(body.token);
    return result.ok ? c.json({ booking: result.booking })
      : c.json(errorBody(result.error), statusFor(result.error));
  });

  app.get('/api/public/booking/manage/:token', (c) => {
    const view = booking.view(c.req.param('token'));
    return view ? c.json({ booking: view }) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/api/public/booking/manage/:token/slots', async (c) => {
    const range = rangeOf(c);
    if (!range) return c.json({ error: 'invalid' }, 400);
    const result = await booking.slotsForToken(c.req.param('token'), range.fromMs, range.toMs);
    if (!result) return c.json({ error: 'Not found' }, 404);
    if (result.status === 'sync_stale') return c.json({ error: 'temporarily_unavailable' }, 503);
    return c.json(result);
  });

  app.post('/api/public/booking/manage/:token/cancel', async (c) => {
    const result = await booking.cancel(c.req.param('token'));
    return result.ok ? c.json({ booking: result.booking })
      : c.json(errorBody(result.error), statusFor(result.error));
  });

  app.post('/api/public/booking/manage/:token/reschedule', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body || Object.keys(body).length !== 1) return c.json({ error: 'invalid' }, 400);
    const result = await booking.reschedule(c.req.param('token'), body.startMs);
    return result.ok ? c.json({ booking: result.booking, token: result.token })
      : c.json(errorBody(result.error), statusFor(result.error));
  });
}
