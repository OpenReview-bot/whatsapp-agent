import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BudgetPolicyStore } from '../../src/ai/budget-policy-store';
import { AiUsageLedger } from '../../src/ai/usage-ledger';
import { readMetaCloudConnection } from '../../src/transport/meta-cloud-connection-store';
import { PAUSED_CEILING_MICRO_USD } from '../../src/salla/billing/plan-enforcer';
import { LAUNCH_TTL_MS, SESSION_TTL_MS, signSession, verifySession } from '../../src/salla/ui-merchant/session';
import { MANUAL_SYNC_COOLDOWN_MS } from '../../src/salla/ui-merchant/merchant-api';
import { cockpitCsp } from '../../src/salla/ui-merchant/cockpit-pages';
import {
  installMerchant, makeSallaHarness, merchantRequest, META_ENV, openMerchantSession, postWebhook, stamp, T0, type SallaHarness,
} from './harness';

let h: SallaHarness;
beforeEach(() => { h = makeSallaHarness('salla-cockpit'); });
afterEach(async () => { await h.plane.stop(); });

const brandOf = (merchant: number) => `salla_${merchant}`;

/** Records model spend in the tenant's own ledger, as its account process would. */
function spend(merchant: number, completionTokens: number): void {
  h.plane.tenants.withMainDatabase(String(merchant), (db) => {
    new AiUsageLedger(undefined, { db }).record({
      accountId: brandOf(merchant), agentId: 'moderator', provider: 'google', model: 'gemini-2.5-pro', promptTokens: 0, completionTokens,
    }, h.clock.now);
  });
}

function tenantPolicyLimit(merchant: number): number | undefined {
  return h.plane.tenants.withMainDatabase(String(merchant), (db) =>
    new BudgetPolicyStore({ db }).listPolicies(brandOf(merchant)).find((policy) => policy.windowKind === 'monthly')?.limitMicroUsd);
}

