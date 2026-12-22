/**
 * #461 remainder: the booking-lane contract between the moderator and the
 * agenda. The moderator detects booking intent and drives taps; the agenda
 * owns verified availability, holds and confirmations. Selection ids are
 * the only thing a tap may carry — every id resolves against the agenda's
 * offer store before anything is booked, so a forged or replayed id books
 * nothing.
 */

export interface BookableService {
  serviceId: string;
  providerId: string;
  durationMin: number;
  timeZone: string;
}

export interface BookingSlot {
  startMs: number;
  endMs: number;
}

export type BookingOfferResult =
  | { status: 'offered'; offerId: string; slots: BookingSlot[]; timeZone: string }
  | { status: 'no_slots' }
  | { status: 'no_hours' }
  | { status: 'sync_stale' }
  | { status: 'unavailable' };

export interface BookingOfferView {
  id: string;
  chatId: string;
  serviceId: string;
  providerId: string;
  mode: 'book' | 'reschedule';
  state: 'offered' | 'held';
  slots: BookingSlot[];
  timeZone: string;
  expiresMs: number;
  appointmentId?: string;
  claimedStartMs?: number;
}

export type BookingClaimResult =
  | { status: 'held'; appointmentId: string; holdExpiresAtMs: number; startMs: number; timeZone: string }
  | { status: 'rescheduled'; appointmentId: string; startMs: number; timeZone: string }
  | { status: 'slot_taken' }
  | { status: 'calendar_unverified' }
  | { status: 'stale' };

export type BookingConfirmResult =
  | { status: 'confirmed'; startMs: number; timeZone: string; meetingUrl?: string }
  | { status: 'calendar_unverified' }
  | { status: 'stale' };

export interface NextAppointment {
  appointmentId: string;
  startMs: number;
  timeZone: string;
  serviceId: string;
  providerId: string;
}

/** What the moderator may ask the agenda to do; implemented over OwnerAgenda. */
export interface BookingLanePort {
  services(): BookableService[];
  offerSlots(input: {
    chatId: string; serviceId: string; providerId: string;
    mode?: 'book' | 'reschedule'; appointmentId?: string; persist?: boolean;
  }): Promise<BookingOfferResult>;
  liveOffer(chatId: string): BookingOfferView | undefined;
  claimSlot(input: { offerId: string; chatId: string; startMs: number }): Promise<BookingClaimResult>;
  confirmHold(input: { offerId: string; chatId: string }): Promise<BookingConfirmResult>;
  releaseHold(input: { offerId: string; chatId: string }): Promise<{ status: 'released' | 'stale' }>;
  joinWaitlist(input: { chatId: string; serviceId: string; providerId: string }): Promise<{ status: 'joined' | 'stale' }>;
  nextAppointment(chatId: string): NextAppointment | undefined;
  cancelAppointment(input: { chatId: string; appointmentId: string }): Promise<{ status: 'cancelled' | 'calendar_unverified' | 'stale' }>;
  isOptedOut(chatId: string): boolean;
}

/** Trace the moderator records beside a booking-lane decision. */
export interface BookingTrace {
  kind: 'offer' | 'hold' | 'confirmed' | 'released' | 'cancelled' | 'cancel_prompt' | 'manage'
    | 'waitlist_offer' | 'waitlist_joined' | 'service_picker' | 'unverified' | 'no_hours'
    | 'held' | 'rescheduled' | 'declined' | 'stale' | 'no_appointment';
  offerId?: string;
  appointmentId?: string;
  reoffered?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_TOKEN = /^[a-zA-Z0-9:_-]{1,80}$/;

/**
 * Booking selection ids. The prefix routes a tap to the booking lane; the
 * payload is ids only and is always re-validated against the offer store.
 */
export const bookingSelectionId = {
  slot: (offerId: string, startMs: number): string => `bk1:${offerId}:${startMs}`,
  confirm: (offerId: string): string => `bkc:${offerId}`,
  release: (offerId: string): string => `bkx:${offerId}`,
  service: (serviceId: string, providerId: string): string => `bks:${serviceId}:${providerId}`,
  waitlist: (serviceId: string, providerId: string): string => `bkw:${serviceId}:${providerId}`,
  decline: (serviceId: string, providerId: string): string => `bkd:${serviceId}:${providerId}`,
  cancelAppointment: (appointmentId: string): string => `bka:${appointmentId}`,
  keepAppointment: (appointmentId: string): string => `bkk:${appointmentId}`,
  rescheduleAppointment: (appointmentId: string): string => `bkr:${appointmentId}`,
} as const;

export type BookingSelection =
  | { kind: 'slot'; offerId: string; startMs: number }
  | { kind: 'confirm'; offerId: string }
  | { kind: 'release'; offerId: string }
  | { kind: 'service'; serviceId: string; providerId: string }
  | { kind: 'waitlist'; serviceId: string; providerId: string }
  | { kind: 'decline'; serviceId: string; providerId: string }
  | { kind: 'cancel_appointment'; appointmentId: string }
  | { kind: 'keep_appointment'; appointmentId: string }
  | { kind: 'reschedule_appointment'; appointmentId: string };

/** Parses a booking selection id; anything malformed or foreign returns null. */
export function parseBookingSelectionId(id: string): BookingSelection | null {
  if (typeof id !== 'string' || id.length > 256) return null;
  const parts = id.split(':');
  const [prefix, a, b] = parts;
  if (prefix === 'bk1' && parts.length === 3 && a !== undefined && UUID.test(a) && b !== undefined && /^\d{1,16}$/.test(b)) {
    const startMs = Number(b);
    return Number.isSafeInteger(startMs) && startMs > 0 ? { kind: 'slot', offerId: a, startMs } : null;
  }
  if ((prefix === 'bkc' || prefix === 'bkx') && parts.length === 2 && a !== undefined && UUID.test(a)) {
    return { kind: prefix === 'bkc' ? 'confirm' : 'release', offerId: a };
  }
  if ((prefix === 'bks' || prefix === 'bkw' || prefix === 'bkd') && parts.length === 3 &&
      a !== undefined && ID_TOKEN.test(a) && b !== undefined && ID_TOKEN.test(b)) {
    const kind = prefix === 'bks' ? 'service' : prefix === 'bkw' ? 'waitlist' : 'decline';
    return { kind, serviceId: a, providerId: b };
  }
  if ((prefix === 'bka' || prefix === 'bkk' || prefix === 'bkr') && parts.length === 2 && a !== undefined && UUID.test(a)) {
    const kind = prefix === 'bka' ? 'cancel_appointment' : prefix === 'bkk' ? 'keep_appointment' : 'reschedule_appointment';
    return { kind, appointmentId: a };
  }
  return null;
}

/** True when a selection id belongs to the booking lane, well-formed or not. */
export function isBookingSelectionId(id: string): boolean {
  return typeof id === 'string' && /^bk[1cxswdkar]:/.test(id);
}
