import type { SalesDialect, SalesOrder, SalesOrderStatus } from './types';

/**
 * #944: a customer's "cancel my order" becomes a request the owner confirms, never a cancel. Our
 * orders belong to an external store, so the order's status changes only through the store's
 * webhook or the owner; nothing here says an order is cancelled before that happens.
 */
export type CancellationEligibility =
  | { kind: 'eligible' }
  | { kind: 'eligible_refund' }
  | { kind: 'refused'; status: SalesOrderStatus }
  | { kind: 'already_terminal'; status: SalesOrderStatus };

/** The rule, from the order's status alone. */
const ELIGIBILITY: Record<SalesOrderStatus, CancellationEligibility['kind']> = {
  pending: 'eligible', paid: 'eligible_refund',
  fulfilled: 'refused', shipped: 'refused', delivered: 'refused',
  cancelled: 'already_terminal', refunded: 'already_terminal',
};

export function cancellationEligibility(status: SalesOrderStatus): CancellationEligibility {
  const kind = ELIGIBILITY[status];
  return kind === 'refused' || kind === 'already_terminal' ? { kind, status } : { kind };
}

export const isRecordableEligibility = (eligibility: CancellationEligibility): eligibility is { kind: 'eligible' | 'eligible_refund' } =>
  eligibility.kind === 'eligible' || eligibility.kind === 'eligible_refund';

const CANCELLATION_PATTERNS: RegExp[] = [
  /(الغ[يى]|ألغ[يى]|إلغ[يى]|الغاء|إلغاء|كنسل|اكنسل|كانسل)\s*(ال)?(طلب|أوردر|اوردر|اوردري|طلبي|الطلبية|order)/u,
  /(مش\s+عايز|مش\s+عاوز|مش\s+محتاج)\s+(ال)?(طلب|أوردر|اوردر|الطلبية)/u,
  /\bcancel\s+(my\s+|the\s+|this\s+)?order\b/i,
  /\b(i\s+)?(want|need)\s+to\s+cancel\b/i,
];

/** True when the customer asks to cancel a store order. */
export function detectCancellationIntent(text: string): boolean {
  const normalized = text.trim();
  return normalized.length > 0 && CANCELLATION_PATTERNS.some((pattern) => pattern.test(normalized));
}

const STATUS_NAME: Record<SalesOrderStatus, { ar: string; en: string }> = {
  pending: { ar: 'لسه بيتجهّز', en: 'still being prepared' },
  paid: { ar: 'مدفوع', en: 'paid' },
  fulfilled: { ar: 'اتجهّز للشحن', en: 'packed for shipping' },
  shipped: { ar: 'اتشحن', en: 'shipped' },
  delivered: { ar: 'اتسلّم', en: 'delivered' },
  cancelled: { ar: 'ملغي', en: 'cancelled' },
  refunded: { ar: 'اترد فلوسه', en: 'refunded' },
};

/**
 * What the customer is told. A recorded request is "received, waiting for the store's
 * confirmation"; the reply never says the order is cancelled.
 */
export function cancellationReply(order: Pick<SalesOrder, 'externalId' | 'orderNumber'>, eligibility: CancellationEligibility, dialect: SalesDialect): string {
  const id = order.orderNumber ?? order.externalId;
  const en = dialect === 'en';
  switch (eligibility.kind) {
    case 'eligible':
      return en
        ? `I've passed your request to cancel order ${id} to the store. It isn't cancelled yet; I'll confirm once the store does.`
        : `وصّلت طلب إلغاء الأوردر رقم ${id} للمتجر. الأوردر لسه ما اتلغاش، وهأكدلك أول ما المتجر يأكد.`;
    case 'eligible_refund':
      return en
        ? `I've passed your request to cancel order ${id} to the store. It's already paid, so the store will confirm the cancellation and how the refund works. It isn't cancelled yet.`
        : `وصّلت طلب إلغاء الأوردر رقم ${id} للمتجر. الأوردر مدفوع، فالمتجر هيأكد الإلغاء وطريقة رجوع الفلوس. لسه ما اتلغاش.`;
    case 'refused':
      return en
        ? `Order ${id} is already ${STATUS_NAME[eligibility.status].en}, so it can't be cancelled from here. I can pass a note to the store if you'd like.`
        : `الأوردر رقم ${id} ${STATUS_NAME[eligibility.status].ar} خلاص، فمش هينفع يتلغي من هنا. لو تحب أوصّل ملاحظتك للمتجر.`;
    default:
      return en
        ? `Order ${id} is already ${STATUS_NAME[eligibility.status].en}.`
        : `الأوردر رقم ${id} ${STATUS_NAME[eligibility.status].ar} بالفعل.`;
  }
}

export interface CancellationLaneDeps {
  orders: { latestOrderForChat(brandId: string, chatId: string): SalesOrder | null; orderForChatByExternalId(brandId: string, chatId: string, externalId: string): SalesOrder | null };
  requests: { request(input: { brandId: string; orderId: string; chatId: string; refundNeeded: boolean; now?: number }): { request: { id: string }; created: boolean } };
  /** #925 notice substrate, when the runtime has one. */
  notices?: { raise(input: { key: string; kind: string; severity?: 'info' | 'warning' | 'critical'; title: string; body?: string; now?: number }): unknown };
  namedOrderNumber(text: string): string | undefined;
}

export interface CancellationLaneAnswer {
  replyText: string;
  eligibility: CancellationEligibility;
  order: SalesOrder;
  requestId?: string;
}

/**
 * Answers a cancellation ask from the chat's own orders. A named number that is not one of this
 * chat's orders, or a chat with no order, gets no answer here, the same either way.
 */
export function answerCancellation(
  deps: CancellationLaneDeps,
  input: { brandId: string; chatId: string; text: string; dialect: SalesDialect; now?: number },
): CancellationLaneAnswer | undefined {
  const named = deps.namedOrderNumber(input.text);
  const order = named
    ? deps.orders.orderForChatByExternalId(input.brandId, input.chatId, named)
    : deps.orders.latestOrderForChat(input.brandId, input.chatId);
  if (!order) return undefined;
  const eligibility = cancellationEligibility(order.status);
  const replyText = cancellationReply(order, eligibility, input.dialect);
  if (!isRecordableEligibility(eligibility)) return { replyText, eligibility, order };
  // The request is stored before the notice, so a crash never leaves a notice with no request.
  const { request, created } = deps.requests.request({
    brandId: input.brandId, orderId: order.id, chatId: input.chatId, refundNeeded: eligibility.kind === 'eligible_refund', now: input.now,
  });
  if (created) {
    deps.notices?.raise({
      key: `order-cancellation:${request.id}:once`,
      kind: 'order-cancellation',
      severity: 'warning',
      title: 'A customer asked to cancel an order',
      body: eligibility.kind === 'eligible_refund'
        ? 'The order is paid, so a refund is involved. Approve or reject the request in Sales, then cancel the order in the store.'
        : 'Approve or reject the request in Sales, then cancel the order in the store.',
      now: input.now,
    });
  }
  return { replyText, eligibility, order, requestId: request.id };
}
