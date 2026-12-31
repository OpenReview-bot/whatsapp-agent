import type { Hono } from 'hono';
import { isRecord } from '../mcp/records';
import type { AuditChain } from '../security/audit-chain';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';
import type { SalesOrdersStore } from './orders-store';
import { validBrand } from './sales-feed-routes';
import { TransferClaimError, type TransferClaimStore } from './transfer-claims';

/**
 * #1131 slice 3: the owner's side of prepaid transfer claims. The list shows each claim waiting on
 * the owner with its order and the reference the customer sent, and each read of it is audited
 * (#930). Verify takes the amount received and the reference on the owner's own statement; reject
 * turns a claim down. Both are audited without the reference. Owner session only.
 */
export interface TransferClaimRoutesDeps {
  claims: Pick<TransferClaimStore, 'pending' | 'verify' | 'reject'>;
  orders: Pick<SalesOrdersStore, 'getOrder' | 'upsertOrder'>;
  audit: Pick<AuditChain, 'recordChange'>;
}

const STATUS_FOR: Record<TransferClaimError['code'], 400 | 404 | 409> = {
  invalid_reference: 400, no_claim: 404, no_order: 404, not_pending: 409, not_payable: 409,
  amount_mismatch: 409, reference_mismatch: 409, already_used: 409,
};

export function registerTransferClaimRoutes(app: Hono, deps: TransferClaimRoutesDeps): void {
  const base = '/api/brands/:brandId/sales/transfer-claims';
  for (const path of [base, `${base}/*`]) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      c.header('Cache-Control', 'no-store');
      return next();
    });
  }

  app.get(base, (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const claims = deps.claims.pending(brandId).map((claim) => {
      const order = deps.orders.getOrder(brandId, claim.orderId);
      return {
        orderId: claim.orderId, chatId: claim.chatId, reference: claim.reference, status: claim.status,
        submittedAt: claim.submittedAt, decidedAt: claim.decidedAt,
        order: order ? { number: order.orderNumber ?? order.externalId, totalCents: order.totalCents, currency: order.currency, status: order.status } : null,
      };
    });
    return c.json({ claims });
  });

  app.post(`${base}/:orderId/verify`, async (c) => {
    const { brandId, orderId } = c.req.param();
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const body: unknown = await c.req.json().catch(() => undefined);
    const input = isRecord(body) ? body : {};
    if (typeof input.amountCents !== 'number' || typeof input.reference !== 'string') {
      return c.json({ error: 'amountCents (a whole number) and reference are required' }, 400);
    }
    try {
      const claim = deps.claims.verify(deps.orders, { brandId, orderId, amountCents: input.amountCents, reference: input.reference });
      deps.audit.recordChange({ actor: 'owner', action: 'transfer_claim.verify', entity: 'order', entityId: orderId }, { paid: false }, { paid: true });
      return c.json({ claim: { orderId: claim.orderId, status: claim.status, decidedAt: claim.decidedAt } });
    } catch (error) {
      if (error instanceof TransferClaimError) return c.json({ error: error.message, code: error.code }, STATUS_FOR[error.code]);
      throw error;
    }
  });

  app.post(`${base}/:orderId/reject`, (c) => {
    const { brandId, orderId } = c.req.param();
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    try {
      const claim = deps.claims.reject(brandId, orderId);
      deps.audit.recordChange({ actor: 'owner', action: 'transfer_claim.reject', entity: 'order', entityId: orderId }, { rejected: false }, { rejected: true });
      return c.json({ claim: { orderId: claim.orderId, status: claim.status, decidedAt: claim.decidedAt } });
    } catch (error) {
      if (error instanceof TransferClaimError) return c.json({ error: error.message, code: error.code }, STATUS_FOR[error.code]);
      throw error;
    }
  });
}
