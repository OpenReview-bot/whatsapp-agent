import { describe, expect, it } from 'bun:test';
import { CHAT_ORDER_PROVIDER, SalesOrdersStore } from '../src/sales/orders-store';

const CHAT = '201000000945@s.whatsapp.net';

describe('chat-taken orders in the orders store (#945)', () => {
  it('links an order taken in the chat to that chat, and never a store order', () => {
    const orders = new SalesOrdersStore({ dbPath: ':memory:' });
    try {
      const base = { status: 'pending' as const, totalCents: 9_000, currency: 'EGP', items: [] };
      const chatOrder = orders.upsertOrder('default', { ...base, provider: CHAT_ORDER_PROVIDER, externalId: 'WA-1', chatId: CHAT }).order;
      expect(chatOrder).toMatchObject({ chatId: CHAT, parked: false });
      const storeOrder = orders.upsertOrder('default', { ...base, provider: 'shopify', externalId: '1001', chatId: CHAT }).order;
      expect(storeOrder.chatId).toBeUndefined();
      expect(storeOrder.parked).toBe(true);
      expect(() => orders.createStoreConnection('default', CHAT_ORDER_PROVIDER, 's'.repeat(32))).toThrow('Invalid store provider');
    } finally {
      orders.close();
    }
  });
});
