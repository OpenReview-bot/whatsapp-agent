import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import {
  isNormalizedEventType,
  isWebhookSourceType,
  type NormalizedEventType,
  type WebhookEndpointRecord,
  type WebhookEventRule,
  type WebhookEventRulesMap,
  type WebhookSourceType,
} from '../webhooks/inbound-webhook-types';
import {
  normalizeCommercePayload,
  normalizePhoneToWhatsAppJid,
  verifyInboundWebhookHmac,
} from '../webhooks/normalizers';
import {
  cloneDefaultEventRules,
  renderWebhookTemplate,
  selectTemplateForEvent,
  WEBHOOK_SOURCE_PRESETS,
} from '../webhooks/templates';
import type { ApiDependencies } from './api-dependencies';

const MAX_INBOUND_WEBHOOK_BYTES = 256 * 1024;
const MAX_MANAGEMENT_BODY_BYTES = 64 * 1024;

export interface InboundWebhookRouteContext {
  isVerifiedDashboardOwner: (c: Context) => boolean;
}

function collectHeaders(c: Context): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  c.req.raw.headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function readBoundedText(c: Context, maxBytes: number): Promise<
  { ok: true; text: string } | { ok: false; response: Response }
> {
  try {
    const text = await readRequestBodyTextWithCap(c.req.raw, maxBytes);
    return { ok: true, text };
  } catch (err) {
    if (err instanceof MediaTooLargeError) {
      return { ok: false, response: c.json({ error: 'Payload too large' }, 413) };
    }
    return { ok: false, response: c.json({ error: 'Unreadable request body' }, 400) };
  }
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseRulesPatch(raw: unknown): WebhookEventRulesMap | undefined {
  if (!isRecord(raw)) return undefined;
  const out: WebhookEventRulesMap = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isNormalizedEventType(key) || !isRecord(value)) continue;
    const delayRaw = Number(value.delaySeconds);
    const delaySeconds = Number.isFinite(delayRaw)
      ? Math.max(0, Math.min(86_400 * 7, Math.floor(delayRaw)))
      : 0;
    const rule: WebhookEventRule = {
      enabled: value.enabled !== false,
      delaySeconds,
      mode: value.mode === 'ai_draft' ? 'ai_draft' : 'template',
      templateAr: typeof value.templateAr === 'string' ? value.templateAr.slice(0, 4000) : '',
      templateEn: typeof value.templateEn === 'string' ? value.templateEn.slice(0, 4000) : '',
    };
    if (typeof value.codTemplateAr === 'string') rule.codTemplateAr = value.codTemplateAr.slice(0, 4000);
    if (typeof value.codTemplateEn === 'string') rule.codTemplateEn = value.codTemplateEn.slice(0, 4000);
    if (typeof value.aiPrompt === 'string') rule.aiPrompt = value.aiPrompt.slice(0, 2000);
    if (typeof value.codConfirmEnabled === 'boolean') rule.codConfirmEnabled = value.codConfirmEnabled;
    out[key] = rule;
  }
  return out;
}

