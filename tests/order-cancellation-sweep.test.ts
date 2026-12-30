import { describe, expect, it } from 'bun:test';
import { OrderCancellationStore } from '../src/sales/order-cancellation-store';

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
