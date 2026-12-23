
/** Shapes for the public booking page and its waitlist (#461). */

export interface PublicPage {
  slug: string;
  serviceId: string;
  providerId: string;
  title: string;
  description: string;
  enabled: boolean;
  path: string;
}

export interface PublicPageInfo {
  slug: string;
  title: string;
  description: string;
  durationMin: number;
  timeZone: string;
}

export interface PublicBookingView {
  status: string;
  startMs: number;
  endMs: number;
  timeZone: string;
  title: string;
  name: string;
  contactMasked: string;
  meetingUrl: string | null;
  canCancel: boolean;
  canReschedule: boolean;
  managePath: string;
}

export interface OwnerPublicBooking {
  appointmentId: string;
  slug: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: string;
  startMs: number;
  endMs: number;
  meetingUrl: string | null;
  createdAtMs: number;
}

export type PublicHoldResult =
  | { ok: true; holdId: string; expiresAtMs: number; token: string }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

export type PublicManageResult =
  | { ok: true; booking: PublicBookingView; token?: string }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

export interface PublicWaitlistView {
  status: string;
  position: number;
  title: string;
  timeZone: string;
  name: string;
  contactMasked: string;
  earliestMs: number;
  latestMs: number;
  offer: { startMs: number; endMs: number; expiresAtMs: number } | null;
  waitlistPath: string;
}

export type PublicWaitlistJoinResult =
  | { ok: true; token: string; waitlist: PublicWaitlistView }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

export type PublicWaitlistResult =
  | { ok: true; waitlist: PublicWaitlistView }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

export type PublicClaimResult =
  | { ok: true; booking: PublicBookingView; token: string }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

export interface OwnerPublicWaitlistEntry {
  entryId: string;
  slug: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: string;
  urgency: number;
  earliestMs: number;
  latestMs: number;
  offerStartMs: number | null;
  offerExpiresAtMs: number | null;
  offersMissed: number;
  createdAtMs: number;
  /** WhatsApp offer delivery state (#461): pending/sent/held/failed/lapsed. */
  deliveryState: string | null;
  deliveryRoute: string | null;
  /** Why a held delivery cannot send yet; the owner action that unblocks it. */
  holdReason: string | null;
}

/** One WhatsApp offer delivery (#461): text carries the signed claim link. */
export interface PublicOfferDelivery {
  entryId: string;
  appointmentId: string;
  chatId: string;
  claimPath: string;
  text: string;
  startMs: number;
  expiresAtMs: number;
  /** Template-variable values + consent evidence (#461 template fallback). */
  name: string;
  serviceTitle: string;
  providerId: string;
  timeZone: string;
  locale: string;
  consentAtMs: number;
}

export interface PublicWaitlistRow {
  entry_id: string; slug: string; name: string;
  phone: string | null; email: string | null; contact_id: string;
  locale: string; token_version: number; consent_at_ms: number; created_at_ms: number;
}

export interface OfferDeliveryRow {
  entry_id: string; appointment_id: string; chat_id: string; claim_path: string;
  state: string; attempts: number; route: string | null; hold_reason: string | null;
}

export interface PageRow {
  slug: string; service_id: string; provider_id: string;
  title: string; description: string; enabled: number;
}

export interface BookingRow {
  appointment_id: string; slug: string; name: string;
  phone: string | null; email: string | null; contact_id: string;
  token_version: number; consent_at_ms: number; created_at_ms: number;
}
