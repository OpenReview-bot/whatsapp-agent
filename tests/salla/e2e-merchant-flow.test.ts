/**
 * The merchant lifecycle end to end (docs/salla/04 §6), against mocked Salla and Meta HTTP.
 *
 * Case 3 covers the grounding a sales turn relies on: the exact synced price, stock and product URL
 * in the tenant's own catalog, and the Commercial Claim Gate holding any other price. The model turn
 * itself runs in the merchant's account process and is covered by the core moderator suites.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { BudgetPolicyStore } from '../../src/ai/budget-policy-store';
import { AiUsageLedger } from '../../src/ai/usage-ledger';
import { commercialClaimGate } from '../../src/domain/commercial-claims';
import { MemoryStore } from '../../src/domain/memory-store';
import { resetSallaLineagesForTests } from '../../src/mcp/commerce/salla-oauth';
import { dataFilePath } from '../../src/persistence/sqlite/data-files';
import { PAUSED_CEILING_MICRO_USD } from '../../src/salla/billing/plan-enforcer';
import { REVOKED_TOKEN } from '../../src/salla/db/schema';
import {
  installMerchant, makeSallaHarness, merchantRequest, openMerchantSession, postWebhook, stamp, T0, type SallaHarness,
} from './harness';

let h: SallaHarness;
beforeEach(() => {
  resetSallaLineagesForTests();
  h = makeSallaHarness('salla-e2e');
});
afterEach(async () => { await h.plane.stop(); });

const OUD = {
  id: 4401, name: 'عطر العود الملكي', sku: 'OUD-50', status: 'sale', is_available: true, quantity: 12,
  price: { amount: 320, currency: 'SAR' }, sale_price: { amount: 289, currency: 'SAR' },
  main_image: 'https://cdn.example.com/oud.jpg', images: [], urls: { customer: 'https://oud.example/p/4401' },
};

function catalogWith(...products: unknown[]): void {
  h.routes.push((url) => (url.pathname.endsWith('/products')
    ? Response.json({ data: products, pagination: { currentPage: 1, totalPages: 1 } }) : undefined));
}

function monthlyLimit(merchant: string): number | undefined {
  return h.plane.tenants.withMainDatabase(merchant, (db) =>
    new BudgetPolicyStore({ db }).listPolicies(`salla_${merchant}`).find((policy) => policy.windowKind === 'monthly')?.limitMicroUsd);
}

/** Writes a pending draft into one tenant's own account database, as its account process would. */
function seedDraft(merchant: string, draftId: string): void {
  const dir = h.plane.tenants.tenantDataDir(merchant);
  new MemoryStore({ dataDir: dir, dbPath: dataFilePath('main', dir) }).close();
  h.plane.tenants.withMainDatabase(merchant, (db) => {
    db.query(`INSERT INTO drafts (id, chat_id, incoming_message_id, incoming_text, proposed_reply, reasoning, confidence, status, created_at)
      VALUES (?, '966551112222@s.whatsapp.net', 'in-1', 'كم سعر العود؟', 'سعره 289 ريال', 'grounded', 0.9, 'pending', ?)`).run(draftId, T0);
  });
}

