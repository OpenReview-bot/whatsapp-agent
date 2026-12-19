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
import type { WebhookEndpoint, WebhookEventName } from './types';
import { isCatalogEvent } from '../domain/event-catalog';
import { classifyWebhookHttpStatus, type FailureClass } from '../domain/failure-classification';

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
  return isCatalogEvent(value);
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
  /** Receiver's Retry-After, parsed to ms, when a 429/503 carried one. */
  retryAfterMs?: number;
  durationMs: number;
}

export interface WebhookDeliveryOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: WebhookDnsLookup;
  senderImpl?: GuardedSender;
  allowPrivate?: boolean;
  /** Stable id of the delivery ledger row; receivers dedupe on it (at-least-once contract). */
  deliveryId?: string;
  /** 1-based attempt number within the delivery's current attempt chain. */
  attempt?: number;
  /** Clock override for the signing timestamp (tests, drain sweeps). */
  nowMs?: number;
}

// --- Durable delivery policy (#453) ------------------------------------
// Inspired by DeskcommCRM `lib/event-log/drain.ts` + `dispatcher.ts`:
// a persisted retry ladder, permanent failures dead-lettered at once,
// and Retry-After honored within a bound (`reenvio-desacelerado.ts`).
// Delivery is at-least-once: every attempt carries the same
// `X-WA-Delivery-Id`, so a receiver can dedupe a retry of an event it
// already processed (e.g. we crashed after it answered 200).

/** Delays before attempts 2..6: 1m / 5m / 15m / 1h / 6h. */
export const WEBHOOK_RETRY_LADDER_MS: readonly number[] = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];
/** Initial attempt + one retry per ladder step. */
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_LADDER_MS.length + 1;
/** Consecutive endpoint failures that trip the circuit-breaker. */
export const WEBHOOK_BREAKER_THRESHOLD = 5;
/** A delivery still undelivered this long after enqueue goes dead. */
export const WEBHOOK_MAX_QUEUE_AGE_MS = 24 * 3_600_000;
/** Retry-After is honored up to this cap. */
export const WEBHOOK_RETRY_AFTER_CAP_MS = 3_600_000;
/** How long a drain worker owns a claimed row before another may reclaim it. */
export const WEBHOOK_CLAIM_LEASE_MS = 30_000;

export type WebhookFailureClass = FailureClass;

/**
 * Permanent = the receiver rejected this delivery in a way no retry can
 * fix (bad request, auth, gone, unprocessable) or the SSRF guard refused
 * the destination itself. Everything else — 429, 5xx, timeouts, network
 * errors, DNS hiccups — is transient: in doubt, retry. The HTTP-status
 * half lives in the shared failure-classification module (#453 fold-in);
 * only the SSRF block-reason rule is delivery-specific.
 */
export function classifyWebhookFailure(statusCode?: number, blockReason?: SsrfBlockReason): WebhookFailureClass {
  if (blockReason) return blockReason === 'dns_resolution_failed' ? 'transient' : 'permanent';
  return classifyWebhookHttpStatus(statusCode);
}

/** Parse a Retry-After header (delta-seconds or HTTP-date) to ms from `nowMs`. */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return undefined;
}

/**
 * Delay before the next attempt after `attemptsSoFar` failed attempts,
 * or undefined when the ladder is exhausted. ±20% jitter spreads
 * retries of many endpoints failing together. A Retry-After from a
 * 429/503 raises (never lowers) the delay, capped at 1h.
 */
export function nextWebhookRetryDelayMs(
  attemptsSoFar: number,
  { retryAfterMs, random = Math.random }: { retryAfterMs?: number; random?: () => number } = {},
): number | undefined {
  const step = WEBHOOK_RETRY_LADDER_MS[attemptsSoFar - 1];
  if (step === undefined) return undefined;
  const jittered = Math.round(step * (0.8 + 0.4 * random()));
  if (retryAfterMs === undefined) return jittered;
  return Math.max(jittered, Math.min(retryAfterMs, WEBHOOK_RETRY_AFTER_CAP_MS));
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

  // Each attempt re-signs with a fresh timestamp: a receiver enforcing a
  // signature freshness window must not reject a legitimate retry.
  const timestamp = Math.floor((options.nowMs ?? started) / 1000);
  // #492: catalog envelopes surface version/occurredAt/source at the body
  // top level too; `data` keeps the legacy payload fields unchanged.
  const envelopeMeta = payload.version === 1 && typeof payload.occurredAt === 'string'
    ? { version: 1, occurredAt: payload.occurredAt, source: payload.source }
    : {};
  const body = JSON.stringify({ event, timestamp, ...envelopeMeta, data: payload });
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
          ...(options.deliveryId ? { 'X-WA-Delivery-Id': options.deliveryId } : {}),
          ...(options.attempt !== undefined ? { 'X-WA-Attempt': String(options.attempt) } : {}),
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
    const retryAfterMs =
      result.status === 429 || result.status === 503
        ? parseRetryAfterMs(result.headers.get('retry-after'), options.nowMs ?? started)
        : undefined;
    return {
      statusCode: result.status,
      ok,
      error: ok ? undefined : `HTTP ${result.status}`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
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
