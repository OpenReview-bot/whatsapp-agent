import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { TransferClaimError, TransferClaimStore, normalizeReference, transferClaimsEnabled } from '../src/sales/transfer-claims';

const BRAND = 'default';
const CHAT = '201000001131@s.whatsapp.net';
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

function setup() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const claims = new TransferClaimStore({ dbPath: ':memory:', now: () => 5_000 });
  closers.push(orders, claims);
  const order = (externalId: string, totalCents = 90_000) => orders.upsertOrder(BRAND, {
    provider: 'whatsapp', externalId, orderNumber: externalId, chatId: CHAT, status: 'pending', totalCents, currency: 'EGP',
    items: [{ sku: 'BAG-1', name: 'Leather bag', qty: 2, priceCents: 45_000 }],
  }).order;
  return { orders, claims, order };
}

const codeOf = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return error instanceof TransferClaimError ? error.code : String(error);
  }
  return undefined;
};

describe('prepaid transfer claims (#1131)', () => {
  it('a submitted reference only marks the order payment submitted, never paid', () => {
    const h = setup();
    const placed = h.order('WA-1');
    const claim = h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: ' ab 12-34 cd ' });
    expect(claim).toMatchObject({ status: 'submitted', reference: 'AB1234CD' });
    expect(h.orders.getOrder(BRAND, placed.id)?.status).toBe('pending');
    expect(h.claims.pending(BRAND).map((item) => item.orderId)).toEqual([placed.id]);
  });

  it('the owner verifies with the amount and the reference, and only an exact match marks it paid, once', () => {
    const h = setup();
    const placed = h.order('WA-1');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: 'TRX-778899' });
    expect(codeOf(() => h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 80_000, reference: 'TRX-778899' }))).toBe('amount_mismatch');
    expect(codeOf(() => h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'TRX-778890' }))).toBe('reference_mismatch');
    expect(h.orders.getOrder(BRAND, placed.id)?.status).toBe('pending');
    const verified = h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'trx 778899' });
    expect(verified).toMatchObject({ status: 'verified', decidedAt: 5_000 });
    expect(h.orders.getOrder(BRAND, placed.id)).toMatchObject({ status: 'paid', totalCents: 90_000 });
    expect(codeOf(() => h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'TRX-778899' }))).toBe('not_pending');
    expect(h.claims.pending(BRAND)).toEqual([]);
  });

  it('one reference pays one order: a second order claiming it is held as a conflict and cannot be verified', () => {
    const h = setup();
    const first = h.order('WA-1');
    const second = h.order('WA-2');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: first.id, reference: 'TRX-778899' });
    const copy = h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: second.id, reference: 'TRX-778899' });
    expect(copy.status).toBe('conflict');
    h.claims.verify(h.orders, { brandId: BRAND, orderId: first.id, amountCents: 90_000, reference: 'TRX-778899' });
    expect(codeOf(() => h.claims.verify(h.orders, { brandId: BRAND, orderId: second.id, amountCents: 90_000, reference: 'TRX-778899' }))).toBe('already_used');
    expect(h.orders.getOrder(BRAND, second.id)?.status).toBe('pending');
    expect(h.claims.reject(BRAND, second.id).status).toBe('rejected');
  });

  it('a rejected claim leaves the order pending, and a decided claim is not replaced by a later reference', () => {
    const h = setup();
    const placed = h.order('WA-1');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: 'TRX-111111' });
    h.claims.reject(BRAND, placed.id);
    expect(h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: 'TRX-222222' })).toMatchObject({ status: 'rejected', reference: 'TRX111111' });
    expect(h.orders.getOrder(BRAND, placed.id)?.status).toBe('pending');
  });

  it('reads only references that look like one, and is off unless the owner turns it on', () => {
    expect(normalizeReference('TRX-778899')).toBe('TRX778899');
    expect(normalizeReference('paid already')).toBeUndefined();
    expect(normalizeReference('ABC')).toBeUndefined();
    expect(normalizeReference('ABCDEFG')).toBeUndefined();
    expect(normalizeReference(`TRX${'9'.repeat(40)}`)).toBeUndefined();
    const h = setup();
    expect(codeOf(() => h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: 'o', reference: 'sent it' }))).toBe('invalid_reference');
    expect(transferClaimsEnabled({})).toBe(false);
    expect(transferClaimsEnabled({ WA_CHAT_ORDER_TRANSFER_CLAIMS: '1' })).toBe(true);
  });
});

