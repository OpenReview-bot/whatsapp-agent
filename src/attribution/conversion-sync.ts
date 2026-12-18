import { planConversion, type ConversionSkipReason } from './conversions';
import type { AttributionStore } from './store';

/**
 * #463: the wiring from a deal's current stage to the conversion outbox. It reads the
 * origin that already exists for the conversation and asks the rules what, if anything,
 * that stage is worth reporting. Running it twice is safe: the outbox key makes the second
 * run a no-op, so a periodic sync needs no watermark and cannot double-count.
 */
export interface SyncableDeal {
  brandId: string;
  chatId: string;
  stage: string;
  valueCents?: number;
  currency?: string;
}

export interface ConversionSyncResult {
  planned: number;
  skipped: Record<ConversionSkipReason, number>;
}

export function syncConversions(
  store: AttributionStore,
  deals: readonly SyncableDeal[],
  rules?: Readonly<Record<string, string>>
): ConversionSyncResult {
  const result: ConversionSyncResult = {
    planned: 0,
    skipped: { stage_not_mapped: 0, event_not_allowed: 0, no_origin: 0, no_click_id: 0, lead_on_click_to_whatsapp: 0 },
  };
  for (const deal of deals) {
    const planned = planConversion({
      brandId: deal.brandId,
      chatId: deal.chatId,
      stage: deal.stage,
      origin: store.getOrigin(deal.brandId, deal.chatId),
      ...(typeof deal.valueCents === 'number' ? { valueCents: deal.valueCents } : {}),
      ...(deal.currency ? { currency: deal.currency } : {}),
      ...(rules ? { rules } : {}),
    });
    if ('skipped' in planned) {
      result.skipped[planned.skipped] += 1;
      continue;
    }
    if (store.enqueueConversion(planned.plan)) result.planned += 1;
  }
  return result;
}
