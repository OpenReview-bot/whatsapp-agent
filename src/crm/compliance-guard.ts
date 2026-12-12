import { detectOptOut } from '../agent/reply-replanning';

export const META_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ReplyWindowStatus {
  within24h: boolean;
  msRemaining: number;
  hoursRemaining: number;
  requiresHsmTemplate: boolean;
  expiresAtMs: number | null;
}

export interface FreeformEligibility {
  allowed: boolean;
  reason?: string;
  window: ReplyWindowStatus;
}

export interface CtwaAttribution {
  sourceUrl?: string;
  sourceId?: string;
  sourceType?: string;
  headline?: string;
  body?: string;
  mediaType?: string;
  ctwaClid?: string;
}

/**
 * Calculates remaining Meta 24-hour Customer Service Window eligibility from the last inbound timestamp.
 */
export function getReplyWindowStatus(lastInboundAtMs: number, now: number = Date.now()): ReplyWindowStatus {
  if (!Number.isFinite(lastInboundAtMs) || lastInboundAtMs <= 0) {
    return {
      within24h: false,
      msRemaining: 0,
      hoursRemaining: 0,
      requiresHsmTemplate: true,
      expiresAtMs: null,
    };
  }
  const elapsed = Math.max(0, now - lastInboundAtMs);
  const msRemaining = Math.max(0, META_SERVICE_WINDOW_MS - elapsed);
  const within24h = elapsed <= META_SERVICE_WINDOW_MS;
  return {
    within24h,
    msRemaining,
    hoursRemaining: Number((msRemaining / 3_600_000).toFixed(2)),
    requiresHsmTemplate: !within24h,
    expiresAtMs: lastInboundAtMs + META_SERVICE_WINDOW_MS,
  };
}

/**
 * Detects a STOP / opt-out message: a one-word opt-out with only politeness
 * around it ("Stop please"), or an opt-out phrase anywhere ("بطلوا تبعتولي")
 * that no negation governs. The rule lives in agent/reply-replanning.
 */
export function isOptOutMessage(text: string): boolean {
  return detectOptOut(text) !== null;
}

/**
 * Evaluates whether a freeform outbound message is compliant with STOP opt-out and Meta's 24h service window.
 */
export function canSendFreeformMessage(input: {
  lastInboundAtMs: number;
  optedOut?: boolean;
  now?: number;
}): FreeformEligibility {
  const window = getReplyWindowStatus(input.lastInboundAtMs, input.now);
  if (input.optedOut) {
    return {
      allowed: false,
      reason: 'Recipient has opted out (STOP compliance enforced).',
      window,
    };
  }
  if (!window.within24h) {
    return {
      allowed: false,
      reason: '24h Meta customer service window expired; send an approved HSM template instead.',
      window,
    };
  }
  return { allowed: true, window };
}

function optionalStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

/**
 * Extracts normalized Click-to-WhatsApp (CTWA) ad attribution metadata from a Meta webhook referral object.
 */
export function extractCtwaAttribution(referral: unknown): CtwaAttribution | null {
  if (!referral || typeof referral !== 'object' || Array.isArray(referral)) {
    return null;
  }
  const rec = Object.fromEntries(Object.entries(referral));
  const attribution: CtwaAttribution = {
    sourceUrl: optionalStringField(rec, 'source_url') ?? optionalStringField(rec, 'sourceUrl'),
    sourceId: optionalStringField(rec, 'source_id') ?? optionalStringField(rec, 'sourceId'),
    sourceType: optionalStringField(rec, 'source_type') ?? optionalStringField(rec, 'sourceType'),
    headline: optionalStringField(rec, 'headline'),
    body: optionalStringField(rec, 'body'),
    mediaType: optionalStringField(rec, 'media_type') ?? optionalStringField(rec, 'mediaType'),
    ctwaClid: optionalStringField(rec, 'ctwa_clid') ?? optionalStringField(rec, 'ctwaClid'),
  };
  const hasAny = Object.values(attribution).some((v) => v !== undefined);
  return hasAny ? attribution : null;
}
