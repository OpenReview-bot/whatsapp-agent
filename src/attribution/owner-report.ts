import type { Context, Hono } from 'hono';
import type { CampaignRevenueReport } from './rollup';

export interface OwnerAttributionReport {
  brandId: string;
  read: () => CampaignRevenueReport;
  /**
   * #463: what was planned for the ad platforms, what went and what did not. Optional so a
   * runtime without the conversion outbox answers exactly as it did before.
   */
  ledger?: () => { idempotencyKey: string; eventName: string; state: string; attempts: number }[];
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
      });
    } catch {
      return context.json({ error: 'Attribution report unavailable' }, 503);
    }
  });
}
