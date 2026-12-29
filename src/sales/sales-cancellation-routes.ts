import type { Hono } from 'hono';
import type { AgentDraft } from '../domain/types';
import { decidedReply } from './order-cancellation';
import type { CancellationRequest, OrderCancellationStore } from './order-cancellation-store';
import type { SalesDialect } from './types';
import type { SalesOrdersStore } from './orders-store';
import { validBrand } from './sales-feed-routes';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';

/**
 * #944: the owner's view of customer cancellation requests. Approving only marks the request;
 * the owner still cancels the order in the store, and the order's status follows the store.
 */
export interface CancellationRoutesDeps {
  requests: OrderCancellationStore;
  orders: Pick<SalesOrdersStore, 'getOrder'>;
  /** Where the decision reply waits for the owner to send it; nothing is sent from here. */
  drafts?: { saveDraft(draft: AgentDraft): void };
  dialect?: (brandId: string) => SalesDialect;
}

/**
 * The customer hears the owner's decision as a pending draft in their chat, worded like the agent's
 * own answer to a follow-up ask. The owner sends it, edits it or drops it; one draft per request.
 */
function draftDecisionReply(deps: CancellationRoutesDeps, brandId: string, request: CancellationRequest, decision: 'approved' | 'rejected'): boolean {
  const order = deps.orders.getOrder(brandId, request.orderId);
  if (!deps.drafts || !order) return false;
  const now = Date.now();
  deps.drafts.saveDraft({
    id: `draft_cancellation_${request.id}`,
    chatId: request.chatId,
    incomingMessageId: `cancellation_${request.id}`,
    incomingText: '[Order cancellation decision]',
    proposedReply: decidedReply(order, decision, deps.dialect?.(brandId) ?? 'ar-EG'),
    reasoning: `The owner ${decision} the customer's cancellation request for this order.`,
    confidence: 1,
    createdAt: now,
    status: 'pending',
    intent: 'sales_order_cancellation_decision',
    gate: { action: 'draft', reason: 'cancellation_decision', features: { deterministic: true } },
  });
  return true;
}

export function registerSalesCancellationRoutes(app: Hono, deps: CancellationRoutesDeps): void {
  // The list holds customers' chat ids and their orders: like the orders routes, an open-local
  // dashboard is not an owner session unless explicitly opted in.
  for (const path of ['/api/brands/:brandId/sales/cancellation-requests', '/api/brands/:brandId/sales/cancellation-requests/*']) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      return next();
    });
  }
  app.get('/api/brands/:brandId/sales/cancellation-requests', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const state = c.req.query('state');
    if (state !== undefined && state !== 'pending' && state !== 'approved' && state !== 'rejected') return c.json({ error: 'Invalid state' }, 400);
    const requests = deps.requests.list(brandId, state);
    const ordersById = Object.fromEntries(requests.map((request) => {
      const order = deps.orders.getOrder(brandId, request.orderId);
      return [request.orderId, order ? { externalId: order.externalId, orderNumber: order.orderNumber, provider: order.provider, status: order.status } : null];
    }));
    // A request recorded while pending needs a refund once the order is paid.
    return c.json({ requests: requests.map((request) => Object.assign(request, {
      order: ordersById[request.orderId] ?? null,
      refundNeeded: request.refundNeeded || ordersById[request.orderId]?.status === 'paid',
    })) });
  });

  for (const [path, decision] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
    app.post(`/api/brands/:brandId/sales/cancellation-requests/:id/${path}`, (c) => {
      const brandId = c.req.param('brandId');
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      const resolved = deps.requests.resolve({ brandId, id: c.req.param('id'), decision, actor: 'owner' });
      if (!resolved) return c.json({ error: 'Cancellation request not found' }, 404);
      const { decidedNow, ...request } = resolved;
      if (request.state !== decision) return c.json({ error: `Already ${request.state}`, request }, 409);
      // A repeat of the same decision drafts nothing, so a reply already sent is never queued again.
      const replyDrafted = decidedNow && draftDecisionReply(deps, brandId, request, decision);
      return c.json({
        request,
        replyDrafted,
        ...(decision === 'approved' ? { next: 'Cancel the order in the store; its status here follows the store.' } : {}),
      });
    });
  }
}
