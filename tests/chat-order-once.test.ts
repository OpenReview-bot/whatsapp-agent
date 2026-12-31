import { afterEach, describe, expect, it } from 'bun:test';
import { ChatOrderCaptureStore, chatOrderNumber } from '../src/sales/chat-order-capture-store';
import { answerChatOrder, type ChatOrderLaneDeps } from '../src/sales/chat-order-lane';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';

const BRAND = 'default';
const CHAT = '201000001132@s.whatsapp.net';
const ADDRESS = 'Nasr City, Abbas El Akkad St, building 12, flat 4';
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

function setup() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const captures = new ChatOrderCaptureStore({ dbPath: ':memory:' });
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  closers.push(orders, captures, catalog);
  catalog.upsertItem(BRAND, { sku: 'BAG-1', name: 'Leather bag', category: 'bags', priceCents: 45_000, currency: 'EGP', stockCount: 5, benefits: [] });
  const notices: unknown[] = [];
  const deps: ChatOrderLaneDeps = { captures, orders, catalog, notices: { raise: (input) => notices.push(input) } };
  const say = (text: string, now: number) => answerChatOrder(deps, { brandId: BRAND, chatId: CHAT, text, dialect: 'en', now });
  return { orders, captures, notices, deps, say };
}

/** Walks one capture to the address step and returns the state kept there. */
function toAddress(h: ReturnType<typeof setup>, startedAt: number) {
  h.say('I want to order 2 leather bag', startedAt);
  h.say('yes', startedAt + 1);
  h.say('Mona Adel', startedAt + 2);
  const state = h.captures.get(BRAND, CHAT);
  if (!state || state.step !== 'address') throw new Error('expected the address step');
  return state;
}

const chatOrders = (orders: SalesOrdersStore) => orders.listOrders(BRAND, { chatId: CHAT }).length;

describe('chat orders are recorded once per capture (#1132)', () => {
  it('replaying the final turn of the same capture gives one order, one notice and the same number', () => {
    const h = setup();
    const state = toAddress(h, 1_000);
    const first = h.say(ADDRESS, 2_000);
    // A crash after the order was written but before the capture was cleared: the capture is back.
    h.captures.put(BRAND, CHAT, state);
    const again = h.say(ADDRESS, 3_000);
    expect(first?.orderId).toBeDefined();
    expect(JSON.stringify(again)).toBe(JSON.stringify(first));
    expect(chatOrders(h.orders)).toBe(1);
    expect(h.notices).toHaveLength(1);
    expect(h.captures.get(BRAND, CHAT)).toBeNull();
  });

  it('a crash before the order is written leaves the capture, and finishing it records exactly once', () => {
    const h = setup();
    toAddress(h, 1_000);
    const failing: ChatOrderLaneDeps = { ...h.deps, orders: { upsertOrder: () => { throw new Error('disk full'); } } };
    expect(() => answerChatOrder(failing, { brandId: BRAND, chatId: CHAT, text: ADDRESS, dialect: 'en', now: 2_000 })).toThrow('disk full');
    expect(h.captures.get(BRAND, CHAT)?.step).toBe('address');
    const done = h.say(ADDRESS, 3_000);
    expect(done?.orderId).toBeDefined();
    expect(chatOrders(h.orders)).toBe(1);
  });

  it('a new capture by the same customer for the same item is a second order with its own number', () => {
    const h = setup();
    toAddress(h, 1_000);
    const first = h.say(ADDRESS, 2_000);
    toAddress(h, 10_000);
    const second = h.say(ADDRESS, 11_000);
    expect(second?.orderId ?? '').not.toBe(first?.orderId ?? '');
    expect(second?.replyText ?? '').not.toBe(first?.replyText ?? '');
    expect(chatOrders(h.orders)).toBe(2);
    expect(h.notices).toHaveLength(2);
  });

  it('the number comes from the capture, keeps its format and differs by chat', () => {
    const number = chatOrderNumber({ brandId: BRAND, chatId: CHAT, startedAt: 1_700_000_000_000 });
    expect(number).toMatch(/^WA-[0-9A-Z]+-[0-9A-F]{4}$/);
    expect(chatOrderNumber({ brandId: BRAND, chatId: CHAT, startedAt: 1_700_000_000_000 })).toBe(number);
    expect(chatOrderNumber({ brandId: BRAND, chatId: 'other@s.whatsapp.net', startedAt: 1_700_000_000_000 })).not.toBe(number);
  });
});
