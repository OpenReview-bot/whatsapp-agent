import { describeError, logEvent } from '../observability/safe-log';
import type { CapturedOrder } from './chat-order-capture';
import { chatOrderNumber, type ChatOrderCaptureStore } from './chat-order-capture-store';
import { CHAT_ORDER_PROVIDER, type SalesOrdersStore } from './orders-store';
import type { SalesOrder } from './types';

export interface ChatOrderRecordDeps {
  orders: Pick<SalesOrdersStore, 'upsertOrder'>;
  captures: Pick<ChatOrderCaptureStore, 'saveAddress'>;
  /** #925 notice substrate, when the runtime has one. */
  notices?: { raise(input: { key: string; kind: string; severity?: 'info' | 'warning' | 'critical'; title: string; body?: string; now?: number }): unknown };
}

const money = (cents: number, currency: string): string => `${(cents / 100).toFixed(2)} ${currency}`;

/**
 * #945: writes a confirmed chat order as a local cash-on-delivery order the owner fulfills by hand,
 * keeps its address beside it, and tells the owner. The order is pending until the owner moves it;
 * stock is not touched. The notice names the item and total, never the customer's name or address.
 */
export function recordCapturedOrder(deps: ChatOrderRecordDeps, input: { brandId: string; chatId: string; order: CapturedOrder; now?: number }): SalesOrder {
  const now = input.now ?? Date.now();
  const number = chatOrderNumber(now);
  const { order } = deps.orders.upsertOrder(input.brandId, {
    provider: CHAT_ORDER_PROVIDER, externalId: number, orderNumber: number, chatId: input.chatId, status: 'pending',
    totalCents: input.order.totalCents, currency: input.order.currency, customerName: input.order.customerName,
    items: [{ sku: input.order.sku, name: input.order.itemName, qty: input.order.quantity, priceCents: input.order.unitCents }],
  });
  deps.captures.saveAddress(input.brandId, input.chatId, order.id, input.order.address, now);
  try {
    deps.notices?.raise({
      key: `chat-order:${order.id}`,
      kind: 'chat-order',
      severity: 'info',
      title: 'A customer placed a cash-on-delivery order in the chat',
      body: `Order ${number}: ${input.order.quantity} × ${input.order.itemName}, ${money(input.order.totalCents, input.order.currency)}. Confirm delivery with the customer.`,
      now,
    });
  } catch (error) {
    // The order stands without the notice; the orders list still shows it.
    logEvent('warn', 'chat_order_notice_failed', { error: describeError(error) });
  }
  return order;
}
