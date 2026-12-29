import type { Context, Hono } from 'hono';
import { MEDIA_LIMITS, MediaTooLargeError, readRequestBodyTextWithCap } from '../../agent/media-bounds';
import { isRecord } from '../../domain/sqlite-values';
import { emitAuditSafely, type AuditRecorder } from '../../observability/settings-audit';
import type { ChatwootBridge } from './chatwoot-bridge';
import type { ChatwootStore } from './chatwoot-store';
import { validateChatwootSettings } from './chatwoot-types';

/**
 * #504 operator surfaces for the Chatwoot bridge: settings (owner-only,
 * secrets never accepted or returned — token and webhook secret are
 * env-only), bridge status/health, connection test, mirror delivery
 * ledger with redrive, and the inbound reply-back webhook under the
 * auth-exempt `/api/webhooks/` prefix (HMAC-verified in the bridge).
 */
export interface ChatwootRoutesDeps {
  bridge: ChatwootBridge;
  store: ChatwootStore;
  isOwner: (c: Context) => boolean;
  settingsAudit?: AuditRecorder;
}

function parseLimitParam(raw: string | undefined, fallback: number): number {
  const value = Number(raw ?? fallback);
  return Number.isInteger(value) && value >= 1 ? Math.min(value, 200) : fallback;
}

export function registerChatwootRoutes(app: Hono, deps: ChatwootRoutesDeps): void {
  const { bridge, store } = deps;

  app.get('/api/integrations/chatwoot', (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    return c.json({ status: bridge.status() });
  });

  app.put('/api/integrations/chatwoot/settings', async (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Settings object required' }, 400);
    // Secrets are env-only: refuse to persist them even if sent.
    if ('apiToken' in body || 'webhookSecret' in body || 'token' in body || 'secret' in body) {
      return c.json({ error: 'Chatwoot secrets are configured via CHATWOOT_API_TOKEN / CHATWOOT_WEBHOOK_SECRET environment variables, never through settings' }, 400);
    }
    const validated = validateChatwootSettings(body);
    if (!validated.ok) return c.json({ error: validated.error }, 400);
    const before = store.getSettings();
    const after = store.saveSettings(validated.value);
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner',
      resourceType: 'settings',
      resourceId: 'chatwoot',
      action: 'update',
      before,
      after,
      summary: 'Chatwoot bridge settings',
    });
    return c.json({ status: bridge.status() });
  });

  app.post('/api/integrations/chatwoot/test', async (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const result = await bridge.testConnection();
    return c.json({ ...result, status: bridge.status() }, result.ok ? 200 : 502);
  });

  app.post('/api/integrations/chatwoot/drain', async (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const summary = await bridge.drain();
    return c.json({ summary, status: bridge.status() });
  });

  app.get('/api/integrations/chatwoot/deliveries', (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const deliveries = store.listDeliveries(parseLimitParam(c.req.query('limit'), 50));
    return c.json({ deliveries });
  });

  app.post('/api/integrations/chatwoot/deliveries/:id/redrive', (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const delivery = store.redrive(c.req.param('id'));
    if (!delivery) return c.json({ error: 'Delivery not found or not redrivable' }, 404);
    return c.json({ delivery });
  });

  // #504 depth: the sync audit trail (labels/assignment/status/media
  // decisions; details never carry message content).
  app.get('/api/integrations/chatwoot/audit', (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    return c.json({ audit: store.listAudit(parseLimitParam(c.req.query('limit'), 50)) });
  });

  app.post('/api/integrations/chatwoot/redrive-dead', (c) => {
    if (!deps.isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const redriven = store.redriveAllDead();
    return c.json({ redriven, status: bridge.status() });
  });

  app.post('/api/webhooks/chatwoot', async (c) => {
    // WA-022 discipline: bound the untrusted body before verification.
    const cap = Math.min(MEDIA_LIMITS.maxWebhookBodyBytes, 262_144);
    const declaredLength = Number(c.req.header('content-length') ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > cap) {
      return c.json({ error: 'Payload too large' }, 413);
    }
    let rawBody: string;
    try {
      rawBody = await readRequestBodyTextWithCap(c.req.raw, cap);
    } catch (error) {
      if (error instanceof MediaTooLargeError) return c.json({ error: 'Payload too large' }, 413);
      return c.json({ error: 'Could not read request body' }, 400);
    }
    const headers: Record<string, string> = {
      'x-chatwoot-signature': c.req.header('x-chatwoot-signature') ?? '',
      'x-chatwoot-timestamp': c.req.header('x-chatwoot-timestamp') ?? '',
      'x-chatwoot-delivery': c.req.header('x-chatwoot-delivery') ?? '',
    };
    const result = await bridge.handleWebhook(rawBody, headers);
    return c.json({ outcome: result.outcome, ...(result.detail ? { detail: result.detail } : {}) }, result.status);
  });
}
