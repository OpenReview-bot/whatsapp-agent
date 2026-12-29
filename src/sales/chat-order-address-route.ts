import type { Hono } from 'hono';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';
import type { ChatOrderCaptureStore } from './chat-order-capture-store';
import type { SalesOrdersStore } from './orders-store';
import { validBrand } from './sales-feed-routes';

/**
 * #945: the delivery address of an order taken in the chat, for the owner who fulfills it. It is
 * served on its own route, owner session only, so each read lands in the audit chain (#930).
 */
export function registerChatOrderAddressRoute(app: Hono, deps: { orders: Pick<SalesOrdersStore, 'getOrder'>; captures: Pick<ChatOrderCaptureStore, 'addressFor'> }): void {
  const path = '/api/brands/:brandId/sales/orders/:orderId/delivery-address';
  app.use(path, async (c, next) => {
    if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
    return next();
  });
  app.get(path, (c) => {
    const { brandId, orderId } = c.req.param();
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    if (!deps.orders.getOrder(brandId, orderId)) return c.json({ error: 'Order not found' }, 404);
    const address = deps.captures.addressFor(brandId, orderId);
    return address === null ? c.json({ error: 'No delivery address for this order' }, 404) : c.json({ orderId, address });
  });
}
