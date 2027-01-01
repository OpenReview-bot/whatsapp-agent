import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { resetSallaLineagesForTests, SALLA_TOKEN_URL } from '../../src/mcp/commerce/salla-oauth';
import { openAccountRegistry } from '../../src/accounts/account-binding';
import { DEFAULT_PLAN_BUDGETS_MICRO_USD, type SallaEnabledConfig } from '../../src/salla/config';
import { createSallaControlPlane, TENANT_REGISTRY_DIR, type SallaControlPlane } from '../../src/salla/index';
import { sallaControlDbPath } from '../../src/salla/db/repository';
import { MAX_RECEIPT_ATTEMPTS, receiptBackoffMs } from '../../src/salla/db/receipt-queue';
import { SallaRefreshBusyError, SallaTenantUnavailableError } from '../../src/salla/auth/token-refresher';
import { tenantRuntimeGate } from '../../src/salla/webhooks/handlers/lifecycle';
import { SALLA_WEBHOOK_PATH } from '../../src/salla/webhooks/router';
import { testDataDir } from '../helpers/test-data-dir';
import { isRecord } from '../../src/mcp/records';

const secret = (label: string) => ['salla', label, randomBytes(12).toString('hex')].join('-');
const T0 = Date.UTC(2027, 0, 1, 9, 0, 0);

interface Harness {
  plane: SallaControlPlane;
  config: SallaEnabledConfig;
  dir: string;
  calls: { url: string; body: string }[];
  clock: { now: number };
  tokenResponses: Response[];
  /** Runs while a token call is in flight, before its response is returned. */
  hooks: { onTokenCall?: () => void };
}

function makeHarness(): Harness {
  const dir = testDataDir('salla-webhooks');
  const config: SallaEnabledConfig = {
    enabled: true, clientId: 'client-1234', clientSecret: secret('client'), webhookSecret: secret('webhook'),
    tokenKeyHex: randomBytes(32).toString('hex'), apiBaseUrl: 'https://api.salla.dev/admin/v2', planBudgetsMicroUsd: DEFAULT_PLAN_BUDGETS_MICRO_USD,
  };
  const calls: Harness['calls'] = [];
  const tokenResponses: Response[] = [];
  const clock = { now: T0 };
  const hooks: Harness['hooks'] = {};
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
    if (url === SALLA_TOKEN_URL) {
      hooks.onTokenCall?.();
      const queued = tokenResponses.shift();
      if (queued) return queued;
      return Response.json({ access_token: secret('access-new'), refresh_token: secret('refresh-new'), expires_in: 1_209_600 });
    }
    if (url.endsWith('/store/info')) return Response.json({ data: { name: 'متجر العود', domain: 'https://oud.example', currency: 'SAR' } });
    return new Response('not found', { status: 404 });
  };
  const plane = createSallaControlPlane(config, { dataDir: dir, fetch: fetcher, now: () => clock.now });
  return { plane, config, dir, calls, clock, tokenResponses, hooks };
}

function sign(body: string, key: string): string {
  return createHmac('sha256', key).update(body, 'utf8').digest('hex');
}

async function post(h: Harness, payload: unknown, options: { signature?: string | null; strategy?: string; rawBody?: string } = {}) {
  const body = options.rawBody ?? JSON.stringify(payload);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const signature = options.signature === undefined ? sign(body, h.config.webhookSecret) : options.signature;
  if (signature !== null) headers['x-salla-signature'] = signature;
  if (options.strategy) headers['x-salla-security-strategy'] = options.strategy;
  const response = await h.plane.app.request(SALLA_WEBHOOK_PATH, { method: 'POST', headers, body });
  const json: unknown = await response.json();
  return { status: response.status, json: isRecord(json) ? json : {} };
}

function authorizePayload(merchant: number, tokens: { access: string; refresh: string }, expiresSeconds = Math.floor(T0 / 1000) + 14 * 86_400) {
  return {
    event: 'app.store.authorize', merchant, created_at: '2027-01-01 08:50:00',
    data: { access_token: tokens.access, refresh_token: tokens.refresh, expires: expiresSeconds, scope: 'offline_access settings.read products.read', token_type: 'Bearer' },
  };
}

function rawReceipts(dir: string): string[] {
  const db = new Database(sallaControlDbPath(dir), { readonly: true });
  const rows = db.query<{ raw_payload: string }, []>('SELECT raw_payload FROM salla_webhook_receipts').all();
  db.close();
  return rows.map((row) => row.raw_payload);
}

let harness: Harness;

