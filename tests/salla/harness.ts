import { createHmac, randomBytes } from 'node:crypto';
import { SALLA_TOKEN_URL } from '../../src/mcp/commerce/salla-oauth';
import { isRecord } from '../../src/mcp/records';
import { DEFAULT_PLAN_BUDGETS_MICRO_USD, type SallaEnabledConfig } from '../../src/salla/config';
import { createSallaControlPlane, type SallaControlPlane } from '../../src/salla/index';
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

/** A control plane on a fresh data directory with mocked Salla HTTP; no live network call is made. */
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

/** Installs a merchant with fresh tokens and runs the worker, so its profile and catalog pull finish. */
export async function installMerchant(h: SallaHarness, merchant: number): Promise<void> {
  await postWebhook(h, {
    event: 'app.store.authorize', merchant, created_at: stamp(),
    data: { access_token: secret('access'), refresh_token: secret('refresh'), expires: Math.floor(T0 / 1000) + 14 * 86_400, scope: 'offline_access products.read orders.read' },
  });
  await h.plane.worker.runOnce();
}
