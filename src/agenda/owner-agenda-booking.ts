import { randomUUID } from 'node:crypto';
import { PERSON_FILTER_OFF } from './person-filter';
import { type AgendaReservations, type AgendaReservation } from './reservations';
import type { BusyInterval } from './slot-engine';
import type { WaitlistEntry } from './waitlist';
import {
  CONFIRM_ELIGIBLE_PAYMENT_STATES,
  type BookingPayment,
  type PaymentWebhookOutcome,
} from './booking-payments';
import { type AppointmentPaymentView } from './agenda-booking-payments';
import { DAY, DIRECT_CHAT, MIN } from './agenda-guards';
import { type OwnerAgendaDeps, type VerifiedResult } from './owner-agenda-types';

import type { BookingOffer } from './booking-offers';
import { buildSlotOfferPayload, MAX_OFFER_SLOTS, type BookingLocale } from './booking-intent';
import type {
  BookableService,
  BookingClaimResult,
  BookingConfirmResult,
  BookingOfferResult,
  BookingOfferView,
  NextAppointment,
} from '../domain/booking-lane';
import { OwnerAgendaCore } from './owner-agenda-core';

/** Holds, confirmations, cancellations, payments, waitlist joins and booking offers of the owner agenda. */
export abstract class OwnerAgendaBooking extends OwnerAgendaCore {
  hold(input: { serviceId: string; providerId: string; contactId: string; startMs: number }) {
    return this.holdLocal(input, []);
  }

