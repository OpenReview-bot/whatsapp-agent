import { afterEach, describe, expect, it } from 'bun:test';
import { ChatOrderCaptureStore } from '../src/sales/chat-order-capture-store';
import { recordCapturedOrder } from '../src/sales/chat-order-record';
import { CHAT_ORDER_PROVIDER, SalesOrdersStore } from '../src/sales/orders-store';
import type { CaptureState } from '../src/sales/chat-order-capture';

const BRAND = 'default';
const CHAT = '201000000945@s.whatsapp.net';
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });
function stores() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const captures = new ChatOrderCaptureStore({ dbPath: ':memory:' });
  closers.push(orders, captures);
  return { orders, captures };
}
const captured = {
  sku: 'BAG-1', itemName: 'Leather bag', quantity: 2, unitCents: 45_000, totalCents: 90_000, currency: 'EGP',
  customerName: 'Mona Adel', address: 'Nasr City, Abbas El Akkad St, building 12',
};

describe('chat order capture store and record (#945)', () => {
  it('reads back a live capture as written, and clears it when it ends', () => {
    const { captures } = stores();
    const state: CaptureState = { step: 'confirm', sku: 'BAG-1', quantity: 2, quotedUnitCents: 45_000, quotedCurrency: 'EGP', misses: 1, startedAt: 10, updatedAt: 20 };
    captures.put(BRAND, CHAT, state);
    expect(captures.get(BRAND, CHAT)).toEqual(state);
    expect(captures.get('other', CHAT)).toBeNull();
    captures.put(BRAND, CHAT, null);
    expect(captures.get(BRAND, CHAT)).toBeNull();
  });

  it('records a pending cash-on-delivery order in the chat, its address beside it, and an owner notice without personal data', () => {
    const { orders, captures } = stores();
    const notices: Array<{ key: string; title: string; body?: string }> = [];
    const order = recordCapturedOrder({ orders, captures, notices: { raise: (input) => notices.push(input) } }, { brandId: BRAND, chatId: CHAT, order: captured, now: 1_700_000_000_000 });
    expect(order).toMatchObject({
      provider: CHAT_ORDER_PROVIDER, chatId: CHAT, parked: false, status: 'pending', totalCents: 90_000, currency: 'EGP', customerName: 'Mona Adel',
      items: [{ sku: 'BAG-1', name: 'Leather bag', qty: 2, priceCents: 45_000 }],
    });
    expect(order.orderNumber).toMatch(/^WA-[0-9A-Z]+-[0-9A-F]{4}$/);
    expect(orders.latestOrderForChat(BRAND, CHAT)?.id).toBe(order.id);
    expect(captures.addressFor(BRAND, order.id)).toBe(captured.address);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toContain('2 × Leather bag, 900.00 EGP');
    expect(JSON.stringify(notices)).not.toContain('Mona');
    expect(JSON.stringify(notices)).not.toContain('Nasr City');
  });

  it('keeps the order when the notice fails', () => {
    const { orders, captures } = stores();
    const order = recordCapturedOrder({ orders, captures, notices: { raise: () => { throw new Error('notice store down'); } } }, { brandId: BRAND, chatId: CHAT, order: captured });
    expect(orders.getOrder(BRAND, order.id)).not.toBeNull();
  });
});
