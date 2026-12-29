import { afterEach, describe, expect, it } from 'bun:test';
import { ChatOrderCaptureStore } from '../src/sales/chat-order-capture-store';
import { CAPTURE_TTL_MS } from '../src/sales/chat-order-capture';
import { answerChatOrder } from '../src/sales/chat-order-lane';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesAgent } from '../src/sales/sales-agent';
import type { AgentMode } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const BRAND = 'default';
const CHAT = '201000000945@s.whatsapp.net';
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

function setup() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const captures = new ChatOrderCaptureStore({ dbPath: ':memory:' });
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  closers.push(orders, captures, catalog, pipeline);
  pipeline.saveConfig(BRAND, { enabled: true, dialect: 'en' });
  catalog.upsertItem(BRAND, { sku: 'BAG-1', name: 'Leather bag', category: 'bags', priceCents: 45_000, currency: 'EGP', stockCount: 3, benefits: [] });
  const notices: unknown[] = [];
  const chatOrders = { captures, orders, catalog, notices: { raise: (input: unknown) => notices.push(input) } };
  return { orders, captures, catalog, pipeline, notices, chatOrders };
}

describe('in-chat order capture in the sales agent (#945)', () => {
  it('takes an order over several turns by code on autopilot, records it, and tells the customer the number', async () => {
    const h = setup();
    let modelCalls = 0;
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({ generateContent: async () => { modelCalls += 1; return { text: '{}' }; } }),
      catalog: h.catalog, pipeline: h.pipeline, orders: h.orders, chatOrders: h.chatOrders,
    });
    const turn = async (text: string, agentMode: AgentMode = 'autopilot') => {
      expect(agent.shouldHandleTurn(BRAND, CHAT, text)).toBe(true);
      return agent.handleTurn({ brandId: BRAND, agentMode, message: { id: `m-${text}`, chatId: CHAT, sender: CHAT, text, timestamp: Date.now(), isFromMe: false, type: 'text' } });
    };
    expect((await turn('I want to order the leather bag')).decision.replyText).toContain('How many');
    expect((await turn('2')).decision.replyText).toContain('900.00 EGP');
    await turn('yes');
    await turn('Mona Adel');
    const done = await turn('Nasr City, Abbas El Akkad St, building 12');
    expect(done.decision.intent).toBe('sales_chat_order');
    expect(done.decision.replyText).toMatch(/Your order number is WA-/);
    expect(modelCalls).toBe(0);
    expect(h.orders.latestOrderForChat(BRAND, CHAT)).toMatchObject({ provider: 'whatsapp', totalCents: 90_000, status: 'pending' });
    expect(h.notices).toHaveLength(1);
    expect(h.captures.get(BRAND, CHAT)).toBeNull();
  });

  it('leaves copilot turns to the normal flow, so no step advances on a draft', async () => {
    const h = setup();
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }),
      catalog: h.catalog, pipeline: h.pipeline, orders: h.orders, chatOrders: h.chatOrders,
    });
    const result = await agent.handleTurn({ brandId: BRAND, agentMode: 'copilot', message: { id: 'm1', chatId: CHAT, sender: CHAT, text: 'I want to order the leather bag', timestamp: Date.now(), isFromMe: false, type: 'text' } });
    expect(result.decision.intent).not.toBe('sales_chat_order');
    expect(h.captures.get(BRAND, CHAT)).toBeNull();
  });

  it('previews without writing, and drops an expired capture before reading the turn afresh', () => {
    const h = setup();
    const preview = answerChatOrder(h.chatOrders, { brandId: BRAND, chatId: CHAT, text: 'I want to order 1 leather bag', dialect: 'en', now: 1_000, dryRun: true });
    expect(preview?.replyText).toContain('450.00 EGP');
    expect(h.captures.get(BRAND, CHAT)).toBeNull();

    answerChatOrder(h.chatOrders, { brandId: BRAND, chatId: CHAT, text: 'I want to order 1 leather bag', dialect: 'en', now: 1_000 });
    expect(h.captures.get(BRAND, CHAT)?.step).toBe('confirm');
    expect(answerChatOrder(h.chatOrders, { brandId: BRAND, chatId: CHAT, text: 'yes', dialect: 'en', now: 2_000 + CAPTURE_TTL_MS })).toBeUndefined();
    expect(h.captures.get(BRAND, CHAT)).toBeNull();
  });
});