async function install(merchant: number, expiresSeconds: number) {
  await post(harness, authorizePayload(merchant, { access: secret('a'), refresh: secret('r') }, expiresSeconds));
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}
beforeEach(() => {
  resetSallaLineagesForTests();
  harness = makeHarness();
});
afterEach(async () => {
  await harness.plane.stop();
});

describe('webhook signature (spec 02 §3)', () => {
  const payload = { event: 'app.installed', merchant: 111, created_at: '2027-01-01 08:00:00', data: {} };

  it('accepts a valid HMAC-SHA256 of the raw body', async () => {
    expect((await post(harness, payload)).status).toBe(200);
  });

  it('refuses a missing signature, a tampered body and a wrong secret with 401 and no write', async () => {
    expect(await post(harness, payload, { signature: null })).toEqual({ status: 401, json: { ok: false, error: 'missing_signature' } });
    const signed = sign(JSON.stringify(payload), harness.config.webhookSecret);
    const tampered = JSON.stringify({ ...payload, merchant: 222 });
    expect((await post(harness, payload, { rawBody: tampered, signature: signed })).json.error).toBe('invalid_signature');
    expect((await post(harness, payload, { signature: sign(JSON.stringify(payload), secret('other')) })).status).toBe(401);
    expect((await post(harness, payload, { signature: 'not-hex' })).status).toBe(401);
    expect(rawReceipts(harness.dir)).toEqual([]);
  });

  it('refuses the token strategy, which does not sign the body', async () => {
    expect((await post(harness, payload, { strategy: 'Token' })).json.error).toBe('unsupported_strategy');
    expect((await post(harness, payload, { strategy: 'Signature' })).status).toBe(200);
  });

  it('refuses an oversized body with 413 before checking anything else', async () => {
    const big = JSON.stringify({ ...payload, data: { pad: 'x'.repeat(300 * 1024) } });
    expect((await post(harness, payload, { rawBody: big, signature: null })).status).toBe(413);
  });

  it('answers 400 for a signed body that is not a Salla envelope', async () => {
    for (const bad of ['not json', JSON.stringify({ event: 'x', merchant: 1 }), JSON.stringify({ event: 'order.created', merchant: '../1' })]) {
      expect((await post(harness, null, { rawBody: bad })).status).toBe(400);
    }
  });
});

describe('Easy Mode authorize (spec 02 §4.2, §6 case 2)', () => {
  it('seals the tokens, provisions an account and keeps plaintext tokens out of the receipt', async () => {
    const tokens = { access: secret('access'), refresh: secret('refresh') };
    const result = await post(harness, authorizePayload(998877, tokens));
    expect(result.status).toBe(200);
    const read = harness.plane.store.readTokens('998877');
    expect(read.state === 'ok' && read.tokens.accessToken).toBe(tokens.access);
    expect(read.state === 'ok' && read.tokens.expiresAtMs).toBe((Math.floor(T0 / 1000) + 14 * 86_400) * 1000);
    const raws = rawReceipts(harness.dir).join('\n');
    expect(raws).not.toContain(tokens.access);
    expect(raws).not.toContain(tokens.refresh);
    const tenant = harness.plane.store.getTenant('998877');
    expect(tenant?.fableBrandId).toBe('salla_998877');
    const registry = openAccountRegistry(join(harness.dir, TENANT_REGISTRY_DIR));
    expect(registry.get(tenant?.fableAccountId ?? '')?.brandId).toBe('salla_998877');
  });

  it('reads the store profile in the worker, not in the request', async () => {
    await post(harness, authorizePayload(998877, { access: secret('a'), refresh: secret('r') }));
    expect(harness.calls).toEqual([]);
    await harness.plane.worker.runOnce();
    // The profile comes first; the catalog pull it queues follows in the same pass.
    expect(harness.calls[0]?.url).toBe('https://api.salla.dev/admin/v2/store/info');
    expect(harness.plane.store.getTenant('998877')).toMatchObject({ storeName: 'متجر العود', storeDomain: 'https://oud.example' });
  });

  it('refuses an authorize without usable tokens', async () => {
    const payload = authorizePayload(5, { access: '', refresh: secret('r') });
    expect((await post(harness, payload)).json.error).toBe('invalid_authorize');
  });
});

describe('idempotent ingest (spec 02 §6 case 3)', () => {
  it('runs the side effect once for a delivery sent twice', async () => {
    const payload = authorizePayload(4242, { access: secret('a'), refresh: secret('r') });
    const first = await post(harness, payload);
    const second = await post(harness, payload);
    expect(first.status).toBe(200);
    expect(second).toEqual({ status: 200, json: { ok: true, duplicate: true } });
    await harness.plane.worker.runOnce();
    expect(harness.calls.filter((call) => call.url.endsWith('/store/info'))).toHaveLength(1);
    expect(rawReceipts(harness.dir).filter((raw) => raw.includes('app.store.authorize'))).toHaveLength(1);
  });
});

