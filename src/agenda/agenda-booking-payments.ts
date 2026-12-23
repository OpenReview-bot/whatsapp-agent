import type { DnsLookup, GuardedSender } from '../security/ssrf-guard';
import {
  BALANCE_OUTSTANDING_STATES, CONFIRM_ELIGIBLE_PAYMENT_STATES,
  PAID_PAYMENT_STATES, PAYMENT_MAX_CHECKOUT_ATTEMPTS,
  createCheckoutLink, expectedLegFor, paidMinorFor, parseBookingPaymentConfig,
  parsePaymentWebhook, refundDueMinorFor, resolvePaymentSlot, resolveWebhookSecret,
  type BookingPayment, type BookingPaymentStore, type PaymentWebhookOutcome, type ServicePaymentTerms,
} from './booking-payments';
import { verifyInboundSmsSignature } from './reminder-optouts';
import type { AgendaReservation, AgendaReservations } from './reservations';

/**
 * Booking payments for the owner agenda (#461 remainder, split out for #270): checkout and balance
 * links, owner marks and refunds, and the signed payment webhook. OwnerAgenda owns the stores and
 * the verified confirm path and hands them in through the host.
 */

const MIN = 60_000;

/** Owner/customer payment view of one appointment (#461 remainder). */
export interface AppointmentPaymentView {
  /** 'payment_pending' while the hold waits on a verified payment. */
  state: string;
  /** Hosted link for the outstanding leg (deposit first, then balance). */
  checkoutUrl: string | null;
  amountMinor: number;
  currency: string;
  /** Hold expiry the payment must beat; null once paid. */
  expiresAtMs: number | null;
  lastError: string | null;
  /** Deposit split (#461 remainder); nulls/0 on full-amount bookings. */
  depositMinor: number | null;
  balanceMinor: number;
  balanceCheckoutUrl: string | null;
  balanceDueAtMs: number | null;
  /** Minor units verified as received so far. */
  paidMinor: number;
  refundedMinor: number;
  /** Minor units still owed back after completed refunds. */
  refundDueMinor: number;
}

export interface AgendaBookingPaymentsHost {
  readonly brandId: string;
  readonly payments: BookingPaymentStore;
  readonly reservations: AgendaReservations;
  readonly deps: {
    readonly env?: Record<string, string | undefined>;
    readonly paymentSender?: GuardedSender;
    readonly paymentLookup?: DnsLookup;
  };
  now(): number;
  readSchedule(serviceId: string, providerId: string): { payment: ServicePaymentTerms | null } | null;
  listSchedules(): ReadonlyArray<{ payment: ServicePaymentTerms | null }>;
  confirmVerified(appointmentId: string): Promise<{ appointment?: AgendaReservation }>;
  emit(type: 'payment_paid', appointment: AgendaReservation): void;
}

export class AgendaBookingPayments {
  constructor(private readonly host: AgendaBookingPaymentsHost) {}

  // --- booking payments (#461 remainder) -----------------------------------
  // Off by default: a service charges only with schedule payment terms,
  // and checkout links mint only when the brand slot resolves. Holds on
  // priced services are payment_pending until a verified webhook (or an
  // owner manual mark) pays them; expiry releases the slot.

  /** True when the slot is configured but its endpoint fails the SSRF literal check. */
  private paymentSlotBlocked(): boolean {
    const config = this.host.payments.getConfig(this.host.brandId);
    if (!config) return false;
    const endpoint = (this.host.deps.env ?? process.env)[config.checkoutEndpointEnv]?.trim();
    return !!endpoint && resolvePaymentSlot(config, {
      ...(this.host.deps.env ?? process.env),
      [config.apiSecretEnv]: 'x', [config.webhookSecretEnv]: 'x',
    }) === null;
  }

