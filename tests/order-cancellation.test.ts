import { describe, expect, it } from 'bun:test';
import { NoticeStore } from '../src/observability/notices';
import { Database } from 'bun:sqlite';
import {
  answerCancellation,
  cancellationEligibility,
  cancellationReply,
  detectCancellationIntent,
} from '../src/sales/order-cancellation';
import { OrderCancellationStore } from '../src/sales/order-cancellation-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { namedOrderNumber } from '../src/sales/store-webhooks';
import type { SalesOrderStatus } from '../src/sales/types';

const BRAND = 'default';
const MINE = '201000000044@s.whatsapp.net';
const THEIRS = '201000000045@s.whatsapp.net';
const STATUSES: SalesOrderStatus[] = ['pending', 'paid', 'fulfilled', 'shipped', 'delivered', 'cancelled', 'refunded'];

function setup() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const requests = new OrderCancellationStore({ dbPath: ':memory:' });
  const raised: Array<{ key: string; title: string; body?: string }> = [];
  const notices = { raise: (input: { key: string; title: string; body?: string }) => { raised.push(input); } };
  const place = (externalId: string, chatId: string, status: SalesOrderStatus) => {
    const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId, status, totalCents: 15000, currency: 'EGP', items: [] });
    orders.assignOrderToChat(BRAND, order.id, `+${chatId.split('@')[0]}`);
    return order;
  };
  const ask = (text: string, chatId = MINE) => answerCancellation({ orders, requests, notices, namedOrderNumber }, { brandId: BRAND, chatId, text, dialect: 'en' });
  return { orders, requests, raised, place, ask };
}

describe('order cancellation requests (#944)', () => {
  it('decides eligibility from the status alone, for every status', () => {
    expect(STATUSES.map((status) => cancellationEligibility(status).kind)).toEqual([
      'eligible', 'eligible_refund', 'refused', 'refused', 'refused', 'already_terminal', 'already_terminal',
    ]);
  });

  it('never tells the customer the order is cancelled before the store confirms', () => {
    const order = { externalId: '1001' };
    for (const status of STATUSES) {
      for (const dialect of ['en', 'ar-EG'] as const) {
        const reply = cancellationReply(order, cancellationEligibility(status), dialect);
        if (status === 'cancelled' || status === 'refunded') continue;
        expect(reply).not.toMatch(/\b(?:is|has been|was) cancel+ed\b/i);
        expect(reply).not.toMatch(/اتلغى\b|تم إلغاء|تم الإلغاء/u);
      }
    }
    expect(cancellationReply(order, { kind: 'eligible_refund' }, 'en')).toContain('refund');
  });

  it('reads a cancellation ask in Arabic and English, and not a plain status question', () => {
    for (const text of ['عايز الغي الطلب', 'ممكن تكنسل الأوردر', 'مش عايز الطلب خلاص', 'please cancel my order', 'I want to cancel']) {
      expect(detectCancellationIntent(text)).toBe(true);
    }
    for (const text of ['فين الطلب بتاعي؟', 'where is my order', '']) expect(detectCancellationIntent(text)).toBe(false);
  });

  it('records one request per order and raises one notice, however often the customer asks', () => {
    const h = setup();
    h.place('1001', MINE, 'paid');
    const first = h.ask('please cancel my order');
    const again = h.ask('cancel my order please');
    expect(first?.requestId).toBeDefined();
    expect(again?.requestId).toBe(first?.requestId ?? 'missing');
    expect(h.requests.list(BRAND)).toHaveLength(1);
    expect(h.requests.list(BRAND)[0]).toMatchObject({ refundNeeded: true, state: 'pending', chatId: MINE });
    expect(h.raised).toHaveLength(1);
    expect(JSON.stringify(h.raised)).not.toContain('201000000044');
    expect(JSON.stringify(h.raised)).not.toContain('cancel my order');
  });

  it('records nothing for an order that already shipped or is over', () => {
    const h = setup();
    h.place('1002', MINE, 'shipped');
    expect(h.ask('cancel my order')?.eligibility).toEqual({ kind: 'refused', status: 'shipped' });
    expect(h.requests.list(BRAND)).toEqual([]);
    expect(h.raised).toEqual([]);
  });

  it('answers another customer\'s order number and a missing one the same way', () => {
    const h = setup();
    h.place('1001', MINE, 'pending');
    h.place('2001', THEIRS, 'pending');
    expect(h.ask('cancel my order #2001')).toBeUndefined();
    expect(h.ask('cancel my order #9999')).toBeUndefined();
    expect(h.requests.list(BRAND)).toEqual([]);
  });

  it('keeps the owner\'s first decision and only marks the request', () => {
    const h = setup();
    const order = h.place('1001', MINE, 'pending');
    const id = h.ask('cancel my order')?.requestId ?? '';
    expect(h.requests.resolve({ brandId: BRAND, id, decision: 'approved', actor: 'owner' })?.state).toBe('approved');
    expect(h.requests.resolve({ brandId: BRAND, id, decision: 'rejected', actor: 'owner' })?.state).toBe('approved');
    expect(h.orders.getOrder(BRAND, order.id)?.status).toBe('pending');
  });

  it('writes a notice the notice center accepts', () => {
    const h = setup();
    h.place('1001', MINE, 'pending');
    const store = new NoticeStore(new Database(':memory:'));
    expect(() => answerCancellation({ orders: h.orders, requests: h.requests, notices: store, namedOrderNumber }, { brandId: BRAND, chatId: MINE, text: 'cancel my order', dialect: 'en' })).not.toThrow();
  });
});