function buildSimulatedPayload(
  sourceType: WebhookSourceType,
  eventType: NormalizedEventType,
  phone: string,
  isCod: boolean,
): Record<string, unknown> {
  const ref = `TEST-${Date.now().toString().slice(-5)}`;
  if (sourceType === 'salla') {
    return {
      event: eventType === 'cart.abandoned' ? 'abandoned.cart' : eventType,
      data: {
        id: ref,
        reference_id: ref,
        payment_method: isCod ? 'cod' : 'mada',
        customer: { first_name: 'عميل', last_name: 'تجريبي', mobile: phone },
        amounts: { total: { amount: 450, currency: 'SAR' } },
        items: [{ name: 'Cotton Hoodie (L)', quantity: 2 }],
        checkout_url: 'https://example-store.com/checkout/test',
        urls: { tracking: 'https://example-store.com/track/test' },
      },
    };
  }
  if (sourceType === 'zid') {
    return {
      event: eventType,
      order: {
        id: ref,
        code: ref,
        payment: { method: { name: isCod ? 'الدفع عند الاستلام' : 'Card', code: isCod ? 'cod' : 'card' } },
        customer: { name: 'عميل تجريبي', mobile: phone },
        order_total: 450,
        currency_code: 'SAR',
        products: [{ name: 'Cotton Hoodie (L)', quantity: 2 }],
        tracking_url: 'https://example-store.com/track/test',
      },
    };
  }
  if (sourceType === 'shopify') {
    return {
      id: ref,
      name: `#${ref}`,
      topic: eventType === 'cart.abandoned' ? 'checkouts/create' : eventType === 'order.shipped' ? 'orders/fulfilled' : 'orders/create',
      currency: 'SAR',
      total_price: '450.00',
      payment_gateway_names: [isCod ? 'Cash on Delivery (COD)' : 'Credit Card'],
      customer: { first_name: 'Test', last_name: 'Customer', phone },
      line_items: [{ title: 'Cotton Hoodie', quantity: 2, variant_title: 'L' }],
      order_status_url: 'https://example-store.com/order/test',
      abandoned_checkout_url: 'https://example-store.com/checkout/test',
    };
  }
  if (sourceType === 'woocommerce') {
    return {
      id: ref,
      number: ref,
      topic: eventType,
      status: eventType === 'order.shipped' ? 'completed' : 'processing',
      currency: 'SAR',
      total: '450.00',
      payment_method: isCod ? 'cod' : 'card',
      payment_method_title: isCod ? 'Cash on delivery' : 'Card',
      billing: { first_name: 'Test', last_name: 'Customer', phone, city: 'Riyadh' },
      line_items: [{ name: 'Cotton Hoodie (L)', quantity: 2 }],
    };
  }
  return {
    eventType,
    externalId: ref,
    referenceNumber: `#${ref}`,
    customerName: 'عميل تجريبي',
    customerPhone: phone,
    totalAmount: 450,
    currency: 'SAR',
    paymentMethod: isCod ? 'cod' : 'card',
    itemsSummary: '2x Cotton Hoodie (L)',
    checkoutOrTrackingUrl: 'https://example-store.com/order/test',
    shippingAddress: 'Riyadh, Olaya St',
  };
}

function enqueueNormalizedEvent(
  endpoint: WebhookEndpointRecord,
  payload: Record<string, unknown>,
  headers: Record<string, string | undefined>,
  deps: Pick<ApiDependencies, 'memoryStore' | 'sse'>,
  opts: { allowDisabledRule?: boolean; keySuffix?: string } = {},
):
  | {
      ok: true;
      ignored?: boolean;
      reason?: string;
      duplicate?: boolean;
      jobId?: string;
      status?: string;
      scheduledAt?: number;
      cancelledAbandonedCount?: number;
      renderedPreview?: string | null;
    }
  | { ok: false; status: 400 | 422; error: string } {
  const normalized = normalizeCommercePayload(endpoint.sourceType, payload, headers);
  if ('error' in normalized) return { ok: false, status: 400, error: normalized.error };

  const phoneResult = normalizePhoneToWhatsAppJid(normalized.customerPhone);
  if (!phoneResult.ok) return { ok: false, status: 422, error: phoneResult.reason };

  const fallbackRule = endpoint.eventRules['order.created'] ?? cloneDefaultEventRules()['order.created'];
  const rule = endpoint.eventRules[normalized.eventType] ?? (opts.allowDisabledRule ? fallbackRule : undefined);
  if (!rule || (!opts.allowDisabledRule && !rule.enabled)) {
    return { ok: true, ignored: true, reason: 'event_rule_disabled' };
  }

  const template = selectTemplateForEvent(rule, normalized, 'ar');
  const renderedMessage = rule.mode === 'ai_draft' ? null : renderWebhookTemplate(template, normalized);
  const renderedPreview = renderWebhookTemplate(template, normalized);
  const suffix = opts.keySuffix ? `:${opts.keySuffix}` : '';
  const idempotencyKey = `${endpoint.sourceType}:${normalized.eventType}:${normalized.externalId}${suffix}`;
  const delayMs = opts.allowDisabledRule ? 0 : rule.delaySeconds * 1000;
  const scheduledAt = Date.now() + delayMs;

  const store = deps.memoryStore.getInboundWebhookStore();
  const enqueued = store.enqueueEvent({
    endpointId: endpoint.id,
    idempotencyKey,
    phoneE164: phoneResult.phoneE164,
    eventType: normalized.eventType,
    normalizedPayload: normalized,
    renderedMessage,
    scheduledAt,
  });

  deps.sse.broadcast('webhook_queue_updated', {
    jobId: enqueued.job.id,
    endpointId: endpoint.id,
    duplicate: enqueued.duplicate,
  });

  return {
    ok: true,
    duplicate: enqueued.duplicate,
    jobId: enqueued.job.id,
    status: enqueued.job.status,
    scheduledAt: enqueued.job.scheduledAt,
    cancelledAbandonedCount: enqueued.cancelledAbandonedCount,
    renderedPreview,
  };
}

