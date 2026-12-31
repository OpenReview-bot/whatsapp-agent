import { afterEach, describe, expect, it } from 'bun:test';
import { ChatOrderCaptureStore } from '../src/sales/chat-order-capture-store';
import { answerChatOrder } from '../src/sales/chat-order-lane';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { TransferClaimStore } from '../src/sales/transfer-claims';
import { answerTransferClaim, extractTransferReference, transferClaimTurn } from '../src/sales/transfer-claim-lane';

const BRAND = 'default';
const CHAT = '201000011310@s.whatsapp.net';
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

function setup(offerTransfer = true) {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const captures = new ChatOrderCaptureStore({ dbPath: ':memory:' });
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const claims = new TransferClaimStore({ dbPath: ':memory:' });
  closers.push(orders, captures, catalog, claims);
  catalog.upsertItem(BRAND, { sku: 'BAG-1', name: 'Leather bag', category: 'bags', priceCents: 45_000, currency: 'EGP', stockCount: 5, benefits: [] });
  const notices: Array<{ title: string; body?: string; severity?: string }> = [];
  const raise = (input: { title: string; body?: string; severity?: string }) => notices.push(input);
  const chat = { captures, orders, catalog, notices: { raise }, offerTransfer };
  const transfers = { claims, orders, notices: { raise } };
  const order = (dialect: 'en' | 'ar-EG' = 'en') => {
    for (const text of ['I want to order 2 leather bag', 'yes', 'Mona Adel', 'Nasr City, Abbas El Akkad St, building 12, flat 4']) {
      const answer = answerChatOrder(chat, { brandId: BRAND, chatId: CHAT, text, dialect });
      if (answer?.orderId) return answer;
    }
    throw new Error('expected an order');
  };
  return { orders, claims, notices, transfers, order };
}

describe('transfer references in the chat (#1131)', () => {
  it('reads one reference from a message about a transfer, and nothing else', () => {
    expect(extractTransferReference('حولت 4500 جنيه، رقم العملية 778899123')).toBe('778899123');
    expect(extractTransferReference('I transferred it, ref: TRX-7788-99')).toBe('TRX778899');
    expect(extractTransferReference('دفعت انستاباي 55667788 من رقم 01012345678')).toBe('55667788');
    expect(extractTransferReference('رقم العملية 778899123')).toBeUndefined();
    expect(extractTransferReference('I paid 4500')).toBeUndefined();
    expect(extractTransferReference('transfer done 11223344 and 55667788')).toBeUndefined();
    expect(extractTransferReference('حولت من 01012345678')).toBeUndefined();
  });

  it('the recorded order says how to send a reference, and only when transfers are on', () => {
    expect(setup(true).order().replyText).toContain('send the transfer reference here');
    expect(setup(false).order().replyText).not.toContain('transfer');
  });

  it('a reference puts the payment in waiting for the shop, never paid, and tells the owner which order', () => {
    const h = setup();
    const placed = h.order();
    const text = 'I transferred it, ref TRX778899';
    expect(transferClaimTurn(h.transfers, { brandId: BRAND, chatId: CHAT, text })).toBe(true);
    const answer = answerTransferClaim(h.transfers, { brandId: BRAND, chatId: CHAT, text, dialect: 'en' });
    expect(answer?.replyText).toContain('waiting for the shop to check it');
    expect(answer?.replyText).not.toMatch(/is paid|payment is confirmed|marked paid/i);
    expect(h.claims.get(BRAND, placed.orderId ?? '')?.status).toBe('submitted');
    expect(h.orders.latestOrderForChat(BRAND, CHAT)?.status).toBe('pending');
    const notice = h.notices.at(-1);
    expect(notice?.title).toBe('A customer sent a transfer reference for a chat order');
    expect(JSON.stringify(notice)).not.toContain('778899');
  });

  it('answers in Egyptian Arabic, and a preview writes nothing', () => {
    const h = setup();
    const placed = h.order('ar-EG');
    const preview = answerTransferClaim(h.transfers, { brandId: BRAND, chatId: CHAT, text: 'حولت، رقم العملية 778899123', dialect: 'ar-EG', dryRun: true });
    expect(preview?.replyText).toContain('مستني صاحب المحل يتأكد منه');
    expect(h.claims.get(BRAND, placed.orderId ?? '')).toBeNull();
  });

  it('after the owner verifies, the customer hears it is confirmed; with no pending chat order the lane stays out', () => {
    const h = setup();
    const placed = h.order();
    answerTransferClaim(h.transfers, { brandId: BRAND, chatId: CHAT, text: 'transferred, ref TRX778899', dialect: 'en' });
    h.claims.verify(h.orders, { brandId: BRAND, orderId: placed.orderId ?? '', amountCents: 90_000, reference: 'TRX778899' });
    expect(transferClaimTurn(h.transfers, { brandId: BRAND, chatId: CHAT, text: 'transferred, ref TRX778899' })).toBe(false);
    const fresh = setup();
    expect(transferClaimTurn(fresh.transfers, { brandId: BRAND, chatId: CHAT, text: 'transferred, ref TRX778899' })).toBe(false);
    expect(answerTransferClaim(fresh.transfers, { brandId: BRAND, chatId: CHAT, text: 'transferred, ref TRX778899', dialect: 'en' })).toBeUndefined();
  });
});
