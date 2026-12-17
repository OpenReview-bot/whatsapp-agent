/**
 * #463: ad attribution. A touch is one proof that a conversation started somewhere:
 * a click-to-WhatsApp ad, a Google click, or an organic inbound with no click id.
 * The first real click wins and later touches are kept, never overwritten, so a
 * repurchase or a second campaign cannot rewrite where a customer came from.
 */
export type AttributionPlatform = 'meta' | 'google' | 'organic';

export interface AttributionTouchInput {
  brandId: string;
  chatId: string;
  platform: AttributionPlatform;
  /** The platform's click id: ctwa_clid for Meta, gclid for Google. Absent on organic. */
  clickId?: string;
  sourceUrl?: string;
  sourceId?: string;
  sourceType?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  capturedAt: number;
}

export interface AttributionTouch extends AttributionTouchInput {
  id: string;
  /** True for the one touch that owns the conversation's origin. */
  firstTouch: boolean;
  /** HMAC over the touch's own fields with the store's secret, so a stored row can be checked. */
  proofHash: string;
}

export interface AttributionOrigin {
  platform: AttributionPlatform;
  clickId?: string;
  sourceUrl?: string;
  sourceId?: string;
  sourceType?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  capturedAt: number;
  proofHash: string;
}
