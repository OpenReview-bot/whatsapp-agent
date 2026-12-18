import type { AttributionOrigin } from './types';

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

export type ConversionSkipReason = 'stage_not_mapped' | 'event_not_allowed' | 'no_origin' | 'no_click_id' | 'lead_on_click_to_whatsapp';

export interface PlannedConversion {
  brandId: string;
  chatId: string;
  platform: 'meta' | 'google';
  eventName: string;
  /** The origin's click id, the only identifier the platforms match on. */
  clickId: string;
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
}

/**
 * `Lead` is the one event that must never follow a click-to-WhatsApp click: Meta already
 * counts that click as the lead, so sending it again inflates the campaign the owner paid
 * for. A rule that maps a stage to Lead on a Meta click origin is refused, not quietly sent;
 * a Google click has no such built-in lead, so the same rule is allowed there.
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
  if (origin.platform === 'meta' && eventName === 'Lead') return { skipped: 'lead_on_click_to_whatsapp' };
  return {
    plan: {
      brandId: input.brandId,
      chatId: input.chatId,
      platform: origin.platform,
      eventName,
      clickId: origin.clickId,
      ...(typeof input.valueCents === 'number' && Number.isSafeInteger(input.valueCents) && input.valueCents >= 0
        ? { valueCents: input.valueCents } : {}),
      ...(input.currency ? { currency: input.currency.trim().toUpperCase() } : {}),
      // One conversion per conversation, stage and event, so a re-sync or a retry cannot double-count.
      idempotencyKey: `${origin.platform}:${eventName}:${input.brandId}:${input.chatId}`,
    },
  };
}