  /** True when this held booking still owes a verified payment. */
  paymentGatesConfirm(appointment: AgendaReservation): boolean {
    const payment = this.host.payments.get(this.host.brandId, appointment.id);
    if (payment) return !CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state);
    const terms = this.host.readSchedule(appointment.serviceId, appointment.providerId)?.payment;
    return terms !== null && terms !== undefined;
  }

  paymentFor(reservationId: string): BookingPayment | undefined {
    return this.host.payments.get(this.host.brandId, reservationId);
  }

  /** Customer/owner payment view for one appointment; null when unpriced. */
  paymentView(appointment: AgendaReservation): AppointmentPaymentView | null {
    const payment = this.host.payments.get(this.host.brandId, appointment.id);
    if (!payment) return null;
    const balanceOutstanding = BALANCE_OUTSTANDING_STATES.has(payment.state);
    return {
      state: payment.state === 'pending' ? 'payment_pending' : payment.state,
      // The surfaced link always collects the outstanding leg.
      checkoutUrl: balanceOutstanding ? payment.balanceCheckoutUrl : payment.checkoutUrl,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      expiresAtMs: CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state) ? null : appointment.holdExpiresAtMs,
      lastError: balanceOutstanding ? payment.balanceLastError : payment.lastError,
      depositMinor: payment.depositMinor,
      balanceMinor: payment.balanceMinor,
      balanceCheckoutUrl: payment.balanceCheckoutUrl,
      balanceDueAtMs: payment.balanceDueAtMs,
      paidMinor: paidMinorFor(payment),
      refundedMinor: payment.refundedMinor,
      refundDueMinor: refundDueMinorFor(payment),
    };
  }

  /**
   * Outstanding deposit balance for reminder copy (#461 remainder); the
   * reminder channels carry the hosted balance link, never card data.
   */
  balanceDueFor(appointment: AgendaReservation):
    { amountMinor: number; currency: string; checkoutUrl: string | null } | null {
    const payment = this.host.payments.get(this.host.brandId, appointment.id);
    if (!payment || !BALANCE_OUTSTANDING_STATES.has(payment.state)) return null;
    return {
      amountMinor: payment.balanceMinor, currency: payment.currency,
      checkoutUrl: payment.balanceCheckoutUrl,
    };
  }

  configureBookingPayments(value: unknown): { ok: boolean; reason?: string } {
    const parsed = parseBookingPaymentConfig(value);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (parsed.value) {
      // When the endpoint env already resolves, refuse a non-public or
      // non-HTTPS value at save; an unset env may be filled in later.
      const env = this.host.deps.env ?? process.env;
      const endpoint = env[parsed.value.checkoutEndpointEnv]?.trim();
      if (endpoint && !resolvePaymentSlot(parsed.value, {
        ...env, [parsed.value.apiSecretEnv]: 'x', [parsed.value.webhookSecretEnv]: 'x',
      })) {
        return { ok: false, reason: 'checkout_endpoint_invalid' };
      }
    }
    this.host.payments.setConfig(this.host.brandId, parsed.value, this.host.now());
    return { ok: true };
  }

  bookingPaymentConfig() {
    return this.host.payments.getConfig(this.host.brandId);
  }

  paymentStatus() {
    const config = this.host.payments.getConfig(this.host.brandId);
    const env = this.host.deps.env ?? process.env;
    return {
      config,
      configured: config !== null,
      checkoutResolvable: resolvePaymentSlot(config, env) !== null,
      webhookConfigured: resolveWebhookSecret(config, env) !== null,
      servicesWithTerms: this.host.listSchedules().filter(s => s.payment !== null).length,
      counts: this.host.payments.counts(this.host.brandId),
    };
  }

  listPayments(limit = 100): BookingPayment[] {
    return this.host.payments.list(this.host.brandId, limit);
  }

  /**
   * Mint (or re-mint) the hosted checkout link for a live unpaid hold.
   * Fails closed with a typed code on the payment row; never fabricates
   * a link, and an unconfigured slot records payment_unconfigured.
   */
  async mintCheckoutIfNeeded(appointment: AgendaReservation): Promise<BookingPayment | undefined> {
    const payment = this.host.payments.get(this.host.brandId, appointment.id);
    if (!payment || CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) return payment;
    if (appointment.status !== 'held' || appointment.holdExpiresAtMs <= this.host.now()) return payment;
    if (payment.checkoutUrl && payment.state === 'pending') return payment;
    const slot = resolvePaymentSlot(this.host.payments.getConfig(this.host.brandId), this.host.deps.env ?? process.env);
    if (!slot) {
      return this.host.payments.recordUnconfigured(this.host.brandId, appointment.id, this.host.now(),
        this.paymentSlotBlocked() ? 'ssrf_blocked' : 'payment_unconfigured');
    }
    const leg = expectedLegFor(payment);
    const result = await createCheckoutLink(slot, {
      reservationId: appointment.id, serviceId: appointment.serviceId,
      amountMinor: leg?.amountMinor ?? payment.amountMinor, currency: payment.currency,
      leg: leg?.leg ?? 'full',
      startMs: appointment.startMs, expiresAtMs: appointment.holdExpiresAtMs,
    }, {
      senderImpl: this.host.deps.paymentSender, lookupImpl: this.host.deps.paymentLookup, nowMs: this.host.now(),
    });
    return this.host.payments.recordCheckout(this.host.brandId, appointment.id, result, this.host.now());
  }

  /**
   * Mint the hosted balance link once the deposit verified and the
   * booking confirmed. The link expires at the balance due time; mint
   * failures record a typed code and the tick retries, throttled.
   */
  async mintBalanceIfNeeded(appointment: AgendaReservation): Promise<BookingPayment | undefined> {
    const payment = this.host.payments.get(this.host.brandId, appointment.id);
    if (!payment || !BALANCE_OUTSTANDING_STATES.has(payment.state)) return payment;
    if (appointment.status !== 'confirmed') return payment;
    if (payment.balanceCheckoutUrl && payment.state !== 'deposit_paid') return payment;
    if (payment.balanceAttempts >= PAYMENT_MAX_CHECKOUT_ATTEMPTS) return payment;
    const slot = resolvePaymentSlot(this.host.payments.getConfig(this.host.brandId), this.host.deps.env ?? process.env);
    if (!slot) {
      return this.host.payments.recordBalanceUnconfigured(this.host.brandId, appointment.id, this.host.now(),
        this.paymentSlotBlocked() ? 'ssrf_blocked' : 'payment_unconfigured');
    }
    const result = await createCheckoutLink(slot, {
      reservationId: appointment.id, serviceId: appointment.serviceId,
      amountMinor: payment.balanceMinor, currency: payment.currency, leg: 'balance',
      startMs: appointment.startMs,
      expiresAtMs: Math.max(payment.balanceDueAtMs ?? appointment.startMs, this.host.now() + MIN),
    }, {
      senderImpl: this.host.deps.paymentSender, lookupImpl: this.host.deps.paymentLookup, nowMs: this.host.now(),
    });
    return this.host.payments.recordBalanceCheckout(this.host.brandId, appointment.id, result, this.host.now());
  }

  /**
   * Owner retry: mint a fresh hosted link for the outstanding leg — the
   * deposit/full leg on a live unpaid hold, or the balance leg on a
   * confirmed deposit booking.
   */
  async retryBookingPayment(reservationId: string): Promise<BookingPayment | undefined> {
    const appointment = this.host.reservations.get(this.host.brandId, reservationId);
    const payment = this.host.payments.get(this.host.brandId, reservationId);
    if (!appointment || !payment) return undefined;
    if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
      if (appointment.status !== 'confirmed') return undefined;
      if (payment.balanceAttempts >= PAYMENT_MAX_CHECKOUT_ATTEMPTS) return undefined;
      const slot = resolvePaymentSlot(this.host.payments.getConfig(this.host.brandId), this.host.deps.env ?? process.env);
      if (!slot) return this.host.payments.recordBalanceUnconfigured(this.host.brandId, reservationId, this.host.now());
      const result = await createCheckoutLink(slot, {
        reservationId, serviceId: appointment.serviceId,
        amountMinor: payment.balanceMinor, currency: payment.currency, leg: 'balance',
        startMs: appointment.startMs,
        expiresAtMs: Math.max(payment.balanceDueAtMs ?? appointment.startMs, this.host.now() + MIN),
      }, {
        senderImpl: this.host.deps.paymentSender, lookupImpl: this.host.deps.paymentLookup, nowMs: this.host.now(),
      });
      return this.host.payments.recordBalanceCheckout(this.host.brandId, reservationId, result, this.host.now());
    }
    if (appointment.status !== 'held' || appointment.holdExpiresAtMs <= this.host.now()) return undefined;
    if (payment.attempts >= PAYMENT_MAX_CHECKOUT_ATTEMPTS) return undefined;
    // A retry always asks for a fresh link, even over a stale one.
    const slot = resolvePaymentSlot(this.host.payments.getConfig(this.host.brandId), this.host.deps.env ?? process.env);
    if (!slot) return this.host.payments.recordUnconfigured(this.host.brandId, reservationId, this.host.now());
    const leg = expectedLegFor(payment);
    const result = await createCheckoutLink(slot, {
      reservationId, serviceId: appointment.serviceId,
      amountMinor: leg?.amountMinor ?? payment.amountMinor, currency: payment.currency,
      leg: leg?.leg ?? 'full',
      startMs: appointment.startMs, expiresAtMs: appointment.holdExpiresAtMs,
    }, {
      senderImpl: this.host.deps.paymentSender, lookupImpl: this.host.deps.paymentLookup, nowMs: this.host.now(),
    });
    return this.host.payments.recordCheckout(this.host.brandId, reservationId, result, this.host.now());
  }

  /**
   * Owner mark: payment received outside the provider (cash/transfer).
   * Leg-aware: on a deposit booking the first mark settles the deposit
   * (confirming the booking and minting the balance link), the next
   * settles the balance as paid_manual.
   */
  async markBookingPaidManual(reservationId: string): Promise<BookingPayment | undefined> {
    const payment = this.host.payments.get(this.host.brandId, reservationId);
    if (!payment) return undefined;
    if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
      return this.host.payments.markBalancePaidManual(this.host.brandId, reservationId, this.host.now());
    }
    if (payment.depositMinor !== null) {
      const marked = this.host.payments.markDepositPaidManual(this.host.brandId, reservationId, this.host.now());
      if (!marked) return undefined;
      const confirmed = await this.host.confirmVerified(reservationId);
      if (confirmed.appointment) await this.mintBalanceIfNeeded(confirmed.appointment);
      return this.host.payments.get(this.host.brandId, reservationId);
    }
    const marked = this.host.payments.markPaidManual(this.host.brandId, reservationId, this.host.now());
    if (!marked) return undefined;
    await this.host.confirmVerified(reservationId);
    return this.host.payments.get(this.host.brandId, reservationId);
  }

  /** Owner refund request on a paid booking (honest-manual completion). */
  requestBookingRefund(reservationId: string): BookingPayment | undefined {
    return this.host.payments.markRefundPending(this.host.brandId, reservationId, this.host.now());
  }

  /**
   * Owner confirms the provider refund actually happened, optionally for
   * part of the amount due (a partial completion leaves the remainder).
   */
  completeBookingRefund(reservationId: string, amountMinor?: number): BookingPayment | undefined {
    return this.host.payments.markRefunded(this.host.brandId, reservationId, this.host.now(), amountMinor);
  }

  paymentWebhookConfigured(): boolean {
    return resolveWebhookSecret(this.host.payments.getConfig(this.host.brandId), this.host.deps.env ?? process.env) !== null;
  }

  /**
   * Ingest one signed payment webhook. Every refusal fails closed with
   * no state change; every accepted event id is recorded exactly once,
   * so a replay can never double-confirm. A verified success confirms
   * through the same verified path as every other surface.
   */
  async ingestPaymentWebhook(
    timestampHeader: string | null | undefined,
    signatureHeader: string | null | undefined,
    rawBody: string,
  ): Promise<PaymentWebhookOutcome> {
    const secret = resolveWebhookSecret(this.host.payments.getConfig(this.host.brandId), this.host.deps.env ?? process.env);
    if (!secret) return 'unconfigured';
    if (!verifyInboundSmsSignature(secret, timestampHeader, signatureHeader, rawBody, this.host.now())) {
      return 'invalid_signature';
    }
    const event = parsePaymentWebhook(rawBody);
    if (!event) return 'malformed_payload';
    if (this.host.payments.eventSeen(this.host.brandId, event.eventId)) return 'replayed';
    const now = this.host.now();
    const payment = this.host.payments.get(this.host.brandId, event.bookingRef);
    if (!payment) {
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'unknown_booking', now);
      return 'unknown_booking';
    }
    const appointment = this.host.reservations.get(this.host.brandId, event.bookingRef);
    if (!appointment || appointment.status === 'expired' || appointment.status === 'cancelled' ||
        (appointment.status === 'held' && appointment.holdExpiresAtMs <= now)) {
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'booking_expired', now);
      return 'booking_expired';
    }
    if (event.type === 'booking.payment_failed') {
      if (PAID_PAYMENT_STATES.has(payment.state)) {
        this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'already_paid', now);
        return 'already_paid';
      }
      // A failed balance attempt clears the balance link for a fresh
      // mint; the confirmed booking itself is never touched.
      if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
        this.host.payments.markBalanceFailed(this.host.brandId, event.bookingRef, now);
      } else {
        this.host.payments.markFailed(this.host.brandId, event.bookingRef, now);
      }
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'payment_failed', now);
      return 'payment_failed';
    }
    // Success: the paid amount must match the outstanding leg exactly —
    // the deposit first, then the balance; a deposit-amount success
    // after the deposit settled no longer matches anything.
    const leg = expectedLegFor(payment);
    if (!leg) {
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'already_paid', now);
      return 'already_paid';
    }
    if (event.amountMinor !== leg.amountMinor || event.currency !== payment.currency) {
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'amount_mismatch', now);
      return 'amount_mismatch';
    }
    if (leg.leg === 'deposit') {
      this.host.payments.markDepositPaid(this.host.brandId, event.bookingRef, now);
      this.host.emit('payment_paid', appointment);
      const confirmed = await this.host.confirmVerified(event.bookingRef);
      if (confirmed.appointment) {
        await this.mintBalanceIfNeeded(confirmed.appointment);
        this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'deposit_confirmed', now);
        return 'deposit_confirmed';
      }
      // Deposit paid but unconfirmed (calendar unverifiable): the tick
      // retries confirmation and then mints the balance link; the hold
      // stretches so the deposit-paid booking cannot lapse.
      this.host.reservations.extendHold(this.host.brandId, event.bookingRef, appointment.startMs, now);
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'deposit_unconfirmed', now);
      return 'deposit_unconfirmed';
    }
    if (leg.leg === 'balance') {
      this.host.payments.markBalancePaid(this.host.brandId, event.bookingRef, now);
      this.host.emit('payment_paid', appointment);
      if (appointment.status === 'held') {
        const confirmed = await this.host.confirmVerified(event.bookingRef);
        if (!confirmed.appointment) {
          this.host.reservations.extendHold(this.host.brandId, event.bookingRef, appointment.startMs, now);
          this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'paid_unconfirmed', now);
          return 'paid_unconfirmed';
        }
      }
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'balance_paid', now);
      return 'balance_paid';
    }
    this.host.payments.markPaid(this.host.brandId, event.bookingRef, now);
    this.host.emit('payment_paid', appointment);
    const confirmed = await this.host.confirmVerified(event.bookingRef);
    if (confirmed.appointment) {
      this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'confirmed', now);
      return 'confirmed';
    }
    // Paid but unconfirmed (calendar unverifiable): the tick retries;
    // the hold is stretched so the paid booking cannot lapse.
    this.host.reservations.extendHold(this.host.brandId, event.bookingRef, appointment.startMs, now);
    this.host.payments.recordEvent(this.host.brandId, event.eventId, event.bookingRef, 'paid_unconfirmed', now);
    return 'paid_unconfirmed';
  }
}
