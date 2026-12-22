import type { Context, Hono } from 'hono';
import type { CampaignRevenueReport } from './rollup';
import type { ConversionSuppressionCounts } from './store';
import type { PendingClickCounts } from './types';
import type { PaymentEvidencePreview } from '../sales/payment-evidence';

export interface OwnerAttributionReport {
  brandId: string;
  read: () => CampaignRevenueReport;
  /**
   * #463: what was planned for the ad platforms, what went and what did not. Optional so a
   * runtime without the conversion outbox answers exactly as it did before.
   */
  ledger?: () => { idempotencyKey: string; eventName: string; state: string; attempts: number; suppressionReason?: string }[];
  /**
   * #463: how many conversions suppression held back, by reason. The owner sees the
   * conversions that deliberately never left, not only the ones that did.
   */
  suppressionCounts?: () => ConversionSuppressionCounts;
  /**
   * #463 slice b: funnel capture health — clicks waiting for their first inbound,
   * clicks bound to a conversation, and clicks that expired unbound. Aggregates
   * only; the report never carries a click id or ref token.
   */
  captureCounts?: () => PendingClickCounts;
  readPaymentPreview?: () => PaymentEvidencePreview;
}

export function registerOwnerAttributionReport(
  app: Hono, report: OwnerAttributionReport, isOwner: (context: Context) => boolean
): void {
  app.get('/api/sales/attribution/:brandId', (context) => {
    context.header('Cache-Control', 'no-store');
    if (!isOwner(context)) return context.json({ error: 'Owner authentication required' }, 403);
    if (context.req.param('brandId') !== report.brandId) return context.json({ error: 'Attribution unavailable' }, 404);
    try {
      return context.json({
        ...report.read(),
        valueBasis: 'reported_deal_value_not_payments',
        ...(report.ledger ? { conversions: report.ledger() } : {}),
        ...(report.suppressionCounts ? { suppression: report.suppressionCounts() } : {}),
        ...(report.captureCounts ? { capture: report.captureCounts() } : {}),
      });
    } catch {
      return context.json({ error: 'Attribution report unavailable' }, 503);
    }
  });

  const readPaymentPreview = report.readPaymentPreview;
  if (readPaymentPreview) app.get('/api/sales/attribution/:brandId/payment-evidence', (context) => {
    context.header('Cache-Control', 'no-store');
    if (!isOwner(context)) return context.json({ error: 'Owner authentication required' }, 403);
    if (context.req.param('brandId') !== report.brandId) return context.json({ error: 'Attribution unavailable' }, 404);
    try {
      return context.json({
        ...readPaymentPreview(),
        valueBasis: 'bounded_signed_store_payment_receipts',
        mode: 'preview_only',
      });
    } catch {
      return context.json({ error: 'Payment evidence unavailable' }, 503);
    }
  });
}
