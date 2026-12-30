/**
 * #1048: the one HTTP path every built-in commerce connector uses.
 *
 * A GET is retried at most twice on 429/502/503/504, waiting what the store's
 * Retry-After asks (capped at 10 s) or a short jittered backoff, and never past
 * the tool's timeout. Failures read as something the owner can act on, and a
 * Shopify-style `Link: rel="next"` cursor is handed back as `nextPageInfo`.
 */
import { readRequestBodyTextWithCap } from '../../agent/media-bounds';
import { isRecord } from '../records';
import type { ConnectorRuntime } from './runtime';

/** Commerce API answers are small JSON pages; anything bigger is refused, not buffered. */
const COMMERCE_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_RETRIES = 2;
const RETRY_AFTER_CAP_MS = 10_000;
const RETRYABLE = new Set([429, 502, 503, 504]);

const PLATFORM_NAMES: Record<string, string> = {
  salla: 'Salla', zid: 'Zid', shopify: 'Shopify', woocommerce: 'WooCommerce', amazon: 'Amazon',
};

export class CommerceApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'CommerceApiError';
  }
}

/** A plain sentence for the owner; never echoes the store's body, which can carry customer data. */
export function commerceErrorMessage(presetId: string, status: number): string {
  const name = PLATFORM_NAMES[presetId] ?? presetId;
  if (status === 401 || status === 403) {
    return `${name} refused the access token (HTTP ${status}). Reconnect the store in Connections with a fresh token.`;
  }
  if (status === 404) return `${name} has no record with that id (HTTP 404).`;
  if (status === 429) return `${name} is limiting how fast we can call it (HTTP 429). Try again in a minute.`;
  if (status >= 500) return `${name} is having trouble right now (HTTP ${status}). Try again shortly.`;
  return `${name} API returned HTTP ${status}.`;
}

/** Retry-After as seconds or an HTTP date, in ms; undefined when absent or unreadable. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d{1,6}$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** The `page_info` of a `Link: <...>; rel="next"` header, as Shopify sends it. */
export function nextPageInfo(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    if (!/rel="?next"?/.test(part)) continue;
    const url = /<([^>]{1,2048})>/.exec(part)?.[1];
    if (!url) continue;
    try {
      return new URL(url).searchParams.get('page_info') ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export type CommerceQuery = Record<string, string | number | undefined>;

export interface CommerceHttpOptions {
  runtime: ConnectorRuntime;
  guardedFetch: typeof fetch;
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export function createCommerceHttp(options: CommerceHttpOptions) {
  const { runtime, guardedFetch, timeoutMs } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;

  const send = async (url: string, signal: AbortSignal): Promise<Response> => guardedFetch(url, {
    method: 'GET',
    headers: runtime.authHeaders ? { ...runtime.headers, ...await runtime.authHeaders() } : runtime.headers,
    redirect: 'error',
    signal,
  });

  const get = async (path: string, query?: CommerceQuery): Promise<unknown> => {
    const url = new URL(`${runtime.baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      const response = await send(url.toString(), AbortSignal.timeout(Math.max(1, deadline - Date.now())));
      // The store's answer is read with a cap, so a huge or endless body cannot exhaust memory.
      const text = await readRequestBodyTextWithCap(response, COMMERCE_RESPONSE_MAX_BYTES);
      if (response.ok) return parseBody(text, nextPageInfo(response.headers.get('link')));
      if (response.status === 401 || response.status === 403) runtime.onAuthRejected?.();
      const wait = retryAfterMs(response.headers.get('retry-after')) ?? 500 * 2 ** attempt + Math.floor(random() * 250);
      const retry = RETRYABLE.has(response.status) && attempt < MAX_RETRIES &&
        wait <= RETRY_AFTER_CAP_MS && Date.now() + wait < deadline - 1_000;
      if (!retry) throw new CommerceApiError(response.status, commerceErrorMessage(runtime.presetId, response.status));
      await sleep(wait);
    }
  };

  const ping = async (pingTimeoutMs: number): Promise<void> => {
    const response = await send(`${runtime.baseUrl}${runtime.pingPath}`, AbortSignal.timeout(pingTimeoutMs));
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) runtime.onAuthRejected?.();
      throw new CommerceApiError(response.status, commerceErrorMessage(runtime.presetId, response.status));
    }
  };

  return { get, ping };
}

function parseBody(text: string, pageInfo: string | undefined): unknown {
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!pageInfo) return body;
  // The cursor goes first, so an output cap that keeps only the start of a big page still keeps it.
  if (!isRecord(body)) return { nextPageInfo: pageInfo, data: body };
  const paged: Record<string, unknown> = { nextPageInfo: pageInfo, ...body };
  paged.nextPageInfo = pageInfo;
  return paged;
}