describe('merchant lifecycle (spec 04 §6)', () => {
  it('1. install provisions the tenant, seals tokens, sets the trial ceiling and syncs the catalog', async () => {
    catalogWith(OUD);
    await installMerchant(h, 998877, null);
    const tenant = h.plane.store.getTenant('998877');
    expect(tenant).toMatchObject({ fableBrandId: 'salla_998877', planTier: 'trial', subscriptionStatus: 'active', catalogSyncState: 'ready' });
    const tokens = h.plane.store.readTokens('998877');
    expect(tokens.state).toBe('ok');
    expect(monthlyLimit('998877')).toBe(h.config.planBudgetsMicroUsd.trial);
    expect(h.plane.tenants.catalogFor('998877').getItemByExternalId('salla_998877', '4401')?.sku).toBe('OUD-50');
  });

  it('2. a merchant can never read another merchant\'s draft or store', async () => {
    await installMerchant(h, 111);
    await installMerchant(h, 222);
    seedDraft('222', 'draft-b-1');
    const cookieA = await openMerchantSession(h, 111);
    const cookieB = await openMerchantSession(h, 222);
    const leak = await merchantRequest(h, cookieA, '/inbox/drafts/draft-b-1');
    expect(leak).toEqual({ status: 404, json: { error: 'not_found' } });
    const listA = await merchantRequest(h, cookieA, '/inbox?filter=drafts&merchantId=222&brandId=salla_222');
    expect(listA.json.drafts).toEqual([]);
    const overviewA = await merchantRequest(h, cookieA, '/overview?merchantId=222', { headers: { 'x-wa-account': 'salla_222' } });
    expect(overviewA.status).toBe(200);
    expect(h.plane.store.getTenant('111')?.fableBrandId).toBe('salla_111');
    expect(JSON.stringify(overviewA.json)).not.toContain('salla_222');
    const own = await merchantRequest(h, cookieB, '/inbox/drafts/draft-b-1');
    expect(own.status).toBe(200);
    expect(own.json.draft).toMatchObject({ id: 'draft-b-1', customerPhone: '+966551112222', proposedReply: 'سعره 289 ريال' });
  });

  it('3. the catalog holds the exact sale price, stock and URL, and the claim gate holds any other price', async () => {
    catalogWith(OUD);
    await installMerchant(h, 333);
    const item = h.plane.tenants.catalogFor('333').getItemByExternalId('salla_333', '4401');
    expect(item).toMatchObject({ priceCents: 28_900, stockCount: 12 });
    expect(JSON.stringify(item)).toContain('https://oud.example/p/4401');
    const evidence = { amounts: [{ value: (item?.priceCents ?? 0) / 100, currency: 'SAR' }], percents: [], commitments: [] };
    expect(commercialClaimGate('عطر العود الملكي متوفر بسعر 289 ريال', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('لك خصم خاص: 250 ريال فقط', evidence).unverified.length).toBeGreaterThan(0);
  });

  it('4. an abandoned cart is reminded after the delay and credited when the customer orders', async () => {
    await installMerchant(h, 444);
    const cookie = await openMerchantSession(h, 444);
    expect((await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { cartRecoveryEnabled: true, cartDelayMinutes: 45 } })).status).toBe(200);
    await postWebhook(h, {
      event: 'abandoned.cart', merchant: 444, created_at: stamp(),
      data: { id: 'c-1', checkout_url: 'https://oud.example/cart/c-1', total: { amount: 289, currency: 'SAR' }, customer: { name: 'سارة', mobile: '550001111', mobile_code: '+966' }, items: [{ name: 'عطر العود الملكي' }] },
    });
    await h.plane.worker.runOnce();
    h.clock.now += 45 * 60_000;
    await h.plane.tick();
    expect(h.plane.store.commerce.queuedOutbox('444', 10).map((message) => message.templateName)).toEqual(['salla_cart_recovery_ar']);
    await postWebhook(h, {
      event: 'order.created', merchant: 444, created_at: stamp(),
      data: { id: 9001, reference_id: 'R9001', payment_method: 'mada', customer: { first_name: 'سارة', mobile: '550001111', mobile_code: '+966' }, amounts: { total: { amount: 289, currency: 'SAR' } }, items: [] },
    });
    await h.plane.worker.runOnce();
    const stats = await merchantRequest(h, cookie, '/stats');
    expect(stats.json).toMatchObject({ recoveredCartsCount: 1, recoveredRevenueCents: 28_900 });
  });

  it('5. an exhausted plan refuses every model call, flags the cockpit and still records a COD tap', async () => {
    await installMerchant(h, 555, 'starter');
    const cookie = await openMerchantSession(h, 555);
    await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { codConfirmationEnabled: true } });
    await postWebhook(h, {
      event: 'order.created', merchant: 555, created_at: stamp(),
      data: { id: 7001, reference_id: 'R7001', payment_method: 'cod', customer: { first_name: 'علي', mobile: '559990000', mobile_code: '+966' }, amounts: { total: { amount: 120, currency: 'SAR' } }, items: [] },
    });
    await h.plane.worker.runOnce();
    h.plane.tenants.withMainDatabase('555', (db) => {
      new AiUsageLedger(undefined, { db }).record({ accountId: 'salla_555', agentId: 'moderator', provider: 'google', model: 'gemini-2.5-pro', promptTokens: 0, completionTokens: 400_000 }, h.clock.now);
    });
    // The account process's own admission, against the same database file.
    const admission = h.plane.tenants.withMainDatabase('555', (db) => {
      const ledger = new AiUsageLedger(undefined, { db });
      return new BudgetPolicyStore({ db }).admit({
        workspaceId: 'salla_555', accountId: 'salla_555', agentId: 'moderator', estimatedCostMicroUsd: 0, isModelPriced: true,
        spendSince: (since) => ledger.getAccountSpendMicroUsd('salla_555', { billedOnly: true, since }),
      }, h.clock.now);
    });
    expect(admission).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
    expect((await merchantRequest(h, cookie, '/overview')).json.quotaExhausted).toBe(true);
    expect(h.plane.orders.handleCodReply('555', '+966559990000', { payload: 'cod_confirm:7001' })).toMatchObject({ outcome: 'recorded', decision: 'confirmed' });
  });

  it('6. uninstall scrubs tokens, stops waiting reminders and voids the cockpit session at once', async () => {
    await installMerchant(h, 666);
    const cookie = await openMerchantSession(h, 666);
    await merchantRequest(h, cookie, '/automations', { method: 'PUT', body: { cartRecoveryEnabled: true } });
    await postWebhook(h, {
      event: 'abandoned.cart', merchant: 666, created_at: stamp(),
      data: { id: 'c-9', checkout_url: 'https://oud.example/cart/c-9', total: { amount: 100, currency: 'SAR' }, customer: { name: 'نورة', mobile: '551234567', mobile_code: '+966' }, items: [{ name: 'بخور' }] },
    });
    await h.plane.worker.runOnce();
    await postWebhook(h, { event: 'app.uninstalled', merchant: 666, created_at: stamp(), data: {} });
    await h.plane.worker.runOnce();
    expect(h.plane.store.readTokens('666').state).toBe('revoked');
    expect(REVOKED_TOKEN).toBe('REVOKED');
    expect(h.plane.store.commerce.scheduledCartForPhone('666', '+966551234567')).toBeUndefined();
    expect((await merchantRequest(h, cookie, '/overview')).status).toBe(401);
    expect(monthlyLimit('666')).toBe(PAUSED_CEILING_MICRO_USD);
    h.clock.now += 60 * 60_000;
    await h.plane.tick();
    expect(h.plane.store.commerce.queuedOutbox('666', 10)).toEqual([]);
  });
});
