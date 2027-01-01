/**
 * `POST /api/salla/webhooks` (docs/salla/02 §5.1).
 *
 * The body is read with a hard byte cap before anything else (FL-072), the signature is checked
 * over that raw text, and only then is it parsed. A verified delivery is stored in one SQLite
 * transaction (authorize tokens sealed, everything else masked) and acknowledged at once; no Salla
 * API or model call runs inside the request. A repeat of a stored delivery answers 200 with
 * `duplicate: true` and changes nothing. Every refusal answers before any write.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../../agent/media-bounds';
import { logEvent } from '../../observability/safe-log';
import type { SallaControlStore } from '../db/repository';
import { acceptAuthorize } from '../auth/easy-mode-handler';
import type { SallaTenantProvisioner } from '../auth/tenant-provisioner';
import { verifySallaWebhook } from '../security/webhook-signature';
import { parseSallaEnvelope } from './envelope';

export const SALLA_WEBHOOK_PATH = '/api/salla/webhooks';
export const MAX_SALLA_WEBHOOK_BYTES = 256 * 1024;

export interface SallaWebhookRouteDeps {
  store: SallaControlStore;
  provisioner: SallaTenantProvisioner;
  webhookSecret: string;
  worker: { wake(): void };
  now?: () => number;
}

/** The raw body text, or undefined when it is over the cap. */
async function readCappedBody(c: Context): Promise<string | undefined> {
  const declared = Number(c.req.header('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_SALLA_WEBHOOK_BYTES) return undefined;
  try {
    return await readRequestBodyTextWithCap(c.req.raw, MAX_SALLA_WEBHOOK_BYTES);
  } catch (error) {
    if (error instanceof MediaTooLargeError) return undefined;
    throw error;
  }
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    return undefined;
  }
}

export function registerSallaWebhookRoutes(app: Hono, deps: SallaWebhookRouteDeps): void {
  const now = deps.now ?? Date.now;
  app.post(SALLA_WEBHOOK_PATH, async (c) => {
    const rawBody = await readCappedBody(c);
    if (rawBody === undefined) return c.json({ ok: false, error: 'payload_too_large' }, 413);
    const verified = verifySallaWebhook((name) => c.req.header(name), rawBody, deps.webhookSecret);
    if (!verified.ok) return c.json({ ok: false, error: verified.error }, 401);
    const parsed = parseSallaEnvelope(parseJson(rawBody));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);
    const { envelope, grant } = parsed;
    let inserted: boolean;
    try {
      inserted = grant
        ? acceptAuthorize(deps, envelope, grant, now()).inserted
        : deps.store.insertReceipt({
          deliveryKey: envelope.deliveryKey, merchantId: envelope.merchantId, eventName: envelope.event,
          payload: envelope.scrubbed, customerPhone: envelope.customerPhone,
        }, now()).inserted;
    } catch (error) {
      logEvent('error', 'salla_webhook_ingest_failed', { event: envelope.event, reason: error instanceof Error ? error.name : 'unknown' });
      return c.json({ ok: false, error: 'ingest_failed' }, 500);
    }
    if (!inserted) return c.json({ ok: true, duplicate: true });
    deps.worker.wake();
    return c.json({ ok: true, deliveryKey: envelope.deliveryKey });
  });
}
