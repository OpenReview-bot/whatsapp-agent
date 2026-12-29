import { describe, expect, it } from 'bun:test';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { registerSalesTools } from '../src/sales/sales-tools';

const BRAND = 'default';
const CHAT = '201000000031@s.whatsapp.net';
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const journal = new ActionJournal({ dbPath: ':memory:' });
  const registry = new ToolRegistry(journal);
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  registerSalesTools({ registry, brandId: BRAND, catalog, pipeline, orders });
  const place = (externalId: string, status: 'paid' | 'delivered') => {
    const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId, status, totalCents: 15000, currency: 'EGP', items: [] });
    orders.assignOrderToChat(BRAND, order.id, '+201000000031');
    return order;
  };
  const status = async (orderId: string) => (await registry.run({
    brandId: BRAND, toolName: 'sales.order_status', workflowId: 'w', idempotencyKey: orderId, input: { orderId }, customerChatId: CHAT,
  })).output;
  const close = () => { journal.close(); catalog.close(); pipeline.close(); orders.close(); };
  return { pipeline, place, status, close };
}

describe('delivery estimate in the order answer (#943)', () => {
  it('adds the estimate to the tool answer only when the owner set a window', async () => {
    const h = setup();
    const order = h.place('1001', 'paid');
    expect(await h.status('1001')).not.toHaveProperty('estimatedDelivery');
    h.pipeline.saveConfig(BRAND, { deliveryEstimateDays: { minDays: 2, maxDays: 4 } });
    expect(await h.status('1001')).toMatchObject({
      found: true,
      estimatedDelivery: { earliest: order.createdAt + 2 * DAY, latest: order.createdAt + 4 * DAY, isEstimate: true },
    });
    h.close();
  });

  it('leaves the estimate out for an order that already arrived', async () => {
    const h = setup();
    h.place('1002', 'delivered');
    h.pipeline.saveConfig(BRAND, { deliveryEstimateDays: { minDays: 2, maxDays: 4 } });
    expect(await h.status('1002')).not.toHaveProperty('estimatedDelivery');
    h.close();
  });
});