export function registerInboundWebhookRoutes(
  app: Hono,
  deps: Pick<ApiDependencies, 'memoryStore' | 'sse'>,
  context: InboundWebhookRouteContext,
): void {
  const requireOwner = (c: Context): Response | null => {
    if (context.isVerifiedDashboardOwner(c)) return null;
    return c.json({ error: 'Owner authentication required', code: 'OWNER_AUTH_REQUIRED' }, 401);
  };

  // Public fast-ack intake (authenticated by secret token + optional HMAC).
  app.post('/api/webhooks/inbound/:token', async (c) => {
    const body = await readBoundedText(c, MAX_INBOUND_WEBHOOK_BYTES);
    if (!body.ok) return body.response;
    const token = c.req.param('token');
    if (!token) return c.json({ error: 'Webhook endpoint not found' }, 404);
    const store = deps.memoryStore.getInboundWebhookStore();
    const endpoint = store.findEndpointByToken(token);
    if (!endpoint || !endpoint.enabled) {
      return c.json({ error: 'Webhook endpoint not found' }, 404);
    }

    const headers = collectHeaders(c);
    try {
      const hmacSecret = store.openHmacSecret(endpoint);
      if (hmacSecret && !verifyInboundWebhookHmac(endpoint.sourceType, hmacSecret, body.text, headers)) {
        return c.json({ error: 'Invalid webhook signature' }, 401);
      }
    } catch (err) {
      logEvent('warn', 'webhook_hmac_open_failed', { endpointId: endpoint.id, error: describeError(err) });
      return c.json({ error: 'Webhook signature verifier unavailable' }, 500);
    }

    const payload = parseJsonObject(body.text);
    if (!payload) return c.json({ error: 'Invalid JSON payload' }, 400);

    const outcome = enqueueNormalizedEvent(endpoint, payload, headers, deps);
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json({ accepted: true, ...outcome }, 202);
  });

  // Owner management routes (queue paths registered before /:id).
  app.get('/api/webhooks/endpoints/queue', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const store = deps.memoryStore.getInboundWebhookStore();
    const limitParam = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(limitParam) ? limitParam : 50;
    return c.json({ jobs: store.listQueue(limit), stats: store.getQueueStats() });
  });

  app.post('/api/webhooks/endpoints/queue/:jobId/retry', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const jobId = c.req.param('jobId');
    if (!jobId) return c.json({ error: 'Missing job id' }, 400);
    const ok = deps.memoryStore.getInboundWebhookStore().retryJobNow(jobId);
    if (!ok) return c.json({ error: 'Job not found or not retryable' }, 404);
    deps.sse.broadcast('webhook_queue_updated', { jobId, status: 'pending' });
    return c.json({ ok: true });
  });

  app.post('/api/webhooks/endpoints/queue/:jobId/cancel', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const jobId = c.req.param('jobId');
    if (!jobId) return c.json({ error: 'Missing job id' }, 400);
    const ok = deps.memoryStore.getInboundWebhookStore().cancelJob(jobId);
    if (!ok) return c.json({ error: 'Job not found or not cancellable' }, 404);
    deps.sse.broadcast('webhook_queue_updated', { jobId, status: 'cancelled' });
    return c.json({ ok: true });
  });

  app.get('/api/webhooks/endpoints', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const store = deps.memoryStore.getInboundWebhookStore();
    return c.json({
      endpoints: store.listEndpoints(),
      stats: store.getQueueStats(),
      presets: WEBHOOK_SOURCE_PRESETS,
    });
  });

  app.post('/api/webhooks/endpoints', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const body = await readBoundedText(c, MAX_MANAGEMENT_BODY_BYTES);
    if (!body.ok) return body.response;
    const data = parseJsonObject(body.text);
    if (!data) return c.json({ error: 'Invalid JSON body' }, 400);
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    const sourceType = data.sourceType;
    if (!name) return c.json({ error: 'Endpoint name is required' }, 400);
    if (!isWebhookSourceType(sourceType)) return c.json({ error: 'Invalid sourceType' }, 400);

    const store = deps.memoryStore.getInboundWebhookStore();
    const created = store.createEndpoint({
      name,
      sourceType,
      hmacSecret: typeof data.hmacSecret === 'string' ? data.hmacSecret : undefined,
      eventRules: parseRulesPatch(data.eventRules) ?? cloneDefaultEventRules(),
      enabled: data.enabled !== false,
    });
    return c.json({
      endpoint: created.summary,
      secretToken: created.secretToken,
      webhookPath: `/api/webhooks/inbound/${created.secretToken}`,
    }, 201);
  });

  app.patch('/api/webhooks/endpoints/:id', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing endpoint id' }, 400);
    const body = await readBoundedText(c, MAX_MANAGEMENT_BODY_BYTES);
    if (!body.ok) return body.response;
    const data = parseJsonObject(body.text);
    if (!data) return c.json({ error: 'Invalid JSON body' }, 400);

    const patch: Parameters<ReturnType<typeof deps.memoryStore.getInboundWebhookStore>['updateEndpoint']>[1] = {};
    if (typeof data.name === 'string' && data.name.trim()) patch.name = data.name;
    if (typeof data.enabled === 'boolean') patch.enabled = data.enabled;
    if (data.hmacSecret === null || typeof data.hmacSecret === 'string') patch.hmacSecret = data.hmacSecret;
    const rules = parseRulesPatch(data.eventRules);
    if (rules) patch.eventRules = rules;

    const updated = deps.memoryStore.getInboundWebhookStore().updateEndpoint(id, patch);
    if (!updated) return c.json({ error: 'Webhook endpoint not found' }, 404);
    return c.json({ endpoint: updated });
  });

  app.post('/api/webhooks/endpoints/:id/rotate-token', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing endpoint id' }, 400);
    const rotated = deps.memoryStore.getInboundWebhookStore().rotateToken(id);
    if (!rotated) return c.json({ error: 'Webhook endpoint not found' }, 404);
    return c.json({
      endpoint: rotated.summary,
      secretToken: rotated.secretToken,
      webhookPath: `/api/webhooks/inbound/${rotated.secretToken}`,
    });
  });

  app.post('/api/webhooks/endpoints/:id/simulate', async (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing endpoint id' }, 400);
    const endpoint = deps.memoryStore.getInboundWebhookStore().getEndpointById(id);
    if (!endpoint) return c.json({ error: 'Webhook endpoint not found' }, 404);
    const body = await readBoundedText(c, MAX_MANAGEMENT_BODY_BYTES);
    if (!body.ok) return body.response;
    const data = parseJsonObject(body.text);
    const phone = typeof data?.phone === 'string' ? data.phone : '';
    if (!phone.trim()) return c.json({ error: 'Test phone number is required' }, 400);
    const eventType = isNormalizedEventType(data?.eventType) ? data.eventType : 'order.created';
    const isCod = data?.isCashOnDelivery !== false;
    const payload = buildSimulatedPayload(endpoint.sourceType, eventType, phone, isCod);
    const outcome = enqueueNormalizedEvent(endpoint, payload, {}, deps, {
      allowDisabledRule: true,
      keySuffix: `sim-${Date.now()}`,
    });
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json({ simulated: true, ...outcome }, 202);
  });

  app.delete('/api/webhooks/endpoints/:id', (c) => {
    const denied = requireOwner(c);
    if (denied) return denied;
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'Missing endpoint id' }, 400);
    const deleted = deps.memoryStore.getInboundWebhookStore().deleteEndpoint(id);
    if (!deleted) return c.json({ error: 'Webhook endpoint not found' }, 404);
    return c.json({ ok: true });
  });
}