  protected holdLocal(input: { serviceId: string; providerId: string; contactId: string; startMs: number },
    externalBusy: BusyInterval[], publicHold = false) {
    // Public holds (#461) carry a synthetic pub: contact minted by the
    // public-booking surface after consent + abuse checks; every other
    // guard (fresh slot re-verification, race-safe reserve) is identical.
    if (!publicHold && (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId))) return undefined;
    let accepted: ReturnType<AgendaReservations['reserve']>;
    this.db.transaction(() => {
      const now = this.now();
      const config = this.readSchedule(input.serviceId, input.providerId);
      if (!config) return;
      const endMs = input.startMs + config.durationMin * MIN;
      const { slots } = this.slotsFor(config, input.startMs, endMs, now, undefined, externalBusy);
      if (!slots.some(s => s.startMs === input.startMs)) return;
      accepted = this.reservations.reserve({
        ...input, id: randomUUID(), brandId: this.brandId, endMs,
        bufferBeforeMin: config.bufferBeforeMin, bufferAfterMin: config.bufferAfterMin,
        holdExpiresAtMs: Math.min(input.startMs, now + (publicHold ? 10 : 15) * MIN),
      }, now);
      // A priced service opens its payment row in the same transaction:
      // the hold and its payment_pending state are born together, so a
      // crash can never leave an unpaid booking that looks free.
      if (accepted && config.payment) {
        this.payments.create(this.brandId, {
          id: randomUUID(), reservationId: accepted.id, contactId: accepted.contactId,
          serviceId: accepted.serviceId, providerId: accepted.providerId, terms: config.payment,
          startMs: accepted.startMs,
        }, now);
      }
    }).immediate();
    return accepted;
  }

  /** Public-page hold: same fresh-calendar fail-closed path, 10-minute hold. */
  async holdPublicVerified(input: { serviceId: string; providerId: string; publicContactId: string; startMs: number }):
    Promise<VerifiedResult> {
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = input.startMs + config.durationMin * MIN;
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, input.providerId)));
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const appointment = this.holdLocal(
      { serviceId: input.serviceId, providerId: input.providerId, contactId: input.publicContactId, startMs: input.startMs },
      external === 'none' ? [] : external, true);
    return appointment ? { appointment } : { error: 'unavailable' };
  }

  async holdVerified(input: { serviceId: string; providerId: string; contactId: string; startMs: number }):
    Promise<VerifiedResult> {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return { error: 'unavailable' };
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = input.startMs + config.durationMin * MIN;
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, input.providerId)));
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const appointment = this.holdLocal(input, external === 'none' ? [] : external);
    if (!appointment) return { error: 'unavailable' };
    // Priced holds mint their hosted checkout link before returning, so
    // every booking surface can hand the customer the link immediately.
    await this.bookingPayments.mintCheckoutIfNeeded(appointment);
    return { appointment };
  }

  confirm(appointmentId: string) {
    return this.confirmLocal(appointmentId, []);
  }

  protected confirmLocal(appointmentId: string, externalBusy: BusyInterval[], publicBooking = false) {
    let accepted: ReturnType<AgendaReservations['confirm']>;
    this.db.transaction(() => {
      const now = this.now();
      const current = this.reservations.get(this.brandId, appointmentId);
      if (!current || current.status !== 'held' || current.holdExpiresAtMs <= now ||
          (!publicBooking && !this.isKnownContact(current.contactId))) return;
      const config = this.readSchedule(current.serviceId, current.providerId);
      if (!config || current.endMs - current.startMs !== config.durationMin * MIN ||
          current.bufferBeforeMin !== config.bufferBeforeMin || current.bufferAfterMin !== config.bufferAfterMin) return;
      // A priced booking confirms only on a verified payment (webhook or
      // owner-marked manual); the payment row is the gate, re-read inside
      // the transaction so no surface can confirm around it. A verified
      // deposit confirms too, with the balance collected afterwards.
      const payment = this.payments.get(this.brandId, current.id);
      if (payment && !CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) return;
      if (!payment && config.payment) return;
      const { slots } = this.slotsFor(config, current.startMs, current.endMs, now, current.id, externalBusy);
      if (!slots.some(slot => slot.startMs === current.startMs)) return;
      accepted = this.reservations.confirm(this.brandId, current.id, now);
    }).immediate();
    return accepted;
  }

  async confirmVerified(appointmentId: string): Promise<VerifiedResult> {
    return this.confirmVerifiedInner(appointmentId, false);
  }

  /**
   * Public-page confirm: identical fresh-calendar verification and write-back
   * (Meet link included), but no waitlist acceptance and no CRM stage move —
   * a public booker is not a WhatsApp contact or a deal.
   */
  async confirmPublicVerified(appointmentId: string): Promise<VerifiedResult> {
    return this.confirmVerifiedInner(appointmentId, true);
  }

  protected async confirmVerifiedInner(appointmentId: string, publicBooking: boolean): Promise<VerifiedResult> {
    const current = this.reservations.get(this.brandId, appointmentId);
    if (!current || current.status !== 'held') return { error: 'unavailable' };
    if (this.bookingPayments.paymentGatesConfirm(current)) return { error: 'payment_pending' };
    const config = this.readSchedule(current.serviceId, current.providerId);
    const external = await this.freshExternalBusy(current.providerId, current.startMs, current.endMs,
      config ? this.effectivePersonFilter(config, this.bindings.get(this.brandId, current.providerId))
        : { ...PERSON_FILTER_OFF, persons: [] });
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const confirmed = this.confirmLocal(appointmentId, external === 'none' ? [] : external, publicBooking);
    if (!confirmed) return { error: 'unavailable' };
    // Waitlist acceptance settles for public offers too (#461 public
    // waitlist); only the CRM stage move stays WhatsApp-contact-only.
    this.waitlist.markAccepted(this.brandId, confirmed.id, this.now());
    if (!publicBooking) this.moveDealToClosing(confirmed);
    const synced = await this.writeBackCreate(confirmed);
    this.emit('confirmed', synced);
    return { appointment: synced };
  }

  /** Brand-pinned single read for the public manage surface. */
  getAppointment(appointmentId: string): AgendaReservation | undefined {
    return this.reservations.get(this.brandId, appointmentId);
  }

  /** Public-safe schedule facts (duration + zone only, never provider internals). */
  scheduleInfo(serviceId: string, providerId: string): { durationMin: number; timeZone: string } | null {
    const config = this.readSchedule(serviceId, providerId);
    return config ? { durationMin: config.durationMin, timeZone: config.timeZone } : null;
  }

  /** Live holds + future confirmations for one contact (public abuse cap). */
  activeCountForContact(contactId: string): number {
    return this.reservations.countActiveForContact(this.brandId, contactId, this.now());
  }


  cancel(appointmentId: string) {
    const cancelled = this.reservations.cancel(this.brandId, appointmentId, this.now());
    if (cancelled) {
      // Payment follows the booking: unpaid rows void, paid rows owe an
      // honest-manual refund (the owner refunds at the provider, then
      // marks it complete — this slot never claims a refund it made).
      const payment = this.payments.get(this.brandId, appointmentId);
      if (payment && CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) {
        this.payments.markRefundPending(this.brandId, appointmentId, this.now());
      } else if (payment) {
        this.payments.markVoided(this.brandId, appointmentId, this.now());
      }
    }
    if (cancelled) this.messages.supersedeForAppointment(appointmentId, this.now());
    return cancelled;
  }

  async cancelVerified(appointmentId: string): Promise<VerifiedResult> {
    const cancelled = this.cancel(appointmentId);
    if (!cancelled) return { error: 'unavailable' };
    const settled = await this.writeBackDelete(cancelled);
    this.emit('cancelled', settled);
    await this.promote();
    return { appointment: settled };
  }

  async rescheduleVerified(appointmentId: string, startMs: number): Promise<VerifiedResult> {
    const current = this.reservations.get(this.brandId, appointmentId);
    if (!current || (current.status !== 'held' && current.status !== 'confirmed') || startMs <= this.now()) {
      return { error: 'unavailable' };
    }
    const config = this.readSchedule(current.serviceId, current.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = startMs + (current.endMs - current.startMs);
    const external = await this.freshExternalBusy(current.providerId, startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, current.providerId)));
    if (external === 'unverified') return { error: 'calendar_unverified' };
    let moved: AgendaReservation | undefined;
    this.db.transaction(() => {
      const now = this.now();
      const { slots } = this.slotsFor(config, startMs, endMs, now, current.id, external === 'none' ? [] : external);
      if (!slots.some(slot => slot.startMs === startMs)) return;
      moved = this.reservations.move(this.brandId, current.id, startMs, now);
    }).immediate();
    if (!moved) return { error: 'unavailable' };
    const settled = moved.status === 'confirmed' ? await this.writeBackMove(moved) : moved;
    this.emit('rescheduled', settled);
    // An offer for the old start dies with the old start; reminders
    // re-plan from the reservation in the reminder delivery ledger.
    this.messages.supersedeForAppointment(settled.id, this.now());
    await this.promote();
    return { appointment: settled };
  }

  outcome(appointmentId: string, outcome: 'attended' | 'no_show'): AgendaReservation | undefined {
    const resolved = this.reservations.recordOutcome(this.brandId, appointmentId, outcome, this.now());
    if (resolved) {
      this.emit(outcome, resolved);
      this.messages.supersedeForAppointment(appointmentId, this.now());
    }
    return resolved;
  }

  listAppointments(fromMs: number, toMs: number): AgendaReservation[] {
    return this.reservations.listRange(this.brandId, fromMs, toMs);
  }

  // --- booking payments (#461 remainder): AgendaBookingPayments owns them (#270) ----------------

  paymentFor(reservationId: string): BookingPayment | undefined {
    return this.bookingPayments.paymentFor(reservationId);
  }

  /** Customer/owner payment view for one appointment; null when unpriced. */
  paymentView(appointment: AgendaReservation): AppointmentPaymentView | null {
    return this.bookingPayments.paymentView(appointment);
  }

  configureBookingPayments(value: unknown): { ok: boolean; reason?: string } {
    return this.bookingPayments.configureBookingPayments(value);
  }

  bookingPaymentConfig() {
    return this.bookingPayments.bookingPaymentConfig();
  }

  paymentStatus() {
    return this.bookingPayments.paymentStatus();
  }

  listPayments(limit = 100): BookingPayment[] {
    return this.bookingPayments.listPayments(limit);
  }

  async retryBookingPayment(reservationId: string): Promise<BookingPayment | undefined> {
    return this.bookingPayments.retryBookingPayment(reservationId);
  }

  async markBookingPaidManual(reservationId: string): Promise<BookingPayment | undefined> {
    return this.bookingPayments.markBookingPaidManual(reservationId);
  }

  requestBookingRefund(reservationId: string): BookingPayment | undefined {
    return this.bookingPayments.requestBookingRefund(reservationId);
  }

  completeBookingRefund(reservationId: string, amountMinor?: number): BookingPayment | undefined {
    return this.bookingPayments.completeBookingRefund(reservationId, amountMinor);
  }

  paymentWebhookConfigured(): boolean {
    return this.bookingPayments.paymentWebhookConfigured();
  }

  async ingestPaymentWebhook(
    timestampHeader: string | null | undefined,
    signatureHeader: string | null | undefined,
    rawBody: string,
  ): Promise<PaymentWebhookOutcome> {
    return this.bookingPayments.ingestPaymentWebhook(timestampHeader, signatureHeader, rawBody);
  }

  /** Proactive-coordinator reads; brand-pinned like every other surface. */
  listUpcoming(brand: string, fromMs: number, toMs: number, limit = 50): AgendaReservation[] {
    return brand === this.brandId ? this.reservations.listUpcoming(brand, fromMs, toMs, limit) : [];
  }

  listNoShows(brand: string, fromMs: number, toMs: number, limit = 50): AgendaReservation[] {
    return brand === this.brandId ? this.reservations.listNoShows(brand, fromMs, toMs, limit) : [];
  }

  joinWaitlist(input: {
    serviceId: string; providerId: string; contactId: string;
    earliestMs: number; latestMs: number; urgency?: number; consent: unknown;
  }): WaitlistEntry | undefined {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return undefined;
    if (!this.readSchedule(input.serviceId, input.providerId)) return undefined;
    return this.waitlist.join({
      id: randomUUID(), brandId: this.brandId, serviceId: input.serviceId, providerId: input.providerId,
      contactId: input.contactId, earliestMs: input.earliestMs, latestMs: input.latestMs,
      urgency: input.urgency ?? 0, consent: input.consent,
    }, this.now());
  }

  /**
   * Public-page waitlist join (#461): the synthetic pub: contact was minted
   * by the public surface after its consent-literal and abuse checks; the
   * store re-checks the consent literal, and every queue rule (dedup,
   * urgency order, lapse settlement) is shared with internal entries.
   * Public urgency is always 0 — waiters never self-declare priority.
   */
  joinPublicWaitlist(input: {
    serviceId: string; providerId: string; publicContactId: string;
    earliestMs: number; latestMs: number; consent: unknown;
  }): WaitlistEntry | undefined {
    if (!this.readSchedule(input.serviceId, input.providerId)) return undefined;
    return this.waitlist.join({
      id: randomUUID(), brandId: this.brandId, serviceId: input.serviceId, providerId: input.providerId,
      contactId: input.publicContactId, earliestMs: input.earliestMs, latestMs: input.latestMs,
      urgency: 0, consent: input.consent,
    }, this.now());
  }

  /** Services the moderator may offer in chat (#461): configured schedules only. */
  bookableServices(): BookableService[] {
    return this.listSchedules().map(s => ({
      serviceId: s.serviceId, providerId: s.providerId, durationMin: s.durationMin, timeZone: s.timeZone,
    }));
  }

  /**
   * Offers verified slots to a chat (#461 moderator booking lane). Only the
   * verified slot search feeds an offer: a stale calendar reads sync_stale
   * and no slot is ever invented. `persist: false` previews without
   * recording an offer (moderator dry runs).
   */
  async offerBookingSlots(input: {
    chatId: string; serviceId: string; providerId: string;
    mode?: 'book' | 'reschedule'; appointmentId?: string; persist?: boolean;
  }): Promise<BookingOfferResult> {
    if (!DIRECT_CHAT.test(input.chatId) || !this.isKnownContact(input.chatId)) return { status: 'unavailable' };
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { status: 'no_hours' };
    const mode = input.mode ?? 'book';
    if (mode === 'reschedule') {
      const current = input.appointmentId ? this.reservations.get(this.brandId, input.appointmentId) : undefined;
      if (!current || current.contactId !== input.chatId || current.status !== 'confirmed') return { status: 'unavailable' };
    }
    const now = this.now();
    const search = await this.slotsVerified(input.serviceId, input.providerId, now, now + 7 * DAY);
    if (search.status === 'sync_stale') return { status: 'sync_stale' };
    if (search.status === 'no_hours_published') return { status: 'no_hours' };
    const slots = search.slots.slice(0, MAX_OFFER_SLOTS).map(s => ({ startMs: s.startMs, endMs: s.endMs }));
    if (slots.length === 0) return { status: 'no_slots' };
    if (input.persist === false) {
      return { status: 'offered', offerId: 'preview', slots, timeZone: config.timeZone };
    }
    const offer = this.bookingOffers.create({
      id: randomUUID(), brandId: this.brandId, chatId: input.chatId,
      serviceId: input.serviceId, providerId: input.providerId, mode,
      appointmentId: mode === 'reschedule' ? input.appointmentId : undefined,
      slots, expiresMs: now + 2 * 60 * MIN,
    }, now);
    return { status: 'offered', offerId: offer.id, slots, timeZone: config.timeZone };
  }

  /** The chat's live booking offer in moderator-port shape. */
  liveBookingOffer(chatId: string): BookingOfferView | undefined {
    const offer = this.bookingOffers.live(this.brandId, chatId, this.now());
    if (!offer) return undefined;
    const config = this.readSchedule(offer.serviceId, offer.providerId);
    return {
      id: offer.id, chatId: offer.chatId, serviceId: offer.serviceId, providerId: offer.providerId,
      mode: offer.mode, state: offer.state === 'held' ? 'held' : 'offered',
      slots: offer.slots, timeZone: config?.timeZone ?? 'UTC', expiresMs: offer.expiresMs,
      ...(offer.appointmentId ? { appointmentId: offer.appointmentId } : {}),
      ...(offer.claimedStartMs !== null ? { claimedStartMs: offer.claimedStartMs } : {}),
    };
  }

  /**
   * Claims one offered slot (#461): the offer row transitions atomically,
   * then the verified hold (or verified reschedule) re-checks availability
   * against a fresh calendar read. A slot taken in between reads
   * slot_taken; an unverifiable calendar returns the offer to 'offered'.
   */
  async claimBookingSlot(input: { offerId: string; chatId: string; startMs: number }): Promise<BookingClaimResult> {
    const now = this.now();
    const claimed = this.bookingOffers.claim(this.brandId, input.offerId, input.chatId, input.startMs, now);
    if (!claimed) return { status: 'stale' };
    const config = this.readSchedule(claimed.serviceId, claimed.providerId);
    const timeZone = config?.timeZone ?? 'UTC';
    if (claimed.mode === 'reschedule') {
      if (!claimed.appointmentId) {
        this.bookingOffers.settle(this.brandId, claimed.id, 'lapsed', this.now());
        return { status: 'stale' };
      }
      const moved = await this.rescheduleVerified(claimed.appointmentId, input.startMs);
      if (moved.error === 'calendar_unverified') {
        this.bookingOffers.revertToOffered(this.brandId, claimed.id, now + 2 * 60 * MIN, this.now());
        return { status: 'calendar_unverified' };
      }
      if (!moved.appointment) {
        this.bookingOffers.settle(this.brandId, claimed.id, 'lapsed', this.now());
        return { status: 'slot_taken' };
      }
      this.bookingOffers.settle(this.brandId, claimed.id, 'confirmed', this.now());
      return { status: 'rescheduled', appointmentId: moved.appointment.id, startMs: moved.appointment.startMs, timeZone };
    }
    const held = await this.holdVerified({
      serviceId: claimed.serviceId, providerId: claimed.providerId, contactId: input.chatId, startMs: input.startMs,
    });
    if (held.error === 'calendar_unverified') {
      this.bookingOffers.revertToOffered(this.brandId, claimed.id, now + 2 * 60 * MIN, this.now());
      return { status: 'calendar_unverified' };
    }
    if (!held.appointment) {
      this.bookingOffers.settle(this.brandId, claimed.id, 'lapsed', this.now());
      return { status: 'slot_taken' };
    }
    this.bookingOffers.attachAppointment(
      this.brandId, claimed.id, held.appointment.id, held.appointment.holdExpiresAtMs, this.now());
    return {
      status: 'held', appointmentId: held.appointment.id,
      holdExpiresAtMs: held.appointment.holdExpiresAtMs, startMs: held.appointment.startMs, timeZone,
    };
  }

  /** Confirms a claimed hold through the verified confirm path. */
  async confirmBookingHold(input: { offerId: string; chatId: string }): Promise<BookingConfirmResult> {
    const offer = this.bookingOffers.get(this.brandId, input.offerId);
    if (!offer || offer.chatId !== input.chatId || offer.state !== 'held' || !offer.appointmentId) {
      return { status: 'stale' };
    }
    const config = this.readSchedule(offer.serviceId, offer.providerId);
    const result = await this.confirmVerified(offer.appointmentId);
    if (result.error === 'calendar_unverified') return { status: 'calendar_unverified' };
    if (!result.appointment) {
      this.bookingOffers.settle(this.brandId, offer.id, 'lapsed', this.now());
      return { status: 'stale' };
    }
    this.bookingOffers.settle(this.brandId, offer.id, 'confirmed', this.now());
    return {
      status: 'confirmed', startMs: result.appointment.startMs, timeZone: config?.timeZone ?? 'UTC',
      ...(result.appointment.meetingUrl ? { meetingUrl: result.appointment.meetingUrl } : {}),
    };
  }

  /** Releases a claimed hold, cancelling its reservation. */
  async releaseBookingHold(input: { offerId: string; chatId: string }): Promise<{ status: 'released' | 'stale' }> {
    const offer = this.bookingOffers.get(this.brandId, input.offerId);
    if (!offer || offer.chatId !== input.chatId || offer.state !== 'held') return { status: 'stale' };
    if (offer.appointmentId) await this.cancelVerified(offer.appointmentId);
    this.bookingOffers.settle(this.brandId, offer.id, 'cancelled', this.now());
    return { status: 'released' };
  }

  /** Waitlist join from a booking tap: the tap itself is the consent literal. */
  joinBookingWaitlist(input: { chatId: string; serviceId: string; providerId: string }): { status: 'joined' | 'stale' } {
    const now = this.now();
    const entry = this.joinWaitlist({
      serviceId: input.serviceId, providerId: input.providerId, contactId: input.chatId,
      earliestMs: now, latestMs: now + 7 * DAY, consent: true,
    });
    return entry ? { status: 'joined' } : { status: 'stale' };
  }

  /** The chat's next confirmed appointment, for manage/cancel/reschedule. */
  nextAppointmentForChat(chatId: string): NextAppointment | undefined {
    const now = this.now();
    const next = this.reservations.listRange(this.brandId, now, now + 62 * DAY, 500)
      .filter(a => a.contactId === chatId && a.status === 'confirmed' && a.startMs > now)
      .toSorted((a, b) => a.startMs - b.startMs)[0];
    if (!next) return undefined;
    const config = this.readSchedule(next.serviceId, next.providerId);
    return {
      appointmentId: next.id, startMs: next.startMs, timeZone: config?.timeZone ?? 'UTC',
      serviceId: next.serviceId, providerId: next.providerId,
    };
  }

  /** Cancels the chat's own appointment through the verified cancel path. */
  async cancelBookingAppointment(input: { chatId: string; appointmentId: string }):
    Promise<{ status: 'cancelled' | 'calendar_unverified' | 'stale' }> {
    const current = this.reservations.get(this.brandId, input.appointmentId);
    if (!current || current.contactId !== input.chatId || current.status !== 'confirmed') return { status: 'stale' };
    const result = await this.cancelVerified(input.appointmentId);
    if (result.error === 'calendar_unverified') return { status: 'calendar_unverified' };
    return result.appointment ? { status: 'cancelled' } : { status: 'stale' };
  }

  /** Booking offers for the owner audit surfaces. */
  listBookingOffers(limit = 100): BookingOffer[] {
    return this.bookingOffers.list(this.brandId, limit);
  }

  /** Wires owner-sent offer delivery after the send service exists. */
  setBookingOfferDelivery(delivery: OwnerAgendaDeps['deliverBookingOffer']): void {
    this.bookingOfferDelivery = delivery;
  }

  /**
   * Owner-sent offer: records the offer and delivers the interactive slot
   * prompt through the runtime's ledger path.
   */
  async sendBookingOffer(input: { chatId: string; serviceId: string; providerId: string; locale?: BookingLocale }):
    Promise<{ offer: BookingOffer; delivered: boolean } | { error: string }> {
    const offered = await this.offerBookingSlots(input);
    if (offered.status !== 'offered') return { error: offered.status };
    const offer = this.bookingOffers.get(this.brandId, offered.offerId);
    if (!offer) return { error: 'unavailable' };
    const payload = buildSlotOfferPayload({
      offerId: offer.id, slots: offered.slots, timeZone: offered.timeZone, locale: input.locale ?? 'ar',
    });
    let delivered = false;
    try {
      delivered = await (this.bookingOfferDelivery?.(input.chatId, payload, offer.id) ?? Promise.resolve(false));
    } catch {
      delivered = false;
    }
    return { offer, delivered };
  }
}
