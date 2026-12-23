import type { AttributionOrigin, AttributionTouch } from './types';
import type { DueConversion } from './outbox';
import { asRecord, isClickIdKind, isPlatform } from './attribution-records';

/** #270: SQLite row decoders for AttributionStore, split out of store.ts. */

export function decodeConversion(rec: Record<string, unknown>, attempts: number): DueConversion {
  const text = (key: string): string | undefined => {
    const value = rec[key];
    return typeof value === 'string' && value ? value : undefined;
  };
  const platform = text('platform');
  if (platform !== 'meta' && platform !== 'google') throw new Error('conversion row has an unknown platform');
  return {
    brandId: text('brand_id') ?? '',
    chatId: text('chat_id') ?? '',
    platform,
    eventName: text('event_name') ?? '',
    clickId: text('click_id') ?? '',
    ...(isClickIdKind(rec.click_id_kind) ? { clickIdKind: rec.click_id_kind } : {}),
    // Rows written before migration v4 have no stored click time; the flush gate falls
    // back to the origin's capture time for those instead of inventing one here.
    clickCapturedAt: typeof rec.click_captured_at === 'number' ? rec.click_captured_at : undefined,
    idempotencyKey: text('idempotency_key') ?? '',
    attempts,
    enqueuedAt: typeof rec.created_at === 'number' ? rec.created_at : 0,
    ...(typeof rec.value_cents === 'number' ? { valueCents: rec.value_cents } : {}),
    ...(text('currency') ? { currency: text('currency') } : {}),
  };
}

export function decodeOrigin(row: unknown): AttributionOrigin {
  const touch = decodeTouch(row);
  return {
    platform: touch.platform,
    ...(touch.clickId ? { clickId: touch.clickId } : {}),
    ...(touch.clickIdKind ? { clickIdKind: touch.clickIdKind } : {}),
    ...(touch.sourceUrl ? { sourceUrl: touch.sourceUrl } : {}),
    ...(touch.sourceId ? { sourceId: touch.sourceId } : {}),
    ...(touch.sourceType ? { sourceType: touch.sourceType } : {}),
    ...(touch.utmSource ? { utmSource: touch.utmSource } : {}),
    ...(touch.utmMedium ? { utmMedium: touch.utmMedium } : {}),
    ...(touch.utmCampaign ? { utmCampaign: touch.utmCampaign } : {}),
    ...(touch.utmTerm ? { utmTerm: touch.utmTerm } : {}),
    ...(touch.utmContent ? { utmContent: touch.utmContent } : {}),
    capturedAt: touch.capturedAt,
    proofHash: touch.proofHash,
  };
}

export function decodeTouch(row: unknown): AttributionTouch {
  const rec = asRecord(row);
  const text = (key: string): string | undefined => {
    const value = rec[key];
    return typeof value === 'string' && value ? value : undefined;
  };
  const platform = rec.platform;
  if (!isPlatform(platform)) throw new Error('attribution row has an unknown platform');
  if (typeof rec.id !== 'string' || typeof rec.brand_id !== 'string' || typeof rec.chat_id !== 'string' ||
      typeof rec.captured_at !== 'number' || typeof rec.proof_hash !== 'string') {
    throw new Error('attribution row is incomplete');
  }
  return {
    id: rec.id,
    brandId: rec.brand_id,
    chatId: rec.chat_id,
    platform,
    ...(text('click_id') ? { clickId: text('click_id') } : {}),
    ...(isClickIdKind(rec.click_id_kind) ? { clickIdKind: rec.click_id_kind } : {}),
    ...(text('source_url') ? { sourceUrl: text('source_url') } : {}),
    ...(text('source_id') ? { sourceId: text('source_id') } : {}),
    ...(text('source_type') ? { sourceType: text('source_type') } : {}),
    ...(text('utm_source') ? { utmSource: text('utm_source') } : {}),
    ...(text('utm_medium') ? { utmMedium: text('utm_medium') } : {}),
    ...(text('utm_campaign') ? { utmCampaign: text('utm_campaign') } : {}),
    ...(text('utm_term') ? { utmTerm: text('utm_term') } : {}),
    ...(text('utm_content') ? { utmContent: text('utm_content') } : {}),
    capturedAt: rec.captured_at,
    firstTouch: rec.first_touch === 1,
    proofHash: rec.proof_hash,
  };
}
