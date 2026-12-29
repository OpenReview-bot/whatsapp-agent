import { describe, expect, it } from 'bun:test';
import { OrderCancellationStore } from '../src/sales/order-cancellation-store';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesAgent } from '../src/sales/sales-agent';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const BRAND = 'default';
const MINE = '201000000044@s.whatsapp.net';

function setup() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const requests = new OrderCancellationStore({ dbPath: ':memory:' });
  const place = (externalId: string, chatId: string, status: 'pending') => {
    const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId, status, totalCents: 15000, currency: 'EGP', items: [] });
    orders.assignOrderToChat(BRAND, order.id, `+${chatId.split('@')[0]}`);
  };
  return { orders, requests, place };
}

async function laneTurn(withLane: boolean) {
  const h = setup();
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  pipeline.saveConfig(BRAND, { enabled: true });
  h.place('1001', MINE, 'pending');
  let modelCalls = 0;
  const agent = new SalesAgent({
    model: llmProviderFromGeminiStub({ generateContent: async () => { modelCalls += 1; return { text: '{}' }; } }),
    catalog, pipeline, orders: h.orders, ...(withLane ? { cancellations: { requests: h.requests, notices: { raise: () => undefined } } } : {}),
  });
  const handles = agent.shouldHandleTurn(BRAND, MINE, 'عايز الغي الطلب');
  const result = await agent.handleTurn({
    brandId: BRAND, agentMode: 'autopilot',
    message: { id: 'm1', chatId: MINE, sender: MINE, text: 'عايز الغي الطلب', timestamp: Date.now(), isFromMe: false, type: 'text' },
  });
  const requests = h.requests.list(BRAND).length;
  catalog.close(); pipeline.close();
  return { handles, result, requests, modelCalls };
}


describe('cancellation lane in the sales agent (#944)', () => {
  it('answers by code and records the request when the lane is on', async () => {
    const on = await laneTurn(true);
    expect(on.handles).toBe(true);
    expect(on.result.decision.intent).toBe('sales_order_cancellation_request');
    expect(on.result.decision.replyText).toContain('لسه ما اتلغاش');
    expect(on.requests).toBe(1);
    expect(on.modelCalls).toBe(0);
  });

  it('records nothing and leaves the turn alone when the lane is off', async () => {
    const off = await laneTurn(false);
    expect(off.result.decision.intent).not.toBe('sales_order_cancellation_request');
    expect(off.requests).toBe(0);
  });
});
