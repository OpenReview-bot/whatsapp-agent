import { advanceCapture, captureExpired, detectOrderIntent, startCapture, type CaptureCatalog } from './chat-order-capture';
import type { ChatOrderCaptureStore } from './chat-order-capture-store';
import { recordCapturedOrder, type ChatOrderRecordDeps } from './chat-order-record';
import type { SalesCatalogStore } from './catalog-store';
import type { SalesDialect } from './types';

/** #945: off unless the owner turns it on; the capture also needs the runtime to pass the lane. */
export const CHAT_ORDER_CAPTURE_FLAG = 'WA_CHAT_ORDER_CAPTURE';
export const chatOrderCaptureEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env[CHAT_ORDER_CAPTURE_FLAG] === '1';

export interface ChatOrderLaneDeps extends Omit<ChatOrderRecordDeps, 'captures'> {
  captures: Pick<ChatOrderCaptureStore, 'get' | 'put' | 'saveAddress'>;
  catalog: Pick<SalesCatalogStore, 'searchItems' | 'getItem'>;
  /** #1131: the owner takes transfers too, so the recorded order says how to send the reference. */
  offerTransfer?: boolean;
}

export interface ChatOrderLaneAnswer {
  readonly replyText: string;
  readonly reasoning: string;
  readonly orderId?: string;
}

const MAX_MATCHES = 5;

function catalogFor(deps: ChatOrderLaneDeps, brandId: string): CaptureCatalog {
  return {
    search: (text) => deps.catalog.searchItems(brandId, text, MAX_MATCHES),
    get: (sku) => deps.catalog.getItem(brandId, sku) ?? undefined,
  };
}

/** True when this turn belongs to the order capture: a live capture, or a new order request. */
export function chatOrderTurn(deps: Pick<ChatOrderLaneDeps, 'captures'>, input: { brandId: string; chatId: string; text: string; now?: number }): boolean {
  const state = deps.captures.get(input.brandId, input.chatId);
  if (state && !captureExpired(state, input.now ?? Date.now())) return true;
  return detectOrderIntent(input.text);
}

/**
 * Answers one customer turn of an order capture by code. A live capture takes the turn first; an
 * expired one is dropped and the turn read afresh. A preview (a dry run) answers and writes nothing.
 */
export function answerChatOrder(
  deps: ChatOrderLaneDeps,
  input: { brandId: string; chatId: string; text: string; dialect: SalesDialect; now?: number; dryRun?: boolean },
): ChatOrderLaneAnswer | undefined {
  const now = input.now ?? Date.now();
  const catalog = catalogFor(deps, input.brandId);
  let state = deps.captures.get(input.brandId, input.chatId);
  if (state && captureExpired(state, now)) {
    if (!input.dryRun) deps.captures.put(input.brandId, input.chatId, null);
    state = null;
  }
  const step = state
    ? advanceCapture(state, input.text, now, catalog, input.dialect)
    : detectOrderIntent(input.text) ? startCapture(input.text, now, catalog, input.dialect) : null;
  if (!step) return undefined;
  if (input.dryRun) return { replyText: step.reply, reasoning: 'Order capture preview' };
  if (!step.order) {
    deps.captures.put(input.brandId, input.chatId, step.state);
    return { replyText: step.reply, reasoning: `Order capture at step ${step.state?.step ?? 'ended'}` };
  }
  // #1132: the order is written before the capture is cleared, so a crash between the two leaves the
  // capture to be finished again, and finishing it again finds the same order instead of a second one.
  const order = recordCapturedOrder(deps, { brandId: input.brandId, chatId: input.chatId, order: step.order, now, captureStartedAt: state?.startedAt });
  deps.captures.put(input.brandId, input.chatId, step.state);
  const number = order.orderNumber ?? order.externalId;
  const transfer = !deps.offerTransfer ? ''
    : input.dialect === 'en' ? ' If you would rather pay by transfer, send the transfer reference here once you have paid.'
      : ' ولو حابب تدفع بالتحويل، ابعت رقم التحويل هنا بعد ما تحوّل.';
  const suffix = input.dialect === 'en' ? ` Your order number is ${number}.${transfer}` : ` رقم طلبك ${number}.${transfer}`;
  return { replyText: `${step.reply}${suffix}`, reasoning: 'Chat order recorded', orderId: order.id };
}
