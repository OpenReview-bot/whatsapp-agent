import { afterEach, describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { brandIdForMerchant } from '../../src/salla/tenant-id';
import { SallaControlStore, sallaControlDbPath } from '../../src/salla/db/repository';
import { REVOKED_TOKEN, SALLA_CONTROL_STORE } from '../../src/salla/db/schema';
import { testDataDir } from '../helpers/test-data-dir';

// Dummy credentials are built at run time so no literal secret lives in the repository.
const secret = (label: string) => ['salla', label, randomBytes(12).toString('hex')].join('-');
const keyHex = () => randomBytes(32).toString('hex');
const tokens = () => ({ accessToken: secret('access'), refreshToken: secret('refresh'), expiresAtMs: 1_798_793_400_000 });
const tenantInput = (merchantId: string, pair = tokens()) => ({
  merchantId, fableAccountId: `acct-${merchantId}`, fableBrandId: brandIdForMerchant(merchantId),
  storeName: 'متجر تجريبي', scopes: 'offline_access products.read', tokens: pair,
});

describe('Salla control-plane store (spec 01 §4)', () => {
  const stores: SallaControlStore[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });

  function openStore(key = keyHex(), dir = testDataDir('salla-control')) {
    const store = new SallaControlStore({ dbPath: sallaControlDbPath(dir), tokenKeyHex: key });
    stores.push(store);
    return { store, dir, key };
  }


  it('initializes in WAL mode under the registered file name and records its schema version', () => {
    const { store, dir } = openStore();
    expect(store.journalMode()).toBe('wal');
    expect(sallaControlDbPath(dir)).toBe(join(dir, 'salla_control.sqlite'));
    const db = new Database(sallaControlDbPath(dir), { readonly: true });
    const version = db.query<{ version: number }, [string]>('SELECT MAX(version) AS version FROM schema_migrations WHERE store = ?').get(SALLA_CONTROL_STORE);
    db.close();
    expect(version?.version).toBe(2);
  });

  it('opens the same file again without re-running or failing migrations', () => {
    const { dir, key } = openStore();
    stores.pop()?.close();
    expect(() => openStore(key, dir)).not.toThrow();
  });

  it('seals tokens at rest and returns them only through readTokens', () => {
    const { store, dir } = openStore();
    const first = tokens();
    const pair = tokens();
    const tenant = store.upsertTenant(tenantInput('111', first), 1000);
    expect(JSON.stringify(tenant)).not.toContain(first.accessToken);
    expect(JSON.stringify(tenant)).not.toContain(first.refreshToken);
    store.saveRotatedTokens('111', pair, 1, 2000);
    const read = store.readTokens('111');
    expect(read).toEqual({ state: 'ok', tokens: pair, generation: 1 });
    const db = new Database(sallaControlDbPath(dir), { readonly: true });
    const raw = db.query<{ a: string; r: string }, []>('SELECT access_token_enc AS a, refresh_token_enc AS r FROM salla_tenants').get();
    db.close();
    expect(raw?.a.startsWith('v1:')).toBe(true);
    expect(raw?.a).not.toContain(pair.accessToken);
    expect(raw?.r).not.toContain(pair.refreshToken);
  });

  it('refuses a sealed token copied onto another tenant row', () => {
    const { store, dir } = openStore();
    store.upsertTenant(tenantInput('111'), 1000);
    store.upsertTenant(tenantInput('222'), 1000);
    const db = new Database(sallaControlDbPath(dir));
    db.run("UPDATE salla_tenants SET access_token_enc = (SELECT access_token_enc FROM salla_tenants WHERE merchant_id = '111') WHERE merchant_id = '222'");
    db.close();
    expect(() => store.readTokens('222')).toThrow('Salla token could not be decrypted');
  });

  it('tombstones revoked tokens and never opens them', () => {
    const { store } = openStore();
    store.upsertTenant(tenantInput('333'), 1000);
    expect(store.revokeTokens('333', 'uninstalled', 2000)).toBe(true);
    expect(store.readTokens('333')).toEqual({ state: 'revoked' });
    const tenant = store.getTenant('333');
    expect(tenant?.tokensRevoked).toBe(true);
    expect(tenant?.subscriptionStatus).toBe('uninstalled');
    expect(store.saveRotatedTokens('333', tokens(), 1, 3000)).toBe(false);
    expect(REVOKED_TOKEN).toBe('REVOKED');
  });

  it('refuses a rotation that began before an uninstall and a re-authorization', () => {
    const { store } = openStore();
    store.upsertTenant(tenantInput('888'), 1000);
    const before = store.readTokens('888');
    if (before.state !== 'ok') throw new Error('expected tokens');
    store.revokeTokens('888', 'uninstalled', 2000);
    const fresh = tokens();
    store.upsertTenant(tenantInput('888', fresh), 3000);
    expect(store.saveRotatedTokens('888', tokens(), before.generation, 4000)).toBe(false);
    const after = store.readTokens('888');
    expect(after.state === 'ok' ? after.tokens : undefined).toEqual(fresh);
    expect(after.state === 'ok' ? after.generation : 0).toBe(before.generation + 2);
  });

  it('reactivates a tenant on re-authorization and keeps its plan', () => {
    const { store } = openStore();
    store.upsertTenant({ ...tenantInput('444'), planTier: 'growth' }, 1000);
    store.revokeTokens('444', 'uninstalled', 2000);
    const again = store.upsertTenant(tenantInput('444'), 3000);
    expect(again.subscriptionStatus).toBe('active');
    expect(again.planTier).toBe('growth');
    expect(again.tokensRevoked).toBe(false);
  });

  it('refuses malformed merchant ids before any query', () => {
    const { store } = openStore();
    expect(() => store.upsertTenant({ ...tenantInput('555'), merchantId: '../555' }, 1000)).toThrow('Invalid Salla merchant id');
    expect(store.getTenant('../555')).toBeUndefined();
    expect(store.readTokens('1/2')).toEqual({ state: 'unknown_tenant' });
  });

  it('updates subscription, catalog and WhatsApp state', () => {
    const { store } = openStore();
    store.upsertTenant(tenantInput('666'), 1000);
    store.setSubscription('666', 'past_due', 'starter', 2000);
    store.setCatalogSyncState('666', 'ready', 3000);
    store.setWhatsappReady('666', true, 4000);
    const tenant = store.getTenant('666');
    expect(tenant).toMatchObject({ subscriptionStatus: 'past_due', planTier: 'starter', catalogSyncState: 'ready', lastCatalogSyncMs: 3000, whatsappReady: true });
    expect(store.getTenantByBrand('salla_666')?.merchantId).toBe('666');
  });

  it('records a delivery once and stores its payload with every token masked', () => {
    const { store, dir } = openStore();
    const pair = tokens();
    const payload = { event: 'app.store.authorize', merchant: 777, data: { access_token: pair.accessToken, refresh_token: pair.refreshToken, scope: 'offline_access' } };
    const input = { deliveryKey: 'k-777', merchantId: '777', eventName: 'app.store.authorize', payload, customerPhone: '+966551234567' };
    expect(store.insertReceipt(input, 1000)).toEqual({ inserted: true });
    expect(store.insertReceipt(input, 1001)).toEqual({ inserted: false });
    const saved = store.receiptPayload('k-777') ?? '';
    expect(saved).not.toContain(pair.accessToken);
    expect(saved).not.toContain(pair.refreshToken);
    expect(JSON.parse(saved).data.scope).toBe('offline_access');
    const db = new Database(sallaControlDbPath(dir), { readonly: true });
    const phoneRow = db.query<{ customer_phone: string | null }, []>('SELECT customer_phone FROM salla_webhook_receipts').get();
    db.close();
    expect(phoneRow?.customer_phone).toBe('+966551234567');
  });
});
