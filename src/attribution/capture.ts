import { extractCtwaAttribution } from '../crm/compliance-guard';
import type { AttributionStore } from './store';
import type { AttributionTouchInput } from './types';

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
  if (!parsed) return { captured: false, claimedOrigin: false };
  const input: AttributionTouchInput = {
    brandId: context.brandId,
    chatId: context.chatId,
    platform: 'meta',
    ...(parsed.ctwaClid ? { clickId: parsed.ctwaClid } : {}),
    ...(parsed.sourceUrl ? { sourceUrl: parsed.sourceUrl } : {}),
    ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
    ...(parsed.sourceType ? { sourceType: parsed.sourceType } : {}),
    capturedAt: context.capturedAt ?? Date.now(),
  };
  // A referral without a click id is ad creative, not proof of a click: it is not a touch.
  if (!input.clickId) return { captured: false, claimedOrigin: false };
  const { claimedOrigin } = store.recordTouch(input);
  return { captured: true, claimedOrigin };
}

export interface FunnelParams {
  fbclid?: string;
  gclid?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
}

/** A funnel page that carries the click through to the WhatsApp link. */
export function captureFunnelParams(
  store: AttributionStore,
  context: CaptureContext,
  params: FunnelParams
): { captured: boolean; claimedOrigin: boolean } {
  const platform = params.gclid ? 'google' : params.fbclid ? 'meta' : 'organic';
  const input: AttributionTouchInput = {
    brandId: context.brandId,
    chatId: context.chatId,
    platform,
    ...(platform === 'google' ? { clickId: params.gclid } : {}),
    ...(platform === 'meta' ? { clickId: params.fbclid } : {}),
    ...(params.utmSource ? { utmSource: params.utmSource } : {}),
    ...(params.utmMedium ? { utmMedium: params.utmMedium } : {}),
    ...(params.utmCampaign ? { utmCampaign: params.utmCampaign } : {}),
    capturedAt: context.capturedAt ?? Date.now(),
  };
  const { claimedOrigin } = store.recordTouch(input);
  return { captured: true, claimedOrigin };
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
  const { claimedOrigin } = store.recordTouch({
    brandId: context.brandId,
    chatId: context.chatId,
    platform: 'organic',
    capturedAt: context.capturedAt ?? Date.now(),
  });
  return { captured: true, claimedOrigin };
}
