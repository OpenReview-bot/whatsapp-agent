/**
 * The one way the control plane calls Salla's Merchant API (docs/salla/03 §2).
 *
 * - Pages are read strictly in order (`page=1, 2, 3...`) until `pagination.currentPage` reaches
 *   `pagination.totalPages` or a page comes back empty.
 * - Salla's rate limit headers (`X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`, per
 *   docs.salla.dev) throttle the merchant when two or fewer calls remain, and a 429 waits for
 *   `Retry-After` (2 s when absent) plus a little jitter before trying again.
 * - A 401 refreshes the merchant's token once through the single-flight refresher and replays.
 * - Paths are relative to the configured API base; redirects are refused so a token never follows
 *   one to another host.
 */
import { isRecord } from '../../mcp/records';

const MAX_RATE_RETRIES = 4;
const MAX_THROTTLE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SAFE_PATH = /^\/[A-Za-z0-9/_-]*$/;

export class SallaApiError extends Error {
  constructor(readonly status: number, readonly transient: boolean, message: string) {
    super(message);
    this.name = 'SallaApiError';
  }
}

export interface SallaTokenProvider {
  getValidAccessToken(merchantId: string): Promise<string>;
  refresh(merchantId: string): Promise<string>;
}

export interface SallaApiClientDeps {
  baseUrl: string;
  fetch: typeof fetch;
  tokens: SallaTokenProvider;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export interface SallaRequest {
  method?: 'GET' | 'POST' | 'PUT';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export class SallaApiClient {
  private readonly blockedUntil = new Map<string, number>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: SallaApiClientDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  private url(path: string, query: SallaRequest['query']): string {
    if (!SAFE_PATH.test(path) || path.includes('//')) throw new SallaApiError(0, false, 'Invalid Salla API path');
    const url = new URL(`${this.deps.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
    return url.toString();
  }

  private noteRateLimit(merchantId: string, headers: Headers): void {
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    if (!Number.isFinite(remaining) || remaining > 2) return;
    const reset = Number(headers.get('x-ratelimit-reset'));
    // Reset may be an epoch second or seconds from now; either way the wait is capped at a minute.
    const untilMs = Number.isFinite(reset) && reset > 1e9 ? reset * 1000 : this.now() + (Number.isFinite(reset) && reset > 0 ? reset * 1000 : 1000);
    this.blockedUntil.set(merchantId, Math.min(untilMs, this.now() + MAX_THROTTLE_MS));
  }

  private async waitForBudget(merchantId: string): Promise<void> {
    const until = this.blockedUntil.get(merchantId) ?? 0;
    const wait = until - this.now();
    if (wait > 0) await this.sleep(wait);
    this.blockedUntil.delete(merchantId);
  }

  private async send(merchantId: string, url: string, request: SallaRequest, token: string): Promise<Response> {
    await this.waitForBudget(merchantId);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (request.body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      return await this.deps.fetch(url, {
        method: request.method ?? 'GET',
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new SallaApiError(0, true, 'Salla API did not answer');
    }
  }

  /** One API call, with the throttle, 429 waits and one token refresh on 401. Returns the JSON body. */
  async request(merchantId: string, path: string, request: SallaRequest = {}): Promise<unknown> {
    const url = this.url(path, request.query);
    let token = await this.deps.tokens.getValidAccessToken(merchantId);
    let refreshed = false;
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.send(merchantId, url, request, token);
      this.noteRateLimit(merchantId, response.headers);
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        token = await this.deps.tokens.refresh(merchantId);
        continue;
      }
      if (response.status === 429) {
        if (attempt >= MAX_RATE_RETRIES) throw new SallaApiError(429, true, 'Salla API kept rate limiting');
        const retryAfter = Number(response.headers.get('retry-after'));
        await this.sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2) * 1000 + Math.floor(this.random() * 250));
        continue;
      }
      if (!response.ok) {
        throw new SallaApiError(response.status, response.status >= 500, `Salla API answered HTTP ${response.status}`);
      }
      return response.json().catch(() => null);
    }
  }

  /** Every page of a list endpoint, in order; a failure on any page stops the walk. */
  async *pages(merchantId: string, path: string, perPage: number, query: SallaRequest['query'] = {}): AsyncGenerator<unknown[]> {
    for (let page = 1; page <= 10_000; page += 1) {
      const body = await this.request(merchantId, path, { query: { ...query, page, per_page: perPage } });
      const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
      if (data.length === 0) return;
      yield data;
      const pagination = isRecord(body) && isRecord(body.pagination) ? body.pagination : {};
      const current = Number(pagination.currentPage ?? page);
      const total = Number(pagination.totalPages ?? 0);
      // Without pagination the walk stops at the first empty page.
      if (Number.isFinite(total) && total > 0 && current >= total) return;
    }
  }
}
