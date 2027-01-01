/**
 * Catalog, order and cart webhook handlers (docs/salla/02 §5.2, docs/salla/03), plus the internal
 * `salla.initial_catalog_pull` job that an authorize queues once the store profile is read.
 */
import { SallaCatalogSync } from '../../sync/catalog-sync';
import type { SallaCartRecovery } from '../../sync/cart-recovery';
import type { SallaOrderSync } from '../../sync/order-sync';
import type { SallaEventHandler } from '../worker';

export const INITIAL_CATALOG_PULL = 'salla.initial_catalog_pull';
export const PRODUCT_UPSERT_EVENTS = ['product.created', 'product.updated', 'product.available'] as const;
export const ORDER_UPDATE_EVENTS = ['order.updated', 'order.status.updated', 'order.cancelled'] as const;

export function commerceHandlers(deps: { catalog: SallaCatalogSync; carts: SallaCartRecovery; orders: SallaOrderSync }): Map<string, SallaEventHandler> {
  const handlers = new Map<string, SallaEventHandler>();
  handlers.set(INITIAL_CATALOG_PULL, async ({ merchantId }) => {
    await deps.catalog.initialPull(merchantId);
  });
  for (const event of PRODUCT_UPSERT_EVENTS) {
    handlers.set(event, ({ merchantId, data }) => {
      deps.catalog.upsertProduct(merchantId, SallaCatalogSync.productOf(data));
    });
  }
  handlers.set('product.deleted', ({ merchantId, data }) => {
    deps.catalog.removeProduct(merchantId, data.id);
  });
  handlers.set('order.created', ({ merchantId, data }) => {
    deps.orders.handleOrderCreated(merchantId, data);
  });
  for (const event of ORDER_UPDATE_EVENTS) {
    handlers.set(event, ({ merchantId, data }) => {
      deps.orders.recordOrder(merchantId, event, data);
    });
  }
  handlers.set('abandoned.cart', ({ merchantId, data }) => {
    deps.carts.ingest(merchantId, data);
  });
  return handlers;
}
