/**
 * #1131 slice 2: a customer sends the reference of the transfer they made
 * for their chat order, and the order's claim goes to the owner's check.
 *
 * Only a message that talks about a transfer and carries one reference
 * counts; a screenshot alone changes nothing. The reply says the payment is
 * waiting for the owner's check and never that the order is paid. The owner
 * is told which order to check, without the reference or the customer's
 * words. Off unless the runtime passes the claims store.
 */
import { describeError, logEvent } from '../observability/safe-log';
import { CHAT_ORDER_PROVIDER, type SalesOrdersStore } from './orders-store';
import { normalizeReference, TransferClaimError, type TransferClaimStore } from './transfer-claims';
import type { SalesDialect } from './types';

export interface TransferClaimLaneDeps {
  claims: Pick<TransferClaimStore, 'get' | 'submit'>;
  orders: Pick<SalesOrdersStore, 'latestOrderForChat'>;
  notices?: { raise(input: { key: string; kind: string; severity?: 'info' | 'warning' | 'critical'; title: string; body?: string; now?: number }): unknown };
}

const TRANSFER_WORDS = /(حول[تنا]|حوّل[تنا]|تحويل|دفعت|سددت|انستا\s?باي|انستاباي|فودافون\s?كاش|محفظ|instapay|transfer(red)?|wired|paid|payment ref|wallet)/iu;

/** Wallet and phone numbers read as numbers to call, never as a transfer reference. */
const looksLikePhone = (token: string): boolean => /^(\+?20)?0?1[0125]\d{8}$/.test(token) || /^\+\d{10,15}$/.test(token);

const MARKER = /(رقم\s*(العملية|التحويل|المرجع|الحوالة)|المرجع|reference(\s*(no|number))?|ref\.?|transaction(\s*(id|no))?|#)\s*[:：]?\s*/iu;
const TOKEN = /[+A-Za-z0-9][A-Za-z0-9-]{3,}/g;

/**
 * The one transfer reference in the message, or none. A reference named after a word like "رقم
 * العملية" or "ref" is taken as it is; otherwise the message must hold exactly one code of six or
 * more letters and digits, so an amount like 4500 is never read as one.
 */
export function extractTransferReference(text: string): string | undefined {
  const normalized = text.normalize('NFKC');
  if (!TRANSFER_WORDS.test(normalized)) return undefined;
  const marked = MARKER.exec(normalized);
  if (marked) {
    const after = normalized.slice(marked.index + marked[0].length).match(TOKEN)?.[0];
    const reference = after && !looksLikePhone(after) ? normalizeReference(after) : undefined;
    if (reference) return reference;
  }
  const references = new Set((normalized.match(TOKEN) ?? [])
    .filter((token) => !looksLikePhone(token))
    .flatMap((token) => normalizeReference(token) ?? [])
    .filter((reference) => reference.length >= 6));
  return references.size === 1 ? [...references][0] : undefined;
}

const money = (cents: number, currency: string): string => `${(cents / 100).toFixed(2)} ${currency}`;

/** True when this turn is a transfer reference for the chat's pending chat order. */
export function transferClaimTurn(deps: Pick<TransferClaimLaneDeps, 'orders'>, input: { brandId: string; chatId: string; text: string }): boolean {
  if (!extractTransferReference(input.text)) return false;
  const order = deps.orders.latestOrderForChat(input.brandId, input.chatId);
  return Boolean(order && order.provider === CHAT_ORDER_PROVIDER && order.status === 'pending');
}

export function answerTransferClaim(
  deps: TransferClaimLaneDeps,
  input: { brandId: string; chatId: string; text: string; dialect: SalesDialect; now?: number; dryRun?: boolean },
): { replyText: string; reasoning: string } | undefined {
  const reference = extractTransferReference(input.text);
  if (!reference) return undefined;
  const order = deps.orders.latestOrderForChat(input.brandId, input.chatId);
  if (!order || order.provider !== CHAT_ORDER_PROVIDER || order.status !== 'pending') return undefined;
  const t = (ar: string, en: string) => (input.dialect === 'en' ? en : ar);
  const number = order.orderNumber ?? order.externalId;
  const waiting = t(
    `وصلني رقم التحويل لطلب ${number}. الدفع لسه مستني صاحب المحل يتأكد منه من عنده، وأول ما يتأكد هنبلغك.`,
    `I have the transfer reference for order ${number}. The payment is waiting for the shop to check it on their side; we'll tell you as soon as it's confirmed.`,
  );
  if (input.dryRun) return { replyText: waiting, reasoning: 'Transfer claim preview' };
  const before = deps.claims.get(input.brandId, order.id);
  if (before?.status === 'verified') {
    return { replyText: t(`الدفع لطلب ${number} اتأكد خلاص.`, `The payment for order ${number} is already confirmed.`), reasoning: 'Transfer claim already verified' };
  }
  let claim;
  try {
    claim = deps.claims.submit({ brandId: input.brandId, chatId: input.chatId, orderId: order.id, reference });
  } catch (error) {
    if (error instanceof TransferClaimError) return undefined;
    throw error;
  }
  if (claim.status === 'rejected') {
    return { replyText: t(`صاحب المحل مقدرش يطابق التحويل لطلب ${number}، وهيكلمك بخصوصه.`, `The shop couldn't match the transfer for order ${number} and will contact you about it.`), reasoning: 'Transfer claim was rejected' };
  }
  const conflict = claim.status === 'conflict';
  try {
    deps.notices?.raise({
      key: `transfer-claim:${order.id}`,
      kind: 'transfer-claim',
      severity: conflict ? 'warning' : 'info',
      title: conflict ? 'A transfer reference was sent for more than one order' : 'A customer sent a transfer reference for a chat order',
      body: `Order ${number}, ${money(order.totalCents, order.currency)}. Check the amount and the reference on your own statement before you mark it paid.`,
      now: input.now,
    });
  } catch (error) {
    // The claim stands without the notice; the pending claims list still shows it.
    logEvent('warn', 'transfer_claim_notice_failed', { error: describeError(error) });
  }
  return { replyText: waiting, reasoning: conflict ? 'Transfer claim held: reference already claimed' : 'Transfer claim submitted for the owner to check' };
}
