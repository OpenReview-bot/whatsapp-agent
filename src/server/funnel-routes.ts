/**
 * Funnel engine routes (scatter-gather and hedged dispatch), moved out of api.ts (#270) with no
 * behavior change. Every route authorizes itself: the owner session, local-owner mode or a valid
 * funnel key; reads also follow open-local mode.
 */
import type { Context, Hono } from 'hono';
import { parseFunnelMethodConfig, type FableFunnelEngine } from '../funnel';
import { readFunnelJson } from './capped-json-body';
import { isAppLocalOwner, isAppOpenLocal, isAppOwnerSession } from './dashboard-auth';

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function funnelDeclaredBodyTooLarge(c: Context, maxBytes: number): boolean {
  return Number(c.req.header('content-length') ?? 0) > maxBytes;
}

function stringRecordValue(value: unknown): Record<string, string> | undefined {
  if (!isRecordValue(value)) return undefined;
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
  return out;
}

export function registerFunnelRoutes(app: Hono, funnelEngine: FableFunnelEngine | undefined): void {
  // Funnel Engine Routes (Scatter-Gather & Hedged Dispatches)
  // #446: /api/funnel/ is exempt from the owner-session middleware
  // because dispatch is a machine API keyed by the funnel API key, so
  // every funnel route authorizes explicitly here: owner session,
  // local-owner mode, or a valid funnel key. Read routes used to be
  // public and exposed target URLs and header names.
  const funnelAuthorized = (c: Context): boolean => {
    if (!funnelEngine) return false;
    if (isAppOwnerSession(app, c) || isAppLocalOwner(app)) return true;
    const authHeader = c.req.header('authorization') || c.req.header('x-api-key');
    const token = authHeader?.replace(/^Bearer\s+/i, '').trim();
    return funnelEngine.registry.validateKey(token);
  };
  // Reads additionally follow the rest of /api in open-local mode (no
  // dashboard token: the server is loopback-bound and every route is
  // local-only), so the cockpit's local contracts keep working.
  // Mutations and dispatch always require owner or key.
  const funnelReadAuthorized = (c: Context): boolean =>
    isAppOpenLocal(app) || funnelAuthorized(c);
  const FUNNEL_MAX_METHOD_BODY_BYTES = 64 * 1024;
  const FUNNEL_MAX_DISPATCH_BODY_BYTES = 256 * 1024;

  app.get('/api/funnel/methods', (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelReadAuthorized(c)) {
      return c.json({ error: 'Unauthorized: funnel owner session or API key required' }, 401);
    }
    // Authenticated route: still never expose per-target credentials.
    const rawMethods = funnelEngine.registry.listMethods();
    const methods = [];
    for (const m of rawMethods) {
      const safeTargets = [];
      for (const t of m.targets ?? []) {
        const { authHeader, headers, ...safe } = t;
        safeTargets.push({
          ...safe,
          hasAuthHeader: Boolean(authHeader),
          headerNames: Object.keys(headers ?? {})
        });
      }
      methods.push({ ...m, targets: safeTargets });
    }
    return c.json({ methods });
  });

  app.post('/api/funnel/methods', async (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized: Invalid funnel API key' }, 401);
    }
    if (funnelDeclaredBodyTooLarge(c, FUNNEL_MAX_METHOD_BODY_BYTES)) {
      return c.json({ error: 'Method configuration exceeds maximum allowable size' }, 413);
    }
    const { tooLarge: methodTooLarge, body } = await readFunnelJson(c, FUNNEL_MAX_METHOD_BODY_BYTES);
    if (methodTooLarge) {
      return c.json({ error: 'Method configuration exceeds maximum allowable size' }, 413);
    }
    if (!body || typeof body.method !== 'string' || !body.method) {
      return c.json({ error: 'Invalid method configuration' }, 400);
    }
    try {
      // parseFunnelMethodConfig + registerMethod validate the full
      // shape and every target URL at runtime (#446).
      funnelEngine.registry.registerMethod(parseFunnelMethodConfig(body));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid method configuration' }, 400);
    }
    return c.json({ status: 'registered', method: body.method });
  });

  app.delete('/api/funnel/methods/:method', (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized: Invalid funnel API key' }, 401);
    }
    const method = c.req.param('method');
    const removed = funnelEngine.registry.unregisterMethod(method);
    if (!removed) {
      return c.json({ error: `Unknown funnel method '${method}'` }, 404);
    }
    return c.json({ status: 'unregistered', method });
  });

  app.post('/api/funnel/dispatch', async (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized: Invalid funnel API key' }, 401);
    }
    if (funnelDeclaredBodyTooLarge(c, FUNNEL_MAX_DISPATCH_BODY_BYTES)) {
      return c.json({ error: 'Dispatch payload exceeds maximum allowable size' }, 413);
    }
    const { tooLarge: dispatchTooLarge, body: parsedBody } = await readFunnelJson(c, FUNNEL_MAX_DISPATCH_BODY_BYTES);
    if (dispatchTooLarge) {
      return c.json({ error: 'Dispatch payload exceeds maximum allowable size' }, 413);
    }
    const body = parsedBody ?? {};
    if (typeof body.method !== 'string' || !body.method) {
      return c.json({ error: 'Missing method parameter' }, 400);
    }
    const receipt = await funnelEngine.dispatch({
      method: body.method,
      payload: isRecordValue(body.payload) ? body.payload : undefined,
      queryParams: stringRecordValue(body.queryParams),
      headers: stringRecordValue(body.headers),
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined
    });
    return c.json(receipt);
  });

  app.get('/api/funnel/stats', (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelReadAuthorized(c)) {
      return c.json({ error: 'Unauthorized: funnel owner session or API key required' }, 401);
    }
    return c.json({
      circuitBreakers: funnelEngine.getCircuitBreakerStats(),
      activeMethodsCount: funnelEngine.registry.listMethods().length
    });
  });

  app.post('/api/funnel/circuit-breaker/reset', async (c) => {
    if (!funnelEngine) {
      return c.json({ error: 'Funnel engine is disabled in this runtime profile' }, 503);
    }
    if (!funnelAuthorized(c)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const body = await c.req.json().catch(() => ({}));
    if (!body.targetId) {
      return c.json({ error: 'Missing targetId' }, 400);
    }
    const reset = funnelEngine.resetCircuitBreaker(body.targetId);
    return c.json({ success: reset, targetId: body.targetId });
  });
}
