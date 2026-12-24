import type { AgendaReservation } from './reservations';
import {
  planAgendaDelivery,
  type AgendaDeliveryOutcome,
  type AgendaOutboundMessage,
  type AgendaOutboundRow,
  type AgendaTemplateValues,
  type AgendaTransport,
} from './message-delivery';
import type { PublicOfferDelivery } from './public-booking';
import type { WaitlistEntry } from './waitlist';
import {
  BALANCE_OUTSTANDING_STATES,
  CONFIRM_ELIGIBLE_PAYMENT_STATES,
  PAYMENT_MAX_CHECKOUT_ATTEMPTS,
} from './booking-payments';
import { DIRECT_CHAT, MIN } from './agenda-guards';
import { type AgendaTickSummary, MAX_SYNC_ATTEMPTS, formatAgendaStart } from './owner-agenda-types';

import { OwnerAgendaBooking } from './owner-agenda-booking';

/** Waitlist promotion, outbound delivery and the reminder tick of the owner agenda. */
export abstract class OwnerAgendaDelivery extends OwnerAgendaBooking {
  setWaitlistUrgency(entryId: string, urgency: number): boolean {
    return this.waitlist.setUrgency(this.brandId, entryId, urgency, this.now());
  }

  leaveWaitlist(entryId: string): boolean {
    return this.waitlist.leave(this.brandId, entryId, this.now());
  }

  listWaitlist(filter: { serviceId?: string; providerId?: string } = {}): WaitlistEntry[] {
    return this.waitlist.list(this.brandId, filter);
  }

  waitlistEntry(entryId: string): WaitlistEntry | undefined {
    return this.waitlist.get(this.brandId, entryId);
  }

  /**
   * Offer newly free slots to the queue: urgency first, FIFO within a tier.
   * A calendar_unverified round stops promotion (fail-closed) and retries on
   * the next tick; entries that lapsed this round sit out one round.
   */
  async promote(excludeEntryIds: ReadonlySet<string> = new Set()): Promise<number> {
    let promoted = 0;
    for (const entry of this.waitlist.list(this.brandId)) {
      if (entry.status !== 'waiting' || excludeEntryIds.has(entry.id)) continue;
      const fromMs = Math.max(this.now(), entry.earliestMs);
      if (entry.latestMs <= fromMs) continue;
      const search = await this.slotsVerified(entry.serviceId, entry.providerId, fromMs, entry.latestMs);
      if (search.status === 'sync_stale') break;
      const slot = search.slots[0];
      if (!slot) continue;
      // Public entries (#461) hold through the public verified path (same
      // fresh-calendar fail-closed read, 10-minute hold); internal entries
      // keep the known-contact path. The queue rules above are shared.
      const held = entry.contactId.startsWith('pub:')
        ? await this.holdPublicVerified({
          serviceId: entry.serviceId, providerId: entry.providerId,
          publicContactId: entry.contactId, startMs: slot.startMs,
        })
        : await this.holdVerified({
          serviceId: entry.serviceId, providerId: entry.providerId,
          contactId: entry.contactId, startMs: slot.startMs,
        });
      if (held.error === 'calendar_unverified') break;
      if (!held.appointment) continue;
      if (this.waitlist.markOffered(this.brandId, entry.id, held.appointment.id,
        held.appointment.holdExpiresAtMs, this.now())) {
        promoted++;
        this.emit('promoted', held.appointment);
        if (entry.contactId.startsWith('pub:')) {
          const delivery = this.publicBooking().recordOffer(entry, held.appointment);
          if (delivery) await this.deliverOffer(delivery);
        } else if (DIRECT_CHAT.test(entry.contactId)) {
          // Internal offers notify the contact over WhatsApp too (#461):
          // the offer row is due now and dies with the hold.
          const row = this.messages.schedule({
            id: `offer:${entry.id}:${held.appointment.id}`,
            kind: 'offer', appointmentId: held.appointment.id, entryId: entry.id,
            chatId: entry.contactId, dueMs: this.now(),
            expiresMs: held.appointment.holdExpiresAtMs,
            consentRef: `agenda-waitlist:${entry.id}`, optedInAtMs: entry.createdAtMs,
          }, this.now());
          await this.deliverOutbound(row);
        }
      } else {
        this.reservations.cancel(this.brandId, held.appointment.id, this.now());
      }
    }
    return promoted;
  }

