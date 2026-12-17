import type { Context, Hono } from 'hono';
import type { CampaignRevenueReport } from './rollup';

export interface OwnerAttributionReport {
  brandId: string;
  read: () => CampaignRevenueReport;
}

export function registerOwnerAttributionReport(
  app: Hono, report: OwnerAttributionReport, isOwner: (context: Context) => boolean
): void {
  app.get('/api/sales/attribution/:brandId', (context) => {
    context.header('Cache-Control', 'no-store');
    if (!isOwner(context)) return context.json({ error: 'Owner authentication required' }, 403);
    if (context.req.param('brandId') !== report.brandId) return context.json({ error: 'Attribution unavailable' }, 404);
    try {
      return context.json({ ...report.read(), valueBasis: 'reported_deal_value_not_payments' });
    } catch {
      return context.json({ error: 'Attribution report unavailable' }, 503);
    }
  });
}
