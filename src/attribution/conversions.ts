import type { AttributionOrigin, ClickIdKind } from './types';
import type { SuppressionVerdict } from './suppression';
import { PLATFORM_WINDOW_MAXIMA, type AttributionWindows } from './sender-config';

/**
 * #463: turning a deal's progress into a conversion the ad platforms can learn from.
 * Two rules shape everything here. A conversion is planned from the origin that already
 * exists, never from a fresh click, and a rule can only name an event this app is willing
 * to send. The sender lives behind a seam (see outbox.ts): planning is pure and testable,
 * delivery needs the owner's ad-account credentials and is not claimed to work here.
 */

/** The events this app will send. Anything else is refused rather than forwarded. */
export const CONVERSION_EVENTS = new Set<string>([
  'Lead', 'QualifiedLead', 'InitiateCheckout', 'Purchase', 'CompleteRegistration',
]);

/** Deal stages that map to an event by default. Discovery and lost send nothing. */
export const DEFAULT_STAGE_EVENTS: Readonly<Record<string, string>> = {
  value_framing: 'QualifiedLead',
  closing: 'InitiateCheckout',
  post_sale: 'Purchase',
};

export type ConversionSkipReason =
  | 'stage_not_mapped' | 'event_not_allowed' | 'no_origin' | 'no_click_id' | 'lead_on_click_to_whatsapp'
  | 'click_expired' | 'opted_out' | 'suppression_unknown';

export interface PlannedConversion {
  brandId: string;
  chatId: string;
  platform: 'meta' | 'google';
  eventName: string;
  /** The origin's click id, the only identifier the platforms match on. */
  clickId: string;
  /** Which identifier `clickId` holds; senders name the upload field per kind. */
  clickIdKind?: ClickIdKind;
  /**
   * When the click was captured. Carried into the ledger so the send-time gate can judge the
   * click's age without re-deriving it from an origin that retention may have pruned.
   */
  clickCapturedAt: number;
  valueCents?: number;
  currency?: string;
  /** Stable across retries and repeat syncs: one conversion per conversation, stage and event. */
  idempotencyKey: string;
}

export type ConversionPlan =
  | { plan: PlannedConversion }
  | { skipped: ConversionSkipReason };

export interface ConversionInput {
  brandId: string;
  chatId: string;
  stage: string;
  origin: AttributionOrigin | undefined;
  valueCents?: number;
  currency?: string;
  rules?: Readonly<Record<string, string>>;
  /** The conversion's own time, judged against the click window. Defaults to now. */
  now?: number;
  /**
   * The contact's opt-out verdict (see suppression.ts). `suppressed` and `unknown` both plan
   * nothing: the first is a refusal the contact already made, the second is a question the
   * opt-out records could not answer, and neither may become a send.
   */
  suppression?: SuppressionVerdict;
  /** Platform click/send windows; defaults to the platforms' maxima. */
  windows?: AttributionWindows;
}

/**
 * `Lead` is the one event that must never follow a click-to-WhatsApp click: Meta already
 * counts that click as the lead, so sending it again inflates the campaign the owner paid
 * for. A rule that maps a stage to Lead on a Meta click origin is refused, not quietly sent;
 * a Google click has no such built-in lead, so the same rule is allowed there. A Lead Ads
 * (leadgen) origin is the page-origin exception: Meta counted a form submission, not a
 * WhatsApp click, and the Lead event is how that submission is reported back.
 */
export function planConversion(input: ConversionInput): ConversionPlan {
  const rules = input.rules ?? DEFAULT_STAGE_EVENTS;
  const eventName = rules[input.stage];
  if (!eventName) return { skipped: 'stage_not_mapped' };
  if (!CONVERSION_EVENTS.has(eventName)) return { skipped: 'event_not_allowed' };
  const origin = input.origin;
  if (!origin) return { skipped: 'no_origin' };
  if (origin.platform === 'organic') return { skipped: 'no_click_id' };
  if (!origin.clickId) return { skipped: 'no_click_id' };
  if (origin.platform === 'meta' && eventName === 'Lead' && origin.clickIdKind !== 'leadgen') {
    return { skipped: 'lead_on_click_to_whatsapp' };
  }
  // A click older than the platform's window attributes nothing there; reporting it anyway
  // would credit a campaign for a conversion the platform itself refuses to count.
  const windows = input.windows ?? PLATFORM_WINDOW_MAXIMA;
  const now = input.now ?? Date.now();
  if (now - origin.capturedAt > windows[origin.platform].clickWindowMs) return { skipped: 'click_expired' };
  if (input.suppression === 'suppressed') return { skipped: 'opted_out' };
  if (input.suppression === 'unknown') return { skipped: 'suppression_unknown' };
  return {
    plan: {
      brandId: input.brandId,
      chatId: input.chatId,
      platform: origin.platform,
      eventName,
      clickId: origin.clickId,
      ...(origin.clickIdKind ? { clickIdKind: origin.clickIdKind } : {}),
      clickCapturedAt: origin.capturedAt,
      ...(typeof input.valueCents === 'number' && Number.isSafeInteger(input.valueCents) && input.valueCents >= 0
        ? { valueCents: input.valueCents } : {}),
      ...(input.currency ? { currency: input.currency.trim().toUpperCase() } : {}),
      // One conversion per conversation, stage and event, so a re-sync or a retry cannot double-count.
      idempotencyKey: `${origin.platform}:${eventName}:${input.brandId}:${input.chatId}`,
    },
  };
}
