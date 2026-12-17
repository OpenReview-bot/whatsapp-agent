import { createHmac, randomBytes } from 'node:crypto';
import {
  checkOutboundUrl,
  checkOutboundUrlDeliverable,
  guardedFetch,
  reportSsrfBlock,
  type DnsLookup,
  type GuardedSender,
  type SsrfBlockReason,
} from '../security/ssrf-guard';
import { WEBHOOK_EVENTS, type WebhookEndpoint, type WebhookEventName } from './types';

export const WEBHOOK_SECRET_PREFIX = 'whsec_';
const WEBHOOK_TIMEOUT_MS = 5000;
const WEBHOOK_MAX_REDIRECTS = 3;

export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('base64url')}`;
}

export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
  const signed = `${timestamp}.${body}`;
  return `sha256=${createHmac('sha256', secret).update(signed).digest('hex')}`;
}

export function isWebhookEvent(value: unknown): value is WebhookEventName {
  return typeof value === 'string' && (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

export function normalizeWebhookEvents(input: unknown): WebhookEventName[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out: WebhookEventName[] = [];
  for (const item of input) {
    if (!isWebhookEvent(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

// --- SSRF guard (shared implementation in src/security/ssrf-guard) -----
// Webhook URLs are attacker-influenced and this server makes the
// request, so registration and delivery both run the shared guard:
// octet-parsed public-space allowlist, DNS deliverability (every
// answer must be public), pinned connect to the validated addresses
// (no resolve-to-connect TOCTOU window), and bounded same-origin
// 307/308 redirects re-validated per hop.

export { isPrivateOrReservedIp } from '../security/ssrf-guard';
export type { SsrfBlockReason } from '../security/ssrf-guard';

/** Resolves a hostname to all of its addresses; injectable for tests. */
export type WebhookDnsLookup = DnsLookup;

const WEBHOOK_MESSAGES: Partial<Record<SsrfBlockReason, string>> = {
  scheme_not_allowed: 'Webhook URL must use HTTPS',
  credentials_not_allowed: 'Webhook URL must not contain credentials',
  private_literal: 'Private or loopback webhook hosts are not allowed',
  internal_name: 'Private or loopback webhook hosts are not allowed',
  dns_private_address: 'Private or loopback webhook hosts are not allowed',
  dns_resolution_failed: 'Webhook host could not be resolved to a public address',
  redirect_blocked: 'Webhook endpoint redirected to an unvalidated destination',
  too_many_redirects: 'Webhook endpoint redirected too many times',
};

function webhookMessage(reason: SsrfBlockReason): string {
  return WEBHOOK_MESSAGES[reason] ?? 'Webhook URL is not deliverable';
}

export function checkWebhookUrl(
  rawUrl: unknown,
  { allowPrivate = process.env.NODE_ENV === 'test' }: { allowPrivate?: boolean } = {},
): { ok: true; url: string } | { ok: false; message: string } {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, message: 'Webhook URL is required' };
  }
  const check = checkOutboundUrl(rawUrl, { allowPrivate });
  if (!check.ok) {
    return { ok: false, message: check.reason === 'invalid_url' ? 'Invalid webhook URL' : webhookMessage(check.reason) };
  }
  return { ok: true, url: check.url };
}

/**
 * `checkWebhookUrl` plus a DNS deliverability check: the hostname must
 * resolve, and every resolved address must be publicly routable.
 * Blocked attempts are logged by reason category (host only).
 */
export async function checkWebhookUrlDeliverable(
  rawUrl: unknown,
  {
    allowPrivate = process.env.NODE_ENV === 'test',
    lookupImpl,
  }: { allowPrivate?: boolean; lookupImpl?: WebhookDnsLookup } = {},
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, message: 'Webhook URL is required' };
  }
  const check = await checkOutboundUrlDeliverable(rawUrl, { allowPrivate, lookupImpl });
  if (!check.ok) {
    let host = '';
    try {
      host = new URL(rawUrl.trim()).hostname;
    } catch {
      host = '';
    }
    reportSsrfBlock('webhook-registration', check.reason, host);
    return { ok: false, message: check.reason === 'invalid_url' ? 'Invalid webhook URL' : webhookMessage(check.reason) };
  }
  return { ok: true, url: check.url };
}

export interface WebhookDeliveryResult {
  statusCode?: number;
  ok: boolean;
  error?: string;
  /** SSRF guard reason category when the delivery was blocked before/at send. */
  blockReason?: SsrfBlockReason;
  durationMs: number;
}

export interface WebhookDeliveryOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: WebhookDnsLookup;
  senderImpl?: GuardedSender;
  allowPrivate?: boolean;
}

export async function deliverWebhookEvent(
  endpoint: Pick<WebhookEndpoint, 'url'>,
  secret: string,
  event: string,
  payload: Record<string, unknown>,
  fetchImplOrOptions: typeof fetch | WebhookDeliveryOptions = fetch,
): Promise<WebhookDeliveryResult> {
  const started = Date.now();
  const options: WebhookDeliveryOptions =
    typeof fetchImplOrOptions === 'function' ? { fetchImpl: fetchImplOrOptions } : fetchImplOrOptions;

  const timestamp = Math.floor(started / 1000);
  const body = JSON.stringify({ event, timestamp, data: payload });
  const signature = signWebhookPayload(secret, timestamp, body);

  try {
    // Re-validate at delivery time, not just registration: DNS answers
    // change, and a name that was public when registered may resolve
    // inward by the time an event fires. The guard resolves fresh,
    // pins the connection to the validated addresses, and follows
    // only same-origin 307/308 hops after re-validating each one.
    const result = await guardedFetch(
      endpoint.url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WA-Event': event,
          'X-WA-Timestamp': String(timestamp),
          'X-WA-Signature-256': signature,
        },
        body,
      },
      {
        surface: 'webhook-delivery',
        allowPrivate: options.allowPrivate,
        lookupImpl: options.lookupImpl,
        senderImpl: options.senderImpl,
        fetchImpl: options.senderImpl ? undefined : options.fetchImpl,
        redirectPolicy: 'webhook',
        maxRedirects: WEBHOOK_MAX_REDIRECTS,
        timeoutMs: WEBHOOK_TIMEOUT_MS,
      },
    );
    if (!result.ok) {
      return {
        ok: false,
        error: webhookMessage(result.reason),
        blockReason: result.reason,
        ...(result.status !== undefined ? { statusCode: result.status } : {}),
        durationMs: Date.now() - started,
      };
    }
    // The delivery outcome is the status line; cancel the body so the
    // pinned connection closes promptly.
    if (result.body) {
      const iterator = result.body[Symbol.asyncIterator]();
      await iterator.return?.().catch(() => undefined);
    }
    const ok = result.status >= 200 && result.status < 300;
    return {
      statusCode: result.status,
      ok,
      error: ok ? undefined : `HTTP ${result.status}`,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Webhook request failed',
      durationMs: Date.now() - started,
    };
  }
}