  /**
   * One maintenance pass: expire holds, settle lapsed offers, auto-mark
   * no-shows, retry failed calendar writes, then promote the waitlist.
   * Runs on the runtime's 60s agenda timer; safe to call any time.
   */
  /**
   * One public-offer delivery attempt (#461 template fallback): the window
   * plan decides text vs approved template vs held before any send, so an
   * out-of-window offer never burns retries on a text Meta must refuse.
   * The legacy boolean dep keeps working when no planned dep is wired.
   */
  protected async deliverOffer(delivery: PublicOfferDelivery): Promise<void> {
    const booking = this.publicBooking();
    if (!this.deps.deliverAgendaMessage) {
      let sent = false;
      try {
        sent = await (this.deps.deliverPublicOffer?.(delivery) ?? Promise.resolve(false));
      } catch {
        sent = false;
      }
      booking.markOfferDelivery(delivery.entryId, delivery.appointmentId, sent);
      return;
    }
    const context = this.deps.deliveryContext?.(delivery.chatId) ??
      { transport: 'baileys' as AgendaTransport, lastInboundAtMs: 0 };
    const plan = planAgendaDelivery({
      transport: context.transport, lastInboundAtMs: context.lastInboundAtMs,
      nowMs: this.now(), kind: 'offer', settings: this.messages.settings(),
      values: this.offerTemplateValues(delivery),
    });
    if (plan.route === 'held') {
      booking.markOfferDeliveryOutcome(delivery.entryId, delivery.appointmentId,
        { state: 'held', holdReason: plan.holdReason }, 'template');
      return;
    }
    const outcome = await this.executeDelivery({
      kind: 'offer', chatId: delivery.chatId, text: delivery.text,
      route: plan.route, sourceId: `agenda-offer:${delivery.entryId}:${delivery.appointmentId}`,
      expiresAtMs: delivery.expiresAtMs,
      ...(plan.route === 'template'
        ? { template: { name: plan.config.name, languageCode: plan.config.language, parameters: plan.parameters } }
        : {}),
      consentRef: `agenda-waitlist:${delivery.entryId}`, optedInAtMs: delivery.consentAtMs,
      linkPath: delivery.claimPath,
    });
    booking.markOfferDeliveryOutcome(delivery.entryId, delivery.appointmentId, outcome, plan.route);
  }

  protected offerTemplateValues(delivery: PublicOfferDelivery): AgendaTemplateValues {
    return {
      name: delivery.name,
      service: delivery.serviceTitle,
      provider: delivery.providerId,
      start: formatAgendaStart(delivery.startMs, delivery.timeZone, delivery.locale),
      link: delivery.claimPath,
      minutes_left: String(Math.max(1, Math.round((delivery.expiresAtMs - this.now()) / MIN))),
    };
  }

  protected async executeDelivery(message: AgendaOutboundMessage): Promise<AgendaDeliveryOutcome> {
    try {
      return await (this.deps.deliverAgendaMessage?.(message) ?? Promise.resolve({ state: 'failed' as const }));
    } catch {
      return { state: 'failed' };
    }
  }

  /**
   * One outbound-row attempt (internal waitlist offers): re-plan from
   * live state every time, so a reopened window or a newly approved
   * template unblocks a held row on the next tick.
   */
  protected async deliverOutbound(row: AgendaOutboundRow): Promise<'sent' | 'held' | 'failed' | 'lapsed'> {
    const now = this.now();
    const appointment = this.reservations.get(this.brandId, row.appointmentId);
    if (!appointment) {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
    }
    // Booking reminders send through the reminder delivery ledger; a
    // legacy reminder row on this queue is retired, never sent twice.
    if (row.kind !== 'offer') {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
    }
    const entry = row.entryId ? this.waitlist.get(this.brandId, row.entryId) : undefined;
    if (!entry || entry.status !== 'offered' || entry.offerAppointmentId !== row.appointmentId ||
        appointment.status !== 'held') {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
    }
    const built = this.buildOutboundMessage(row, appointment);
    if (!built) {
      this.messages.markHeld(row.id, 'recipient_unavailable: no deliverable WhatsApp identity for this booking', now);
      return 'held';
    }
    const context = this.deps.deliveryContext?.(row.chatId) ??
      { transport: 'baileys' as AgendaTransport, lastInboundAtMs: 0 };
    const plan = planAgendaDelivery({
      transport: context.transport, lastInboundAtMs: context.lastInboundAtMs,
      nowMs: now, kind: row.kind, settings: this.messages.settings(), values: built.values,
    });
    if (plan.route === 'held') {
      this.messages.markHeld(row.id, plan.holdReason, now);
      return 'held';
    }
    const outcome = await this.executeDelivery({
      kind: row.kind, chatId: row.chatId, text: built.text, route: plan.route,
      sourceId: `agenda-offer:${row.entryId}:${row.appointmentId}`,
      expiresAtMs: row.expiresMs,
      ...(plan.route === 'template'
        ? { template: { name: plan.config.name, languageCode: plan.config.language, parameters: plan.parameters } }
        : {}),
      consentRef: row.consentRef, optedInAtMs: row.optedInAtMs,
      ...(built.linkPath ? { linkPath: built.linkPath } : {}),
    });
    if (outcome.state === 'sent') {
      this.messages.markSent(row.id, plan.route, now);
      return 'sent';
    }
    if (outcome.state === 'held') {
      this.messages.markHeld(row.id, outcome.holdReason, now);
      return 'held';
    }
    this.messages.markFailed(row.id, plan.route, now);
    return 'failed';
  }