describe('transfer claims hold up on one shared file and after erasure (#1131)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  function shared() {
    const dir = mkdtempSync(join(tmpdir(), 'transfer-claims-'));
    dirs.push(dir);
    const dbPath = join(dir, 'sales-pipeline.sqlite');
    const orders = new SalesOrdersStore({ dbPath });
    const claims = new TransferClaimStore({ dbPath, now: () => 7_000 });
    closers.push(orders, claims);
    const order = (externalId: string, chatId = CHAT, status: 'pending' | 'cancelled' = 'pending') => orders.upsertOrder(BRAND, {
      provider: 'whatsapp', externalId, orderNumber: externalId, chatId, status, totalCents: 90_000, currency: 'EGP', items: [],
    }).order;
    return { dbPath, orders, claims, order };
  }

  it('verifies when the orders and the claims share one file', () => {
    const h = shared();
    const placed = h.order('WA-1');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: 'TRX-778899' });
    expect(h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'TRX-778899' }).status).toBe('verified');
    expect(h.orders.getOrder(BRAND, placed.id)?.status).toBe('paid');
  });

  it('a reference that paid an order stays used after the customer is erased', () => {
    const h = shared();
    const placed = h.order('WA-1');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: 'TRX-778899' });
    h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'TRX-778899' });
    const raw = new Database(h.dbPath);
    raw.run('DELETE FROM sales_transfer_claims WHERE chat_id = ?', [CHAT]);
    expect(JSON.stringify(raw.query('SELECT * FROM sales_transfer_references_used').all())).not.toContain('778899');
    raw.close();
    const other = '201000009999@s.whatsapp.net';
    const next = h.order('WA-2', other);
    expect(h.claims.submit({ brandId: BRAND, chatId: other, orderId: next.id, reference: 'TRX778899' }).status).toBe('conflict');
    expect(codeOf(() => h.claims.verify(h.orders, { brandId: BRAND, orderId: next.id, amountCents: 90_000, reference: 'TRX778899' }))).toBe('already_used');
    expect(h.orders.getOrder(BRAND, next.id)?.status).toBe('pending');
  });

  it('a cancelled order takes no payment, and the reference is not used up', () => {
    const h = shared();
    const cancelled = h.order('WA-1', CHAT, 'cancelled');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: cancelled.id, reference: 'TRX-778899' });
    expect(codeOf(() => h.claims.verify(h.orders, { brandId: BRAND, orderId: cancelled.id, amountCents: 90_000, reference: 'TRX-778899' }))).toBe('not_payable');
    expect(h.claims.get(BRAND, cancelled.id)?.status).toBe('submitted');
    const live = h.order('WA-2');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: live.id, reference: 'TRX-778899' });
    h.claims.reject(BRAND, cancelled.id);
    expect(h.claims.verify(h.orders, { brandId: BRAND, orderId: live.id, amountCents: 90_000, reference: 'TRX-778899' }).status).toBe('verified');
  });

  it('when marking the order paid fails, checking again finishes it without a second use', () => {
    const h = shared();
    const placed = h.order('WA-1');
    h.claims.submit({ brandId: BRAND, chatId: CHAT, orderId: placed.id, reference: 'TRX-778899' });
    const failing = { getOrder: h.orders.getOrder.bind(h.orders), upsertOrder: () => { throw new Error('disk full'); } };
    expect(codeOf(() => h.claims.verify(failing, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'TRX-778899' }))).toContain('disk full');
    expect(h.orders.getOrder(BRAND, placed.id)?.status).toBe('pending');
    expect(h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.id, amountCents: 90_000, reference: 'TRX-778899' }).status).toBe('verified');
    expect(h.orders.getOrder(BRAND, placed.id)?.status).toBe('paid');
  });
});

