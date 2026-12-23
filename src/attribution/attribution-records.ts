import { createHash, randomBytes } from 'node:crypto';
import type {
  AttributionOrigin, AttributionPlatform, AttributionTouchInput,
  ClickIdKind, 
} from './types';

/** #270: attribution store record types, value guards and funnel ref token helpers, split out of store.ts. */

export const RETENTION_MS = 30 * 86_400_000;

/** Why a conversion was held back instead of sent. Stored on the ledger row as the audit. */
export type ConversionSuppressionReason = 'opted_out' | 'click_expired' | 'click_age_unknown';

export interface ConversionSuppressionCounts {
  optedOut: number;
  clickExpired: number;
  clickAgeUnknown: number;
}

/** One ledger row as the owner panel lists it. Click ids never appear here. */
export interface ListedConversion {
  idempotencyKey: string;
  eventName: string;
  platform: 'meta' | 'google';
  state: string;
  attempts: number;
  nextAttemptAt: number;
  suppressionReason?: string;
  lastError?: string;
  clickIdKind?: ClickIdKind;
}

export interface PlatformConversionHealth {
  pending: number;
  sent: number;
  dead: number;
  suppressed: number;
  lastError?: string;
}

export type ConversionHealth = Record<'meta' | 'google', PlatformConversionHealth>;

/** A Lead Ads delivery's lifecycle: received → intaken | refused | fetch_failed (retryable). */
export type LeadAdState = 'received' | 'intaken' | 'refused' | 'fetch_failed';

export const LEAD_AD_STATES = new Set<string>(['received', 'intaken', 'refused', 'fetch_failed']);
export const isLeadAdState = (value: unknown): value is LeadAdState =>
  typeof value === 'string' && LEAD_AD_STATES.has(value);

/** An origin as merge previews name it: platform and campaign, never the click id. */
export interface CarryOriginSummary {
  platform: AttributionPlatform;
  campaign?: string;
  capturedAt: number;
}

export interface AttributionCarryPreview {
  originWinner: 'source' | 'survivor' | 'none';
  sourceOrigin?: CarryOriginSummary;
  survivorOrigin?: CarryOriginSummary;
  sourceTouches: number;
  survivorTouches: number;
  pendingConversions: number;
}

export interface AttributionCarryResult {
  originWinner: 'source' | 'survivor' | 'none';
  touchesMoved: number;
  touchesDeduped: number;
  conversionsMoved: number;
  conversionsDeduped: number;
  pendingClicksMoved: number;
  leadAdsMoved: number;
}

export function carryOriginSummary(origin: AttributionOrigin): CarryOriginSummary {
  return {
    platform: origin.platform,
    ...(origin.utmCampaign ? { campaign: origin.utmCampaign } : {}),
    capturedAt: origin.capturedAt,
  };
}

export const PLATFORM_NAMES = new Set<string>(['meta', 'google', 'organic']);

export const isPlatform = (value: unknown): value is AttributionPlatform =>
  typeof value === 'string' && PLATFORM_NAMES.has(value);

/** Narrows a driver row to plain fields without asserting a shape the driver did not promise. */
export function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('attribution row is not an object');
  return Object.fromEntries(Object.entries(value));
}

/** A touch that carries the platform's click id is the only kind that can own an origin. */
export const claimsOrigin = (platform: AttributionPlatform): boolean => platform === 'meta' || platform === 'google';

// utmTerm/utmContent join the proof only when present, so touches stored before they
// existed keep verifying against the hash they were written with. The click-id kind
// follows the same rule for the kinds legacy rows could carry implicitly (gclid,
// ctwa_clid); a distinguishing kind (gbraid, wbraid, fbclid, leadgen) joins the proof.
export const proofFields = (input: AttributionTouchInput): string => JSON.stringify([
  input.brandId, input.chatId, input.platform, input.clickId ?? '', input.sourceUrl ?? '',
  input.sourceId ?? '', input.sourceType ?? '', input.utmSource ?? '', input.utmMedium ?? '',
  input.utmCampaign ?? '', input.capturedAt,
  ...(input.utmTerm || input.utmContent ? [input.utmTerm ?? '', input.utmContent ?? ''] : []),
  ...(input.clickIdKind && input.clickIdKind !== 'gclid' && input.clickIdKind !== 'ctwa_clid'
    ? [input.clickIdKind] : []),
]);

export const CLICK_ID_KINDS = new Set<string>(['gclid', 'gbraid', 'wbraid', 'ctwa_clid', 'fbclid', 'leadgen']);
export const isClickIdKind = (value: unknown): value is ClickIdKind =>
  typeof value === 'string' && CLICK_ID_KINDS.has(value);

/** A pending funnel click binds within the same 30-day window touches are retained for. */
export const PENDING_CLICK_TTL_MS = RETENTION_MS;

// Crockford base32: no I/L/O/U, so a ref code survives being read aloud or retyped.
export const REF_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const FUNNEL_REF_TOKEN_LENGTH = 26;

export function newRefToken(): string {
  // 17 bytes = 136 bits, enough for 26 base32 characters (130 bits).
  const bytes = randomBytes(17);
  let token = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      token += REF_ALPHABET[(value >>> bits) & 31];
    }
  }
  return token.slice(0, FUNNEL_REF_TOKEN_LENGTH);
}

// Only the digest is stored: a leaked database must not hand out live ref tokens.
export const hashRefToken = (token: string): string => createHash('sha256').update(token).digest('hex');