describe('merchant sessions (spec 04 §2.1)', () => {
  it('opens a session once per launch link and sets a locked-down cookie', async () => {
    await installMerchant(h, 501);
    const { url } = h.plane.sessions.issueLaunchLink('501');
    const first = await h.plane.app.request(url);
    expect(first.status).toBe(303);
    expect(first.headers.get('location')).toBe('/merchant/');
    const cookie = first.headers.get('set-cookie') ?? '';
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) expect(cookie).toContain(attribute);
    expect(cookie).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`);
    const second = await h.plane.app.request(url);
    expect(second.status).toBe(401);
    expect(second.headers.get('set-cookie')).toBeNull();
  });

  it('refuses an expired launch link and a link for an unknown store', async () => {
    await installMerchant(h, 502);
    const { url } = h.plane.sessions.issueLaunchLink('502');
    h.clock.now += LAUNCH_TTL_MS + 1;
    expect((await h.plane.app.request(url)).status).toBe(401);
    expect(() => h.plane.sessions.issueLaunchLink('99999')).toThrow();
  });

  it('refuses a tampered, foreign-key or expired cookie', () => {
    const key = Buffer.alloc(32, 1);
    const value = signSession(key, { merchantId: '503', generation: 1, expiresAtMs: T0 + 1_000 });
    expect(verifySession(key, value, T0)?.merchantId).toBe('503');
    expect(verifySession(Buffer.alloc(32, 2), value, T0)).toBeUndefined();
    expect(verifySession(key, value, T0 + 1_000)).toBeUndefined();
    const [version, , signature] = value.split('.');
    const forged = Buffer.from(JSON.stringify({ m: '504', g: 1, e: T0 + 1_000 })).toString('base64url');
    expect(verifySession(key, `${version}.${forged}.${signature}`, T0)).toBeUndefined();
  });

  it('voids every cookie when the store re-authorizes', async () => {
    await installMerchant(h, 505);
    const cookie = await openMerchantSession(h, 505);
    expect((await merchantRequest(h, cookie, '/overview')).status).toBe(200);
    await installMerchant(h, 505);
    expect((await merchantRequest(h, cookie, '/overview')).status).toBe(401);
  });

  it('answers 401 without a cookie and 403 for a cross-site or non-JSON mutation', async () => {
    await installMerchant(h, 506);
    const cookie = await openMerchantSession(h, 506);
    expect((await merchantRequest(h, '', '/overview')).status).toBe(401);
    const crossSite = await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { codConfirmationEnabled: true }, headers: { origin: 'https://evil.example' } });
    expect(crossSite.status).toBe(403);
    const form = await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { codConfirmationEnabled: true }, headers: { 'content-type': 'text/plain' } });
    expect(form.status).toBe(403);
    expect(h.plane.store.commerce.settings('506').codConfirmationEnabled).toBe(false);
  });
});

describe('plan ceilings (spec 04 §5)', () => {
  it('writes the plan ceiling into the tenant database on install and on a plan change', async () => {
    await installMerchant(h, 601, null);
    expect(tenantPolicyLimit(601)).toBe(h.config.planBudgetsMicroUsd.trial);
    await postWebhook(h, { event: 'app.subscription.started', merchant: 601, created_at: stamp(), data: { plan_name: 'growth' } });
    await h.plane.worker.runOnce();
    expect(tenantPolicyLimit(601)).toBe(h.config.planBudgetsMicroUsd.growth);
    await postWebhook(h, { event: 'app.subscription.expired', merchant: 601, created_at: stamp(), data: {} });
    await h.plane.worker.runOnce();
    expect(tenantPolicyLimit(601)).toBe(PAUSED_CEILING_MICRO_USD);
  });

  it('reports the quota from the tenant ledger and flags it once spent', async () => {
    await installMerchant(h, 602, null);
    const cookie = await openMerchantSession(h, 602);
    spend(602, 20_000);
    const part = await merchantRequest(h, cookie, '/overview');
    expect(part.json.quotaExhausted).toBe(false);
    expect(part.json.quota).toMatchObject({ limitMicroUsd: 750_000, spentMicroUsd: 200_000, remainingPercent: 73 });
    spend(602, 60_000);
    const spent = await merchantRequest(h, cookie, '/overview');
    expect(spent.json.quotaExhausted).toBe(true);
  });

  it('refuses a feature the plan does not include and saves it once the plan allows it', async () => {
    await installMerchant(h, 603, 'starter');
    const cookie = await openMerchantSession(h, 603);
    const carts = await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { cartRecoveryEnabled: true } });
    expect(carts).toMatchObject({ status: 403, json: { error: 'plan_upgrade_required', feature: 'cartRecovery' } });
    const cod = await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { codConfirmationEnabled: true, cartDelayMinutes: 30 } });
    expect(cod.status).toBe(200);
    expect(h.plane.store.commerce.settings('603')).toMatchObject({ codConfirmationEnabled: true, cartDelayMinutes: 30 });
    const voice = await merchantRequest(h, cookie, '/persona', { method: 'PUT', body: { voiceReplies: true } });
    expect(voice.json.feature).toBe('voiceReplies');
  });
});

describe('cockpit settings (spec 04 §3)', () => {
  it('saves tone and store policies, and refuses unknown values or oversized text', async () => {
    await installMerchant(h, 701);
    const cookie = await openMerchantSession(h, 701);
    const saved = await merchantRequest(h, cookie, '/persona', {
      method: 'PUT', body: { dialect: 'gulf', replyMode: 'autopilot', policies: { returns: 'الاسترجاع خلال 7 أيام', shipping: '2 إلى 4 أيام' } },
    });
    expect(saved.status).toBe(200);
    expect(h.plane.store.merchants.profile('701')).toMatchObject({ dialect: 'gulf', replyMode: 'autopilot', policies: { returns: 'الاسترجاع خلال 7 أيام' } });
    expect((await merchantRequest(h, cookie, '/persona', { method: 'PUT', body: { dialect: 'pirate' } })).status).toBe(400);
    expect((await merchantRequest(h, cookie, '/persona', { method: 'PUT', body: { policies: { returns: 'x'.repeat(2_001) } } })).status).toBe(400);
  });

  it('queues one catalog refresh per five minutes', async () => {
    await installMerchant(h, 702);
    const cookie = await openMerchantSession(h, 702);
    expect((await merchantRequest(h, cookie, '/catalog/refresh', { method: 'POST' })).status).toBe(202);
    const held = await merchantRequest(h, cookie, '/catalog/refresh', { method: 'POST' });
    expect(held).toMatchObject({ status: 429, json: { retryAtMs: T0 + MANUAL_SYNC_COOLDOWN_MS } });
    h.clock.now += MANUAL_SYNC_COOLDOWN_MS;
    expect((await merchantRequest(h, cookie, '/catalog/refresh', { method: 'POST' })).status).toBe(202);
  });
});

describe('WhatsApp onboarding (spec 04 §4)', () => {
  const GRAPH = 'https://graph.facebook.com/v21.0';
  const businessToken = ['meta', 'business', 'token', 'fixture'].join('-');

  function metaRoutes(existing: string[] = []): { created: string[] } {
    const created: string[] = [];
    h.routes.push((url, init) => {
      if (!url.href.startsWith(GRAPH)) return undefined;
      if (url.pathname.endsWith('/oauth/access_token')) return Response.json({ access_token: businessToken });
      if (url.pathname.endsWith('/1122334455')) return Response.json({ display_phone_number: '+966 55 000 0000', is_on_biz_app: false });
      if (url.pathname.endsWith('/subscribed_apps')) return Response.json({ success: true });
      if (url.pathname.endsWith('/register')) return Response.json({ success: true });
      if (url.pathname.endsWith('/message_templates') && init?.method === 'POST') {
        const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
        created.push(typeof body === 'object' && body !== null && 'name' in body ? String(body.name) : '');
        return Response.json({ id: '1', status: 'PENDING', category: 'UTILITY' });
      }
      if (url.pathname.endsWith('/message_templates')) return Response.json({ data: existing.map((name) => ({ name, status: 'APPROVED', language: 'ar' })) });
      return undefined;
    });
    return { created };
  }

  it('connects a number into the tenant directory and never returns the token', async () => {
    await installMerchant(h, 801);
    metaRoutes();
    const cookie = await openMerchantSession(h, 801);
    const connected = await merchantRequest(h, cookie, '/whatsapp/connect', {
      method: 'POST', body: { code: 'code-fixture-123456', wabaId: '5566778899', phoneNumberId: '1122334455', pin: '123456' },
    });
    expect(connected.status).toBe(200);
    expect(JSON.stringify(connected.json)).not.toContain(businessToken);
    expect(connected.json.connection).toMatchObject({ wabaId: '5566778899', registration: 'registered' });
    const tenantDir = h.plane.tenants.tenantDataDir('801');
    expect(readMetaCloudConnection(tenantDir)?.phoneNumberId).toBe('1122334455');
    expect(h.plane.store.getTenant('801')?.whatsappReady).toBe(true);
    expect(existsSync(join(h.plane.tenants.tenantDataDir('802'), 'meta-cloud-connection.json'))).toBe(false);
  });

  it('submits only the standard templates the account lacks', async () => {
    await installMerchant(h, 803);
    const meta = metaRoutes(['salla_cod_confirm_ar']);
    const cookie = await openMerchantSession(h, 803);
    await merchantRequest(h, cookie, '/whatsapp/connect', {
      method: 'POST', body: { code: 'code-fixture-123456', wabaId: '5566778899', phoneNumberId: '1122334455', pin: '123456' },
    });
    const result = await merchantRequest(h, cookie, '/whatsapp/templates', { method: 'POST' });
    expect(result.status).toBe(200);
    expect(meta.created).toEqual(['salla_cart_recovery_ar']);
    expect(h.plane.store.merchants.templates('803')).toEqual([
      { name: 'salla_cod_confirm_ar', status: 'APPROVED' }, { name: 'salla_cart_recovery_ar', status: 'PENDING' },
    ]);
  });

  it('allows the Meta popup hosts in the page policy only while signup is set up', () => {
    expect(cockpitCsp(META_ENV)).toContain('https://connect.facebook.net');
    expect(cockpitCsp({})).not.toContain('facebook');
    expect(cockpitCsp({})).toContain("frame-ancestors 'none'");
  });
});