  /** Text + template values for one outbound row, from live records. */
  protected buildOutboundMessage(row: AgendaOutboundRow, appointment: AgendaReservation): {
    text: string; values: AgendaTemplateValues; linkPath?: string;
  } | null {
    const config = this.readSchedule(appointment.serviceId, appointment.providerId);
    const timeZone = config?.timeZone ?? 'UTC';
    const minutesLeft = String(Math.max(1, Math.round(
      ((row.kind === 'offer' ? row.expiresMs : appointment.startMs) - this.now()) / MIN)));
    const start = formatAgendaStart(appointment.startMs, timeZone, 'en');
    const text = `Good news — a spot opened for ${appointment.serviceId} on ${start} (${timeZone}). ` +
      `It is held for you for ${minutesLeft} minutes; reply here to confirm or contact us to claim it.`;
    return {
      text,
      values: {
        service: appointment.serviceId, provider: appointment.providerId,
        start, minutes_left: minutesLeft,
      },
    };
  }

  /**
   * Fresh consent + relevance evidence for the template verifier (#461):
   * re-derived from live agenda records at dispatch, never from the
   * intent's own claims. Null when the intent names nothing live.
   */
  templateEvidence(sourceId: string, nowMs: number): {
    consentRef: string; optedInAtMs: number; relevant: boolean; timeZone: string;
  } | null {
    const offer = /^agenda-offer:([^:]+):([^:]+)$/.exec(sourceId);
    if (offer) {
      const [, entryId, appointmentId] = offer;
      if (!entryId || !appointmentId) return null;
      const entry = this.waitlist.get(this.brandId, entryId);
      const appointment = this.reservations.get(this.brandId, appointmentId);
      if (!entry || !appointment) return null;
      const consentAtMs = entry.contactId.startsWith('pub:')
        ? this.publicBooking().offerConsentAtMs(entryId)
        : entry.createdAtMs;
      if (consentAtMs === null) return null;
      const config = this.readSchedule(appointment.serviceId, appointment.providerId);
      return {
        consentRef: `agenda-waitlist:${entryId}`, optedInAtMs: consentAtMs,
        relevant: entry.status === 'offered' && entry.offerAppointmentId === appointmentId &&
          appointment.status === 'held' && appointment.holdExpiresAtMs > nowMs,
        timeZone: config?.timeZone ?? 'UTC',
      };
    }
    return null;
  }

