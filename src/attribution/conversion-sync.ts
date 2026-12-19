import { planConversion, type ConversionSkipReason } from './conversions';
import type { AttributionStore } from './store';
import type { SuppressionChecker } from './suppression';
import { PLATFORM_WINDOW_MAXIMA, type AttributionWindows } from './sender-config';

/**
 * #463: the wiring from a deal's current stage to the conversion outbox. It reads the
 * origin that already exists for the conversation and asks the rules what, if anything,
 * that stage is worth reporting. Running it twice is safe: the outbox key makes the second
 * run a no-op, so a periodic sync needs no watermark and cannot double-count.
 *
 * The sync is also where an opt-out reaches conversions that are already queued. Planning
 * refuses a suppressed deal, and the same verdict purges that chat's pending rows, so an
 * opt-out recorded between syncs does not wait for the flush to take effect. An unknown
 * verdict purges nothing: judgement is deferred to the flush gate, which runs with the
 * same records and the last chance to stop a send.
 */
export interface SyncableDeal {
  brandId: string;
  chatId: string;
  stage: string;
  valueCents?: number;
  currency?: string;
}

export interface ConversionSyncOptions {
  /** The sync's own time, judged against the click windows. Defaults to now. */
  now?: number;
  /** Opt-out verdicts per deal; absent means no suppression check at sync time. */
  suppression?: SuppressionChecker;
  /** Platform click/send windows; defaults to the platforms' maxima. */
  windows?: AttributionWindows;
}

export interface ConversionSyncResult {
  planned: number;
  /** Pending conversions this sync suppressed because their chat opted out or its click expired. */
  purged: number;
  skipped: Record<ConversionSkipReason, number>;
}

export function syncConversions(
  store: AttributionStore,
  deals: readonly SyncableDeal[],
  rules?: Readonly<Record<string, string>>,
  options: ConversionSyncOptions = {}
): ConversionSyncResult {
  const now = options.now ?? Date.now();
  const windows = options.windows ?? PLATFORM_WINDOW_MAXIMA;
  const result: ConversionSyncResult = {
    planned: 0,
    purged: 0,
    skipped: {
      stage_not_mapped: 0, event_not_allowed: 0, no_origin: 0, no_click_id: 0,
      lead_on_click_to_whatsapp: 0, click_expired: 0, opted_out: 0, suppression_unknown: 0,
    },
  };
  for (const deal of deals) {
    const origin = store.getOrigin(deal.brandId, deal.chatId);
    const verdict = options.suppression?.(deal.brandId, deal.chatId);
    const planned = planConversion({
      brandId: deal.brandId,
      chatId: deal.chatId,
      stage: deal.stage,
      origin,
      now,
      ...(verdict ? { suppression: verdict } : {}),
      windows,
      ...(typeof deal.valueCents === 'number' ? { valueCents: deal.valueCents } : {}),
      ...(deal.currency ? { currency: deal.currency } : {}),
      ...(rules ? { rules } : {}),
    });
    if ('skipped' in planned) {
      result.skipped[planned.skipped] += 1;
      if (planned.skipped === 'opted_out') {
        result.purged += store.suppressPendingForChat(deal.brandId, deal.chatId, 'opted_out', now);
      } else if (planned.skipped === 'click_expired' && origin && origin.platform !== 'organic'
          && now - origin.capturedAt > windows[origin.platform].sendWindowMs) {
        // The click is past even the send window, so rows queued while it was fresh can no
        // longer be delivered inside it either; retire them now instead of at the flush.
        result.purged += store.suppressPendingForChat(deal.brandId, deal.chatId, 'click_expired', now);
      }
      continue;
    }
    if (store.enqueueConversion(planned.plan, now)) result.planned += 1;
  }
  return result;
}
