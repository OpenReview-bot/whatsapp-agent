import { createHmac, randomBytes } from 'node:crypto';
import { SALLA_TOKEN_URL } from '../../src/mcp/commerce/salla-oauth';
import { isRecord } from '../../src/mcp/records';
import { DEFAULT_PLAN_BUDGETS_MICRO_USD, type SallaEnabledConfig } from '../../src/salla/config';
import { createSallaControlPlane, type SallaControlPlane } from '../../src/salla/index';
import { resolveMcpSecretBox } from '../../src/mcp/mcp-secret-box';
import { SALLA_WEBHOOK_PATH } from '../../src/salla/webhooks/router';
import { testDataDir } from '../helpers/test-data-dir';

/** Dummy credentials are built at run time so no literal secret lives in the repository. */
export const secret = (label: string) => ['salla', label, randomBytes(12).toString('hex')].join('-');
export const T0 = Date.UTC(2027, 0, 1, 9, 0, 0);
export const API = 'https://api.salla.dev/admin/v2';

export type Route = (url: URL, init: RequestInit | undefined) => Response | undefined;

export interface SallaHarness {
  plane: SallaControlPlane;
  config: SallaEnabledConfig;
  dir: string;
  calls: { method: string; url: string; body: string }[];
  clock: { now: number };
  sleeps: number[];
  routes: Route[];
}

/** Embedded Signup settings for the platform's dummy Meta app. */
export const META_ENV: Readonly<Record<string, string>> = {
  META_EMBEDDED_SIGNUP_ENABLED: '1', META_APP_ID: '1234567890', META_EMBEDDED_SIGNUP_CONFIG_ID: '9876543210',
  META_CLOUD_APP_SECRET: secret('meta-app'),
};

/** A control plane on a fresh data directory with mocked Salla and Meta HTTP; no live network call is made. */
export function makeSallaHarness(name: string): SallaHarness {
  const dir = testDataDir(name);
  const config: SallaEnabledConfig = {
    enabled: true, clientId: 'client-1234', clientSecret: secret('client'), webhookSecret: secret('webhook'),
    tokenKeyHex: randomBytes(32).toString('hex'), apiBaseUrl: API, planBudgetsMicroUsd: DEFAULT_PLAN_BUDGETS_MICRO_USD,
  };
  const calls: SallaHarness['calls'] = [];
  const routes: Route[] = [];
  const sleeps: number[] = [];
  const clock = { now: T0 };
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ method: init?.method ?? 'GET', url: href, body: typeof init?.body === 'string' ? init.body : '' });
    if (href === SALLA_TOKEN_URL) return Response.json({ access_token: secret('access-new'), refresh_token: secret('refresh-new'), expires_in: 1_209_600 });
    const url = new URL(href);
    for (const route of routes) {
      const response = route(url, init);
      if (response) return response;
    }
    if (url.pathname.endsWith('/store/info')) return Response.json({ data: { name: 'متجر العود', domain: 'https://oud.example', currency: 'SAR' } });
    if (init?.method === 'POST' && /\/orders\/\d+\/tags$/.test(url.pathname)) return Response.json({ success: true });
    if (url.pathname.endsWith('/products')) return Response.json({ data: [], pagination: { currentPage: 1, totalPages: 1 } });
    return new Response('not found', { status: 404 });
  };
  const plane = createSallaControlPlane(config, {
    dataDir: dir, fetch: fetcher, now: () => clock.now,
    sleep: async (ms) => { sleeps.push(ms); },
    env: META_ENV, secureCookies: true,
    secretBox: (tenantDir) => resolveMcpSecretBox({ env: {}, dataDir: tenantDir }),
  });
  return { plane, config, dir, calls, clock, sleeps, routes };
}

export function sign(body: string, key: string): string {
  return createHmac('sha256', key).update(body, 'utf8').digest('hex');
}

export async function postWebhook(h: SallaHarness, payload: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const body = JSON.stringify(payload);
  const response = await h.plane.app.request(SALLA_WEBHOOK_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-salla-signature': sign(body, h.config.webhookSecret) }, body,
  });
  const json: unknown = await response.json();
  return { status: response.status, json: isRecord(json) ? json : {} };
}

let sequence = 0;
/** A unique `created_at`, so two deliveries of different events never share a delivery key. */
export function stamp(): string {
  sequence += 1;
  return `2027-01-01 09:${String(Math.floor(sequence / 60) % 60).padStart(2, '0')}:${String(sequence % 60).padStart(2, '0')}`;
}

/**
 * Installs a merchant with fresh tokens on `plan` and runs the worker, so its profile, plan ceiling
 * and catalog pull finish. Growth by default, the first plan that includes every revenue loop.
 */
export async function installMerchant(h: SallaHarness, merchant: number, plan: string | null = 'growth'): Promise<void> {
  await postWebhook(h, {
    event: 'app.store.authorize', merchant, created_at: stamp(),
    data: { access_token: secret('access'), refresh_token: secret('refresh'), expires: Math.floor(T0 / 1000) + 14 * 86_400, scope: 'offline_access products.read orders.read' },
  });
  if (plan) await postWebhook(h, { event: 'app.subscription.started', merchant, created_at: stamp(), data: { plan_name: plan } });
  await h.plane.worker.runOnce();
}

/** Opens a cockpit session for `merchant` through a launch link; returns the Cookie header value. */
export async function openMerchantSession(h: SallaHarness, merchant: number): Promise<string> {
  const { url } = h.plane.sessions.issueLaunchLink(String(merchant));
  const response = await h.plane.app.request(url);
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  if (response.status !== 303 || !cookie.startsWith('fable_salla_session=')) throw new Error(`launch failed with ${response.status}`);
  return cookie;
}

/** A same-origin cockpit request with the merchant's cookie; JSON bodies are encoded for you. */
export async function merchantRequest(
  h: SallaHarness, cookie: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: 'merchant.example', cookie, ...init.headers };
  if (init.body !== undefined) headers['content-type'] ??= 'application/json';
  const response = await h.plane.app.request(`http://merchant.example/api/salla/merchant${path}`, {
    method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const json: unknown = await response.json().catch(() => ({}));
  return { status: response.status, json: isRecord(json) ? json : {} };
}