  async tick(nowMs: number = this.now()): Promise<AgendaTickSummary> {
    // A paid booking must never lapse while its confirmation retries:
    // stretch its hold to the appointment start before expiry runs.
    // Deposit-paid bookings get the same protection.
    for (const payment of this.payments.list(this.brandId, 500)) {
      if (!CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) continue;
      const held = this.reservations.get(this.brandId, payment.reservationId);
      if (held?.status === 'held') {
        this.reservations.extendHold(this.brandId, held.id, held.startMs, nowMs);
      }
    }
    const expired = this.reservations.expireAll(this.brandId, nowMs);
    let paymentsExpired = 0;
    for (const lapsed of expired) {
      if (this.payments.markExpired(this.brandId, lapsed.id, nowMs)) paymentsExpired++;
    }
    // Paid-but-unconfirmed bookings (calendar was unverifiable at
    // webhook time) retry confirmation; unpaid holds without a link
    // retry minting, throttled so a down provider is not hammered.
    let paymentsConfirmed = 0;
    let checkoutsMinted = 0;
    let balancesOverdue = 0;
    let balanceCheckoutsMinted = 0;
    for (const payment of this.payments.list(this.brandId, 500)) {
      const held = this.reservations.get(this.brandId, payment.reservationId);
      if (held?.status === 'held') {
        if (CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) {
          const confirmed = await this.confirmVerified(held.id);
          if (confirmed.appointment) {
            paymentsConfirmed++;
            const minted = await this.bookingPayments.mintBalanceIfNeeded(confirmed.appointment);
            if (minted?.balanceCheckoutUrl) balanceCheckoutsMinted++;
          }
        } else if (payment.state === 'pending' && !payment.checkoutUrl &&
            payment.attempts < PAYMENT_MAX_CHECKOUT_ATTEMPTS &&
            nowMs - payment.updatedAtMs >= 5 * MIN) {
          const minted = await this.bookingPayments.mintCheckoutIfNeeded(held);
          if (minted?.checkoutUrl) checkoutsMinted++;
        }
        continue;
      }
      if (held?.status !== 'confirmed' || !BALANCE_OUTSTANDING_STATES.has(payment.state)) continue;
      // Balance due time passed: mark overdue and surface it; the
      // booking stays confirmed — this slot has no owner auto-cancel
      // policy, so it never cancels a paid booking on its own.
      if (payment.balanceDueAtMs !== null && nowMs > payment.balanceDueAtMs &&
          payment.state !== 'balance_overdue') {
        if (this.payments.markBalanceOverdue(this.brandId, payment.reservationId, nowMs)) {
          balancesOverdue++;
        }
      }
      const current = this.payments.get(this.brandId, payment.reservationId);
      if (current && !current.balanceCheckoutUrl &&
          current.balanceAttempts < PAYMENT_MAX_CHECKOUT_ATTEMPTS &&
          nowMs - current.updatedAtMs >= 5 * MIN) {
        const minted = await this.bookingPayments.mintBalanceIfNeeded(held);
        if (minted?.balanceCheckoutUrl) balanceCheckoutsMinted++;
      }
    }
    const lapsed = this.waitlist.settleLapsedOffers(this.brandId, nowMs);
    this.waitlist.expireStaleWaiting(this.brandId, nowMs);
    // Public offer deliveries (#461): lapsed offers stop retrying, live
    // ones retry until the bounded attempt cap inside the store.
    this.publicBooking().settleOfferDeliveries(lapsed.map(entry => entry.id));
    for (const entry of lapsed) this.messages.supersedeForEntry(entry.id, nowMs);
    for (const delivery of this.publicBooking().pendingOfferDeliveries(nowMs)) {
      await this.deliverOffer(delivery);
    }
    let noShows = 0;
    for (const past of this.reservations.listUnresolvedPast(this.brandId, nowMs)) {
      const resolved = this.reservations.recordOutcome(this.brandId, past.id, 'no_show', nowMs);
      if (resolved) {
        noShows++;
        this.emit('no_show', resolved);
      }
    }
    let syncRetried = 0;
    let syncStillFailing = 0;
    for (const pending of this.reservations.listSyncPending(this.brandId, MAX_SYNC_ATTEMPTS)) {
      syncRetried++;
      const settled = pending.syncState === 'write_failed' ? await this.writeBackCreate(pending)
        : pending.syncState === 'move_failed' ? await this.writeBackMove(pending)
          : await this.writeBackDelete(pending);
      if (settled.syncState !== 'synced') syncStillFailing++;
    }
    const promoted = await this.promote(new Set(lapsed.map(entry => entry.id)));
    const reminderCounts = await this.reminderDispatch.dispatchReminders(nowMs);
    // Internal waitlist offers (#461): expire what time overtook, then
    // attempt everything due. Held rows re-plan here every tick. Booking
    // reminders are not on this queue: dispatchReminders owns them.
    this.messages.expireDue(nowMs);
    let messagesHeld = 0;
    for (const row of this.messages.due(nowMs)) {
      if (await this.deliverOutbound(row) === 'held') messagesHeld++;
    }
    const bookingOffersLapsed = this.bookingOffers.lapseExpired(this.brandId, nowMs);
    return {
      holdsExpired: expired.length, offersLapsed: lapsed.length, bookingOffersLapsed, promoted,
      paymentsExpired, paymentsConfirmed, checkoutsMinted,
      balancesOverdue, balanceCheckoutsMinted,
      noShows, syncRetried, syncStillFailing, ...reminderCounts, messagesHeld,
    };
  }

  // --- reminder channel surfaces (REST/MCP/UI share these) -------------------
}
