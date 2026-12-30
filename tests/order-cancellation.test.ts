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
    for (const text of ['فين الطلب بتاعي؟', 'where is my order', '', 'please do not cancel my order', "don't cancel my order", 'متلغيش الطلب', 'I want to cancel my subscription', 'cancel my appointment', 'عايز الغي الحجز', 'I want to cancel a subscription', 'can you cancel an appointment for me', 'please cancel our booking', 'cancel your plan']) {
      expect(detectCancellationIntent(text)).toBe(false);
    }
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

  it('does not take an order number it could not read to mean the latest order', () => {
    const h = setup();
    h.place('1001', MINE, 'pending');
    expect(h.ask('cancel my order please #9999')).toBeUndefined();
    expect(h.ask('cancel my order #12')).toBeUndefined();
    expect(h.ask('cancel my order 7')).toBeUndefined();
    expect(h.ask('الغي الطلب ١٢')).toBeUndefined();
    expect(h.requests.list(BRAND)).toEqual([]);
    expect(h.ask('cancel my order')?.order.externalId).toBe('1001');
  });

  it('marks the refund once a pending order is paid before the owner acts', () => {
    const h = setup();
    const order = h.place('1001', MINE, 'pending');
    h.ask('cancel my order');
    h.orders.upsertOrder(BRAND, { provider: 'shopify', externalId: '1001', status: 'paid', totalCents: 15000, currency: 'EGP', items: [] });
    expect(h.orders.getOrder(BRAND, order.id)?.status).toBe('paid');
    h.ask('cancel my order');
    expect(h.requests.list(BRAND)[0]?.refundNeeded).toBe(true);
  });

  it('tells the customer what the owner decided when they ask again', () => {
    const h = setup();
    h.place('1001', MINE, 'pending');
    const id = h.ask('cancel my order')?.requestId ?? '';
    h.requests.resolve({ brandId: BRAND, id, decision: 'rejected', actor: 'owner' });
    expect(h.ask('cancel my order')?.replyText).toContain("couldn't cancel order 1001");
  });

  it('previews the owner\'s decision the way a live turn answers it, and writes nothing', () => {
    const h = setup();
    h.place('1001', MINE, 'pending');
    const preview = () => answerCancellation({ orders: h.orders, requests: h.requests, notices: { raise: () => undefined }, namedOrderNumber }, { brandId: BRAND, chatId: MINE, text: 'cancel my order', dialect: 'en', dryRun: true });
    const id = h.ask('cancel my order')?.requestId ?? '';
    expect(preview()?.replyText).toContain("isn't cancelled yet");
    h.requests.resolve({ brandId: BRAND, id, decision: 'rejected', actor: 'owner' });
    const before = h.requests.list(BRAND);
    expect(preview()?.replyText).toBe(h.ask('cancel my order')?.replyText ?? 'no live reply');
    expect(preview()?.requestId).toBeUndefined();
    expect(h.requests.list(BRAND)).toEqual(before);
  });

  it('retries a notice that did not go out, and writes nothing on a dry run', () => {
    const h = setup();
    h.place('1001', MINE, 'pending');
    let fail = true;
    const raised: string[] = [];
    const notices = { raise: (input: { key: string }) => { if (fail) throw new Error('down'); raised.push(input.key); } };
    const ask = (dryRun = false) => answerCancellation({ orders: h.orders, requests: h.requests, notices, namedOrderNumber }, { brandId: BRAND, chatId: MINE, text: 'cancel my order', dialect: 'en', dryRun });
    expect(ask(true)?.requestId).toBeUndefined();
    expect(h.requests.list(BRAND)).toEqual([]);
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      expect(ask()?.replyText).toContain("isn't cancelled yet");
    } finally {
      console.error = original;
    }
    expect(lines.join('\n')).toContain('order_cancellation_notice_failed');
    expect(h.requests.list(BRAND)[0]?.notifiedAt).toBeUndefined();
    fail = false;
    ask();
    ask();
    expect(raised).toHaveLength(1);
    expect(h.requests.list(BRAND)[0]?.notifiedAt).toBeDefined();
  });
});