describe('token refresh (spec 02 §4.3, §6 case 4)', () => {
  it('makes exactly one token call for 5 concurrent requests on an expired token and saves the pair', async () => {
    await install(777, Math.floor(T0 / 1000) - 60);
    const tokens = await Promise.all(Array.from({ length: 5 }, () => harness.plane.refresher.getValidAccessToken('777')));
    const tokenCalls = harness.calls.filter((call) => call.url === SALLA_TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
    expect(new Set(tokens).size).toBe(1);
    const read = harness.plane.store.readTokens('777');
    expect(read.state === 'ok' ? read.tokens.accessToken : undefined).toBe(tokens[0] ?? 'missing');
    expect(tokenCalls[0]?.body).toContain('grant_type=refresh_token');
  });

  it('returns the saved token without a call while it is fresh', async () => {
    await install(778, Math.floor(T0 / 1000) + 3_600);
    await harness.plane.refresher.getValidAccessToken('778');
    expect(harness.calls.filter((call) => call.url === SALLA_TOKEN_URL)).toHaveLength(0);
  });

  it('refreshes inside the 5-minute window', async () => {
    await install(779, Math.floor(T0 / 1000) + 120);
    await harness.plane.refresher.getValidAccessToken('779');
    expect(harness.calls.filter((call) => call.url === SALLA_TOKEN_URL)).toHaveLength(1);
  });

  it('marks the tenant reauth_required when Salla refuses the refresh', async () => {
    await install(780, Math.floor(T0 / 1000) - 60);
    harness.tokenResponses.push(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    expect(await rejection(harness.plane.refresher.getValidAccessToken('780'))).toBeInstanceOf(SallaTenantUnavailableError);
    expect(harness.plane.store.getTenant('780')?.subscriptionStatus).toBe('reauth_required');
    expect(tenantRuntimeGate(harness.plane.store.getTenant('780'))).toEqual({ aiAllowed: false, outboundAllowed: false, chatMode: 'human' });
  });

  it('drops a pair minted for an authorization that was replaced mid-flight', async () => {
    await install(782, Math.floor(T0 / 1000) - 60);
    const tenant = harness.plane.store.getTenant('782');
    const reauthorized = { accessToken: secret('access-reauth'), refreshToken: secret('refresh-reauth'), expiresAtMs: T0 + 3_600_000 };
    harness.hooks.onTokenCall = () => {
      harness.plane.store.upsertTenant({
        merchantId: '782', fableAccountId: tenant?.fableAccountId ?? 'missing', fableBrandId: tenant?.fableBrandId ?? 'missing',
        storeName: 'متجر العود', scopes: 'offline_access', tokens: reauthorized,
      }, T0);
    };
    expect(await harness.plane.refresher.getValidAccessToken('782')).toBe(reauthorized.accessToken);
    const read = harness.plane.store.readTokens('782');
    expect(read.state === 'ok' ? read.tokens.refreshToken : undefined).toBe(reauthorized.refreshToken);
  });

  it('stays out while another process holds the refresh lease', async () => {
    await install(781, Math.floor(T0 / 1000) - 60);
    expect(harness.plane.store.refreshLeases.acquire('781', 'other-process', T0, 30_000)).toBe(true);
    expect(await rejection(harness.plane.refresher.getValidAccessToken('781'))).toBeInstanceOf(SallaRefreshBusyError);
    expect(harness.calls.filter((call) => call.url === SALLA_TOKEN_URL)).toHaveLength(0);
  });
});

describe('lifecycle (spec 02 §5.2, §6 case 5)', () => {
  it('revokes tokens, hands chats to people and suspends the account on uninstall', async () => {
    await post(harness, authorizePayload(555, { access: secret('a'), refresh: secret('r') }));
    await harness.plane.worker.runOnce();
    await post(harness, { event: 'app.uninstalled', merchant: 555, created_at: '2027-01-02 10:00:00', data: {} });
    await harness.plane.worker.runOnce();
    const db = new Database(sallaControlDbPath(harness.dir), { readonly: true });
    const row = db.query<{ a: string; r: string }, []>("SELECT access_token_enc AS a, refresh_token_enc AS r FROM salla_tenants WHERE merchant_id = '555'").get();
    db.close();
    expect(row).toEqual({ a: 'REVOKED', r: 'REVOKED' });
    const tenant = harness.plane.store.getTenant('555');
    expect(tenantRuntimeGate(tenant).chatMode).toBe('human');
    const registry = openAccountRegistry(join(harness.dir, TENANT_REGISTRY_DIR));
    expect(registry.get(tenant?.fableAccountId ?? '')?.status).toBe('suspended');
  });

  it('reactivates on re-authorization with the same account', async () => {
    await post(harness, authorizePayload(556, { access: secret('a'), refresh: secret('r') }));
    const accountId = harness.plane.store.getTenant('556')?.fableAccountId;
    await post(harness, { event: 'app.uninstalled', merchant: 556, created_at: '2027-01-02 10:00:00', data: {} });
    await harness.plane.worker.runOnce();
    await post(harness, { ...authorizePayload(556, { access: secret('a2'), refresh: secret('r2') }), created_at: '2027-01-03 10:00:00' });
    const tenant = harness.plane.store.getTenant('556');
    expect(tenant?.fableAccountId).toBe(accountId ?? 'missing');
    expect(tenantRuntimeGate(tenant).chatMode).toBe('ai');
  });

  it('maps subscription events to status and known plan tiers', async () => {
    await post(harness, authorizePayload(557, { access: secret('a'), refresh: secret('r') }));
    await post(harness, { event: 'app.subscription.renewed', merchant: 557, created_at: '2027-01-02 00:00:00', data: { plan_name: 'Growth' } });
    await harness.plane.worker.runOnce();
    expect(harness.plane.store.getTenant('557')).toMatchObject({ subscriptionStatus: 'active', planTier: 'growth' });
    await post(harness, { event: 'app.subscription.expired', merchant: 557, created_at: '2027-02-02 00:00:00', data: {} });
    await harness.plane.worker.runOnce();
    const tenant = harness.plane.store.getTenant('557');
    expect(tenant?.subscriptionStatus).toBe('expired');
    expect(tenantRuntimeGate(tenant)).toEqual({ aiAllowed: false, outboundAllowed: false, chatMode: 'human' });
  });
});

describe('durable worker (spec 02 §5.3)', () => {
  it('retries on the backoff ladder and dead-letters after the last attempt with a redacted reason', async () => {
    await post(harness, authorizePayload(888, { access: secret('a'), refresh: secret('r') }));
    const leaked = secret('leak');
    let attempts = 0;
    const handlers = new Map([['app.store.authorize', () => { attempts += 1; throw new Error(`upstream said Bearer ${leaked}`); }]]);
    const { SallaWebhookWorker } = await import('../../src/salla/webhooks/worker');
    const worker = new SallaWebhookWorker({ store: harness.plane.store, handlers, now: () => harness.clock.now });
    for (let attempt = 1; attempt <= MAX_RECEIPT_ATTEMPTS; attempt += 1) {
      await worker.runOnce();
      harness.clock.now += receiptBackoffMs(attempt) + 1;
    }
    expect(attempts).toBe(MAX_RECEIPT_ATTEMPTS);
    const [receipt] = rawReceipts(harness.dir);
    expect(receipt).toBeDefined();
    const db = new Database(sallaControlDbPath(harness.dir), { readonly: true });
    const state = db.query<{ status: string; last_error: string }, []>('SELECT status, last_error FROM salla_webhook_receipts').get();
    db.close();
    expect(state?.status).toBe('dead');
    expect(state?.last_error).not.toContain(leaked);
    await worker.runOnce();
    expect(attempts).toBe(MAX_RECEIPT_ATTEMPTS);
  });

  it('completes unknown events with a note instead of retrying', async () => {
    await post(harness, { event: 'shipment.creating', merchant: 999, created_at: '2027-01-01 00:00:00', data: {} });
    expect(await harness.plane.worker.runOnce()).toBe(1);
    expect(await harness.plane.worker.runOnce()).toBe(0);
  });

  it('lets a stop wait for the pass in progress', async () => {
    await post(harness, authorizePayload(1001, { access: secret('a'), refresh: secret('r') }));
    harness.plane.worker.start();
    const pass = harness.plane.worker.runOnce();
    await harness.plane.worker.stop();
    // The profile write of the pass in progress landed before stop resolved.
    expect(harness.plane.store.getTenant('1001')?.storeName).toBe('متجر العود');
    expect(await pass).toBe(1);
  });

  it('keeps the backoff between 2 s and 5 minutes', () => {
    expect(receiptBackoffMs(1)).toBe(4_000);
    expect(receiptBackoffMs(20)).toBe(300_000);
  });
});
