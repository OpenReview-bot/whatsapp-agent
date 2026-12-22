import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import type { LeadAdsResult } from '../attribution/lead-ads';
import { metaWebhookChallengeResponse, verifyMetaWebhookSignature } from '../transport/meta-cloud-api';
import { FunnelCaptureRateLimiter } from './funnel-capture-routes';

/**
 * #463: the Lead Ads webhook surface. It is a public Meta webhook, so the
 * bounds come before the trust: the body is capped before parsing and
 * before authentication (FL-072), the signature is verified over the exact
 * bytes with the same helper the WhatsApp Cloud webhook uses, and a
 * per-client rate window bounds abuse. Responses carry counts only — no
 * lead field value ever leaves through this route (FL-087).
 */
export interface LeadAdsRouteDeps {
  verifyToken: string;
  appSecret: string;
  process: (body: unknown) => Promise<LeadAdsResult>;
}

const LEAD_ADS_MAX_BODY_BYTES = 256 * 1024;

function clientKey(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim();
  return first || 'local';
}

export function registerLeadAdsRoutes(app: Hono, deps: LeadAdsRouteDeps): void {
  const limiter = new FunnelCaptureRateLimiter();
  // Serialized dispatch, like the WhatsApp Cloud webhook: simultaneous
  // redeliveries queue instead of racing the leadgen dedupe, so one lead
  // cannot be intaken twice by two requests in flight at once.
  let processing: Promise<unknown> = Promise.resolve();
  const processSerialized = (body: unknown): Promise<LeadAdsResult> => {
    const run = processing.then(() => deps.process(body));
    processing = run.catch(() => undefined);
    return run;
  };

  app.get('/api/webhooks/meta/lead-ads', (c) => {
    return metaWebhookChallengeResponse(c.req.url, deps.verifyToken);
  });

  app.post('/api/webhooks/meta/lead-ads', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!limiter.allow(clientKey(c))) return c.json({ error: 'rate limited' }, 429);
    let raw: string;
    try {
      raw = await readRequestBodyTextWithCap(c.req.raw, LEAD_ADS_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'payload too large' }, 413);
      return c.json({ error: 'unreadable body' }, 400);
    }
    const signature = verifyMetaWebhookSignature(
      Buffer.from(raw, 'utf8'), c.req.header('x-hub-signature-256') ?? null, deps.appSecret
    );
    if (signature !== 'ok') return c.json({ error: 'invalid signature' }, 401);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    try {
      const result = await processSerialized(body);
      return c.json({ received: result.received, intaken: result.intaken });
    } catch {
      // A processing failure must not ack: Meta redelivers, and the leadgen
      // dedupe makes the retry safe.
      return c.json({ error: 'processing failed' }, 503);
    }
  });
}
