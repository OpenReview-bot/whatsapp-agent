import { describe, expect, it } from 'bun:test';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { registerSalesTools } from '../src/sales/sales-tools';
import { SalesAgent } from '../src/sales/sales-agent';
import { getStoreAdapter, namedOrderNumber } from '../src/sales/store-webhooks';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const BRAND = 'default';
const MINE = '201000000011@s.whatsapp.net';
const THEIRS = '201000000012@s.whatsapp.net';

function setup() {
  const journal = new ActionJournal({ dbPath: ':memory:' });
  const registry = new ToolRegistry(journal);
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  registerSalesTools({ registry, brandId: BRAND, catalog, pipeline, orders });
  const place = (externalId: string, chatId: string, status: 'paid' | 'shipped' = 'paid') => {
    const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId, status, totalCents: 15000, currency: 'EGP', items: [] });
    orders.assignOrderToChat(BRAND, order.id, `+${chatId.split('@')[0]}`);
  };
  let seq = 0;
  const lookup = (input: Record<string, unknown>, chatId = MINE) => {
    seq += 1;
    return registry.run({ brandId: BRAND, toolName: 'sales.order_status', workflowId: 'w', idempotencyKey: `k${seq}`, input, customerChatId: chatId });
  };
  const close = () => { journal.close(); catalog.close(); pipeline.close(); orders.close(); };
  return { orders, place, lookup, close };
}

describe('order lookup by order number (#943)', () => {
  it('finds the customer\'s own older order by its number, with or without the # sign', async () => {
    const h = setup();
    h.place('1001', MINE, 'shipped');
    h.place('1002', MINE);
    const byNumber = await h.lookup({ orderId: '1001' });
    expect(byNumber.output).toMatchObject({ found: true, order: { externalId: '1001', status: 'shipped' } });
    expect((await h.lookup({ orderId: '#1001' })).output).toEqual(byNumber.output);
    h.close();
  });

  it('keeps the latest-order answer when no number is given', async () => {
    const h = setup();
    h.place('1001', MINE);
    await Bun.sleep(5); // the latest order is the one updated last
    h.place('1002', MINE);
    expect((await h.lookup({})).output).toMatchObject({ found: true, order: { externalId: '1002' } });
    h.close();
  });

  it('answers another customer\'s order and a missing number the same way', async () => {
    const h = setup();
    h.place('1001', MINE);
    h.place('2001', THEIRS);
    const other = await h.lookup({ orderId: '2001' });
    const missing = await h.lookup({ orderId: '9999' });
    expect(other).toEqual(missing);
    expect(missing.output).toEqual({ found: false, reason: 'no_orders' });
    expect(h.orders.orderForChatByExternalId(BRAND, MINE, '2001')).toBeNull();
    h.close();
  });

  it('takes the chat from the turn, never from the model', async () => {
    const h = setup();
    h.place('2001', THEIRS);
    expect(String(await h.lookup({ orderId: '2001', chatId: THEIRS }).catch((err: unknown) => err))).toContain('Invalid tool manifest arguments');
    h.close();
  });

  it('refuses an order number that is too long or carries other characters', async () => {
    const h = setup();
    for (const orderId of ['x'.repeat(65), '1001; DROP', '../1001', '']) {
      expect(String(await h.lookup({ orderId }).catch((err: unknown) => err))).toContain('Invalid tool arguments');
    }
    h.close();
  });
});

describe('order numbers the customer sees (#943)', () => {
  it('keeps the customer-visible order number beside its long id and finds the order by either', async () => {
    const h = setup();
    const parsed = getStoreAdapter('nuvemshop').parseEvent({ event: 'order/paid', id: 5551234567890, order: { id: 5551234567890, number: 1001, total: '150.00', currency: 'EGP', products: [] } });
    const input = parsed.kind === 'order' ? parsed.order : undefined;
    expect(input).toMatchObject({ externalId: '5551234567890', orderNumber: '1001' });
    if (!input) throw new Error('expected an order');
    const { order } = h.orders.upsertOrder(BRAND, input);
    h.orders.assignOrderToChat(BRAND, order.id, `+${MINE.split('@')[0]}`);
    for (const orderId of ['1001', '#1001', '5551234567890']) {
      expect((await h.lookup({ orderId })).output).toMatchObject({ found: true, order: { externalId: '5551234567890', orderNumber: '1001' } });
    }
    h.close();
  });

  it('reads the number named in a status question', () => {
    expect(namedOrderNumber('where is my order #1001?')).toBe('1001');
    expect(namedOrderNumber('فين الطلب رقم 1001')).toBe('1001');
    expect(namedOrderNumber('فين الطلب بتاعي؟')).toBeUndefined();
  });

  it('answers a numbered status question with that order, not the latest one', async () => {
    const h = setup();
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    pipeline.saveConfig(BRAND, { enabled: true });
    h.place('1001', MINE, 'shipped');
    await Bun.sleep(5);
    h.place('1002', MINE);
    const agent = new SalesAgent({ model: llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), catalog, pipeline, orders: h.orders });
    const ask = (text: string) => agent.handleTurn({
      brandId: BRAND,
      message: { id: `m-${text.length}`, chatId: MINE, sender: MINE, text, timestamp: Date.now(), isFromMe: false, type: 'text' },
      agentMode: 'autopilot',
    });
    expect((await ask('فين الطلب رقم 1001')).decision.replyText).toContain('1001');
    expect((await ask('فين الطلب رقم 1001')).decision.replyText).not.toContain('1002');
    expect((await ask('فين الطلب بتاعي؟')).decision.replyText).toContain('1002');
    expect((await ask('فين الطلب رقم 9999')).decision.intent).not.toBe('sales_order_status');
    catalog.close(); pipeline.close(); h.close();
  });
});
