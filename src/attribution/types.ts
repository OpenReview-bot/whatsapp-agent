/**
 * #463: ad attribution. A touch is one proof that a conversation started somewhere:
 * a click-to-WhatsApp ad, a Google click, or an organic inbound with no click id.
 * The first real click wins and later touches are kept, never overwritten, so a
 * repurchase or a second campaign cannot rewrite where a customer came from.
 */
export type AttributionPlatform = 'meta' | 'google' | 'organic';

/**
 * Which identifier the click id is. Google uploads name the field per kind
 * (gclid vs the iOS gbraid/wbraid), and a Meta leadgen id is a page-origin
 * lead, not a click-to-WhatsApp click — the Lead-event guard and the Meta
 * payload both turn on the difference, so the kind is stored with the touch.
 */
export type ClickIdKind = 'gclid' | 'gbraid' | 'wbraid' | 'ctwa_clid' | 'fbclid' | 'leadgen';

export interface AttributionTouchInput {
  brandId: string;
  chatId: string;
  platform: AttributionPlatform;
  /** The platform's click id: ctwa_clid for Meta, gclid for Google. Absent on organic. */
  clickId?: string;
  /** Which identifier `clickId` holds; absent on rows written before kinds existed. */
  clickIdKind?: ClickIdKind;
  sourceUrl?: string;
  sourceId?: string;
  sourceType?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  capturedAt: number;
}

/** The public page a funnel click landed on before the WhatsApp handoff. */
export type FunnelEntrySurface = 'start' | 'lp' | 'api';

/**
 * A funnel click captured before any conversation exists (#463 slice b). The landing
 * page knows the click id but not the chat; the chat knows neither. The pending row
 * holds the click under a one-time ref token until the first inbound message carries
 * that token back, at which point the click binds to the chat with its original
 * capturedAt — the click time, so conversion expiry judges the real click age.
 */
export interface PendingClickInput {
  brandId: string;
  platform: AttributionPlatform;
  clickId?: string;
  clickIdKind?: ClickIdKind;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  surface: FunnelEntrySurface;
  capturedAt: number;
}

/** Operator counts over pending funnel clicks; aggregates only, no ids. */
export interface PendingClickCounts {
  pending: number;
  bound: number;
  expired: number;
  boundByPlatform: Record<AttributionPlatform, number>;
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
  clickIdKind?: ClickIdKind;
  sourceUrl?: string;
  sourceId?: string;
  sourceType?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  capturedAt: number;
  proofHash: string;
}
