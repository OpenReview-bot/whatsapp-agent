import { extractCtwaAttribution, type CtwaAttribution } from '../crm/compliance-guard';
import { parseFunnelParams, type FunnelParams } from './funnel-capture';
import type { AttributionStore } from './store';
import type { AttributionTouchInput } from './types';

const CLICK_ID = /^[A-Za-z0-9._~+/=-]{1,1024}$/;

/**
 * #463: capture is perishable. These are the only places a touch enters the system,
 * and each one is called at the moment the evidence exists: the Meta referral on the
 * inbound message, the funnel page parameters on the click, and organic as the default.
 */
export interface CaptureContext {
  brandId: string;
  chatId: string;
  capturedAt?: number;
}

/** The referral object Meta attaches to a click-to-WhatsApp message. */
export function captureMetaReferral(
  store: AttributionStore,
  context: CaptureContext,
  referral: unknown
): { captured: boolean; claimedOrigin: boolean } {
  const parsed = extractCtwaAttribution(referral);
  if (!parsed?.ctwaClid || !CLICK_ID.test(parsed.ctwaClid)) return { captured: false, claimedOrigin: false };
  const input: AttributionTouchInput = {
    brandId: context.brandId,
    chatId: context.chatId,
    platform: 'meta',
    ...(parsed.ctwaClid ? { clickId: parsed.ctwaClid } : {}),

    ...(parsed.sourceId && /^\d{1,30}$/.test(parsed.sourceId) ? { sourceId: parsed.sourceId } : {}),
    ...(parsed.sourceType === 'ad' || parsed.sourceType === 'post' ? { sourceType: parsed.sourceType } : {}),
    capturedAt: context.capturedAt ?? Date.now(),
  };
  // A referral without a click id is ad creative, not proof of a click: it is not a touch.
  if (!input.clickId) return { captured: false, claimedOrigin: false };
  const { claimedOrigin, created } = store.recordTouch(input);
  return { captured: created, claimedOrigin };
}

export type { FunnelParams } from './funnel-capture';

/** Carry only the bounded click and campaign identifiers across the webhook event. */
export function metaClickEvidence(referral: unknown): CtwaAttribution | undefined {
  const parsed = extractCtwaAttribution(referral);
  if (!parsed?.ctwaClid || !CLICK_ID.test(parsed.ctwaClid)) return undefined;
  return {
    ctwaClid: parsed.ctwaClid,
    ...(parsed.sourceId && /^\d{1,30}$/.test(parsed.sourceId) ? { sourceId: parsed.sourceId } : {}),
    ...(parsed.sourceType === 'ad' || parsed.sourceType === 'post' ? { sourceType: parsed.sourceType } : {}),
  };
}

/**
 * Direct-chat funnel capture for callers that already know the chat. Production
 * landing pages capture through captureFunnelClick + bindFunnelRef instead, because
 * the chat does not exist yet when the click happens. Both paths share one parser,
 * so bounds and conflict rules cannot drift apart.
 */
export function captureFunnelParams(
  store: AttributionStore,
  context: CaptureContext,
  params: FunnelParams
): { captured: boolean; claimedOrigin: boolean } {
  const parsed = parseFunnelParams(params);
  if (!parsed) return { captured: false, claimedOrigin: false };
  const platform = parsed.gclid ? 'google' : parsed.fbclid || parsed.ctwaClid ? 'meta' : 'organic';
  const input: AttributionTouchInput = {
    brandId: context.brandId,
    chatId: context.chatId,
    platform,
    ...(platform === 'google' ? { clickId: parsed.gclid } : {}),
    ...(platform === 'meta' ? { clickId: parsed.ctwaClid ?? parsed.fbclid } : {}),
    ...(parsed.utmSource ? { utmSource: parsed.utmSource } : {}),
    ...(parsed.utmMedium ? { utmMedium: parsed.utmMedium } : {}),
    ...(parsed.utmCampaign ? { utmCampaign: parsed.utmCampaign } : {}),
    ...(parsed.utmTerm ? { utmTerm: parsed.utmTerm } : {}),
    ...(parsed.utmContent ? { utmContent: parsed.utmContent } : {}),
    capturedAt: context.capturedAt ?? Date.now(),
  };
  const { claimedOrigin, created } = store.recordTouch(input);
  return { captured: created, claimedOrigin };
}

/**
 * No click id anywhere: the chat is organic, recorded once so the origin is never blank.
 * Every later inbound would otherwise add another organic row for the same conversation.
 */
export function captureOrganic(
  store: AttributionStore,
  context: CaptureContext
): { captured: boolean; claimedOrigin: boolean } {
  if (store.hasAnyTouch(context.brandId, context.chatId)) return { captured: false, claimedOrigin: false };
  const { claimedOrigin, created } = store.recordTouch({
    brandId: context.brandId,
    chatId: context.chatId,
    platform: 'organic',
    capturedAt: context.capturedAt ?? Date.now(),
  });
  return { captured: created, claimedOrigin };
}
