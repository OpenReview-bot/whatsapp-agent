import { describe, expect, it } from 'bun:test';
import { OrderCancellationStore } from '../src/sales/order-cancellation-store';
import { sweepUnnotifiedCancellations } from '../src/sales/order-cancellation';

describe('cancellation requests whose notice never went out (#998)', () => {
  it('lists pending unnotified requests of every brand, oldest first', () => {
    const store = new OrderCancellationStore({ dbPath: ':memory:' });
    const ask = (brandId: string, orderId: string, now: number) =>
      store.request({ brandId, orderId, chatId: `${orderId}@s.whatsapp.net`, refundNeeded: false, now }).request;
    const late = ask('default', 'o2', 2_000);
    const early = ask('other', 'o1', 1_000);
    const notified = ask('default', 'o3', 3_000);
    const decided = ask('default', 'o4', 4_000);
    store.markNotified(notified.id, 5_000);
    store.resolve({ brandId: 'default', id: decided.id, decision: 'approved', actor: 'owner' });
    expect(store.unnotifiedPending().map((request) => request.id)).toEqual([early.id, late.id]);
    expect(store.unnotifiedPending(1).map((request) => request.id)).toEqual([early.id]);
    store.close();
  });
});

describe('the cancellation notice sweep (#998)', () => {
  it('raises each missed notice once, and stops at a failure to retry on the next sweep', () => {
    const store = new OrderCancellationStore({ dbPath: ':memory:' });
    const ask = (orderId: string, now: number) =>
      store.request({ brandId: 'default', orderId, chatId: `${orderId}@s.whatsapp.net`, refundNeeded: orderId === 'o2', now }).request;
    const first = ask('o1', 1_000);
    const second = ask('o2', 2_000);
    const raised: string[] = [];
    let failOn: string | undefined = `order-cancellation:${second.id}:once`;
    const notices = { raise: (input: { key: string }) => { if (input.key === failOn) throw new Error('down'); raised.push(input.key); } };
    const original = console.error;
    console.error = () => undefined;
    try {
      expect(sweepUnnotifiedCancellations({ requests: store, notices }, 3_000)).toBe(1);
    } finally {
      console.error = original;
    }
    expect(store.unnotifiedPending().map((request) => request.id)).toEqual([second.id]);
    failOn = undefined;
    expect(sweepUnnotifiedCancellations({ requests: store, notices }, 4_000)).toBe(1);
    expect(sweepUnnotifiedCancellations({ requests: store, notices }, 5_000)).toBe(0);
    expect(raised).toEqual([`order-cancellation:${first.id}:once`, `order-cancellation:${second.id}:once`]);
    expect(store.unnotifiedPending()).toEqual([]);
    store.close();
  });
});
