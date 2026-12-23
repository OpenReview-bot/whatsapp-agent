import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { isRecord } from '../src/domain/sqlite-values';
import {
  depositMinorFor, parseServicePaymentTerms,
} from '../src/agenda/booking-payments';
import { renderReminderText } from '../src/agenda/reminder-channels';

// #461 remainder (named in PR #680's exclusions: "Partial payments /
// deposits: full-amount only in this slot"). Deposit policy per service
// (off by default), booking confirms on a verified deposit with the
// balance recorded, a hosted balance link riding the existing reminder
// channels, honest overdue handling (never auto-cancel a paid booking),
// and partial-refund math. RED-first.

const now = Date.parse('2026-12-21T08:00:00Z');
const mins = 60_000;
const known = '201111222333@s.whatsapp.net';
const slotStart = now + 26 * 60 * mins; // next day 10:00 UTC

const webhookSecret = ['pay', 'wh', 'secret'].join('-');
const apiSecret = ['pay', 'api', 'secret'].join('-');

const env = {
  PAY_CHECKOUT_URL: 'https://pay.example.com/checkout',
  PAY_API_SECRET: apiSecret,
  PAY_WEBHOOK_SECRET: webhookSecret,
};

const baseSchedule = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 0: [{ start: '08:00', end: '20:00' }], 1: [{ start: '08:00', end: '20:00' }],
    2: [{ start: '08:00', end: '20:00' }], 3: [{ start: '08:00', end: '20:00' }],
    4: [{ start: '08:00', end: '20:00' }], 5: [{ start: '08:00', end: '20:00' }],
    6: [{ start: '08:00', end: '20:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 10, minLeadMin: 0, horizonDays: 7,
};
// 40% of 250.00 EGP = 100.00 deposit, 150.00 balance.
const depositSchedule = {
  ...baseSchedule,
  payment: { amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 40 } },
};

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected fixture value');
  return value;
}

interface CheckoutCall { url: string; headers: Record<string, string>; body: string }

function checkoutSender(calls: CheckoutCall[]) {
  return async (req: { url: string; headers: Record<string, string>; body?: string | Uint8Array }) => {
    const call: CheckoutCall = { url: req.url, headers: req.headers, body: (typeof req.body === 'string' ? req.body : req.body ? new TextDecoder().decode(req.body) : '') };
    calls.push(call);
    const parsed: unknown = JSON.parse(call.body);
    const leg = isRecord(parsed) && isRecord(parsed.data) && typeof parsed.data.leg === 'string'
      ? parsed.data.leg : 'full';
    const text = JSON.stringify({
      checkout_url: `https://pay.example.com/c/${leg}-link`, provider_ref: `prov_${leg}`,
    });
    return {
      status: 201, headers: new Headers(),
      body: (async function* () { yield new TextEncoder().encode(text); })(),
    };
  };
}

function makeAgenda(opts: { at?: number; calls?: CheckoutCall[] } = {}) {
  const db = new Database(':memory:');
  let clock = opts.at ?? now;
  const agenda = new OwnerAgenda(db, 'brand1', chatId => chatId === known, () => clock, {
    env,
    paymentSender: checkoutSender(opts.calls ?? []),
    paymentLookup: async () => ['93.184.216.34'],
  });
  return { db, agenda, setClock: (ms: number) => { clock = ms; } };
}

function configureDeposit(agenda: OwnerAgenda): void {
  expect(agenda.configure(depositSchedule)).toBe(true);
  const saved = agenda.configureBookingPayments({
    checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
  });
  expect(saved.ok).toBe(true);
}

function sign(body: string, atMs: number): { ts: string; sig: string } {
  const ts = String(Math.floor(atMs / 1000));
  return { ts, sig: `sha256=${createHmac('sha256', webhookSecret).update(`${ts}.${body}`).digest('hex')}` };
}

function successBody(reservationId: string, eventId: string, amountMinor: number, currency = 'EGP'): string {
  return JSON.stringify({
    event_id: eventId, type: 'booking.payment_succeeded',
    data: { booking_ref: reservationId, provider_ref: 'prov_x', amount_minor: amountMinor, currency },
  });
}

async function payDeposit(agenda: OwnerAgenda, reservationId: string, atMs = now): Promise<string> {
  const body = successBody(reservationId, 'evt_dep', 10_000);
  const { ts, sig } = sign(body, atMs);
  return agenda.ingestPaymentWebhook(ts, sig, body);
}

// --- deposit policy validation ------------------------------------------------

test('deposit policy validates at save: amount and percent forms, whole or refused', () => {
  expect(parseServicePaymentTerms({ amountMinor: 25_000, currency: 'EGP' })).toEqual({
    ok: true, value: { amountMinor: 25_000, currency: 'EGP', deposit: null },
  });
  const pct = parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 40 },
  });
  expect(pct.ok).toBe(true);
  if (pct.ok && pct.value) expect(depositMinorFor(pct.value)).toBe(10_000);
  const amt = parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'amount', amountMinor: 5_000 },
  });
  expect(amt.ok).toBe(true);
  if (amt.ok && amt.value) expect(depositMinorFor(amt.value)).toBe(5_000);
  // Percent floors to exact minor units: 33% of 100.01 = 33.00.
  const odd = parseServicePaymentTerms({
    amountMinor: 10_001, currency: 'EGP', deposit: { kind: 'percent', percent: 33 },
  });
  if (odd.ok && odd.value) expect(depositMinorFor(odd.value)).toBe(3_300);
  // Refused whole: deposit at/over the price, zero, out-of-range percent,
  // a percent that floors to zero minor units, malformed shapes.
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'amount', amountMinor: 25_000 },
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'amount', amountMinor: 0 },
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 100 },
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 0 },
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 40.5 },
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 1, currency: 'EGP', deposit: { kind: 'percent', percent: 40 },
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: true,
  }).ok).toBe(false);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 40, extra: 1 },
  }).ok).toBe(false);
  // Balance-due lead: whole hours 0-720 only.
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP',
    deposit: { kind: 'percent', percent: 40, balanceDueHoursBefore: 24 },
  }).ok).toBe(true);
  expect(parseServicePaymentTerms({
    amountMinor: 25_000, currency: 'EGP',
    deposit: { kind: 'percent', percent: 40, balanceDueHoursBefore: 721 },
  }).ok).toBe(false);
});

test('a schedule with an invalid deposit is refused whole; valid deposit round-trips', () => {
  const { agenda } = makeAgenda();
  expect(agenda.configure({
    ...baseSchedule,
    payment: { amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'amount', amountMinor: 99_999 } },
  })).toBe(false);
  expect(agenda.configure(depositSchedule)).toBe(true);
  expect(must(agenda.listSchedules()[0]).payment).toEqual({
    amountMinor: 25_000, currency: 'EGP', deposit: { kind: 'percent', percent: 40 },
  });
});

// --- deposit hold + confirmation ----------------------------------------------

test('a deposit hold mints a deposit-leg link and the view splits deposit and balance', async () => {
  const calls: CheckoutCall[] = [];
  const { agenda } = makeAgenda({ calls });
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  expect(calls).toHaveLength(1);
  const createBody: unknown = JSON.parse(must(calls[0]).body);
  expect(isRecord(createBody) && isRecord(createBody.data) ? createBody.data : {}).toMatchObject({
    amount_minor: 10_000, currency: 'EGP', leg: 'deposit',
  });
  const view = must(agenda.paymentView(appointment));
  expect(view.state).toBe('payment_pending');
  expect(view.checkoutUrl).toBe('https://pay.example.com/c/deposit-link');
  expect(view.depositMinor).toBe(10_000);
  expect(view.balanceMinor).toBe(15_000);
  expect(view.balanceCheckoutUrl).toBeNull();
  expect(view.balanceDueAtMs).toBe(slotStart);
  // The booking cannot confirm before the deposit verifies.
  expect((await agenda.confirmVerified(appointment.id)).error).toBe('payment_pending');
});

test('a verified deposit confirms the booking and mints the balance link', async () => {
  const calls: CheckoutCall[] = [];
  const { agenda } = makeAgenda({ calls });
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  expect(await payDeposit(agenda, appointment.id)).toBe('deposit_confirmed');
  expect(must(agenda.listAppointments(now, slotStart + 60 * mins)[0]).status).toBe('confirmed');
  const payment = must(agenda.paymentFor(appointment.id));
  expect(payment.state).toBe('balance_pending');
  expect(payment.depositPaidAtMs).toBe(now);
  expect(payment.balanceCheckoutUrl).toBe('https://pay.example.com/c/balance-link');
  const balanceCall = calls.find(c => c.body.includes('"leg":"balance"'));
  const balanceBody: unknown = JSON.parse(must(balanceCall).body);
  expect(isRecord(balanceBody) && isRecord(balanceBody.data) ? balanceBody.data : {}).toMatchObject({
    amount_minor: 15_000, leg: 'balance',
  });
  const view = must(agenda.paymentView(must(agenda.listAppointments(now, slotStart + 60 * mins)[0])));
  expect(view.checkoutUrl).toBe('https://pay.example.com/c/balance-link');
  expect(view.paidMinor).toBe(10_000);
  expect(view.refundDueMinor).toBe(0);
});

test('double webhooks never double-settle: replay, wrong-leg amount, second success', async () => {
  const { agenda } = makeAgenda();
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  expect(await payDeposit(agenda, appointment.id)).toBe('deposit_confirmed');
  // Same event id again: replayed, nothing changes.
  expect(await payDeposit(agenda, appointment.id)).toBe('replayed');
  // A second deposit-amount success under a fresh event id now faces the
  // balance leg: the amount no longer matches the outstanding leg.
  const again = successBody(appointment.id, 'evt_dep_2', 10_000);
  const s1 = sign(again, now);
  expect(await agenda.ingestPaymentWebhook(s1.ts, s1.sig, again)).toBe('amount_mismatch');
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('balance_pending');
  // The full price in one payment is also not the balance leg.
  const full = successBody(appointment.id, 'evt_full', 25_000);
  const s2 = sign(full, now);
  expect(await agenda.ingestPaymentWebhook(s2.ts, s2.sig, full)).toBe('amount_mismatch');
  // The balance settles exactly once.
  const balance = successBody(appointment.id, 'evt_bal', 15_000);
  const s3 = sign(balance, now);
  expect(await agenda.ingestPaymentWebhook(s3.ts, s3.sig, balance)).toBe('balance_paid');
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('paid');
  const balanceAgain = successBody(appointment.id, 'evt_bal_2', 15_000);
  const s4 = sign(balanceAgain, now);
  expect(await agenda.ingestPaymentWebhook(s4.ts, s4.sig, balanceAgain)).toBe('already_paid');
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('paid');
});

test('a failed balance payment keeps the booking confirmed and retry mints a fresh balance link', async () => {
  const calls: CheckoutCall[] = [];
  const { agenda } = makeAgenda({ calls });
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  await payDeposit(agenda, appointment.id);
  const failed = JSON.stringify({
    event_id: 'evt_bal_fail', type: 'booking.payment_failed',
    data: { booking_ref: appointment.id, provider_ref: 'prov_balance' },
  });
  const { ts, sig } = sign(failed, now);
  expect(await agenda.ingestPaymentWebhook(ts, sig, failed)).toBe('payment_failed');
  const payment = must(agenda.paymentFor(appointment.id));
  expect(payment.state).toBe('balance_pending');
  expect(payment.balanceCheckoutUrl).toBeNull();
  expect(must(agenda.listAppointments(now, slotStart + 60 * mins)[0]).status).toBe('confirmed');
  const retried = must(await agenda.retryBookingPayment(appointment.id));
  expect(retried.balanceCheckoutUrl).toBe('https://pay.example.com/c/balance-link');
  expect(calls.filter(c => c.body.includes('"leg":"balance"'))).toHaveLength(2);
});

test('balance overdue is honest: tick marks it, the paid booking is never auto-cancelled', async () => {
  const { agenda, setClock } = makeAgenda();
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  await payDeposit(agenda, appointment.id);
  // Balance is due at the appointment start by default; move past it.
  setClock(slotStart + 5 * mins);
  const summary = await agenda.tick(slotStart + 5 * mins);
  expect(summary.balancesOverdue).toBe(1);
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('balance_overdue');
  // The booking itself is untouched by the overdue balance (no owner
  // auto-cancel policy exists, so the slot never invents one).
  expect(must(agenda.listAppointments(now, slotStart + 60 * mins)[0]).status).toBe('confirmed');
  // A late balance payment still settles.
  const balance = successBody(appointment.id, 'evt_bal_late', 15_000);
  const { ts, sig } = sign(balance, slotStart + 5 * mins);
  expect(await agenda.ingestPaymentWebhook(ts, sig, balance)).toBe('balance_paid');
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('paid');
});

test('an unpaid deposit hold expires, releases the slot, and a late deposit webhook cannot resurrect it', async () => {
  const { agenda, setClock } = makeAgenda();
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  setClock(now + 16 * mins);
  await agenda.tick(now + 16 * mins);
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('expired');
  const late = successBody(appointment.id, 'evt_late', 10_000);
  const { ts, sig } = sign(late, now + 16 * mins);
  expect(await agenda.ingestPaymentWebhook(ts, sig, late)).toBe('booking_expired');
  expect(must(agenda.paymentFor(appointment.id)).state).toBe('expired');
});

// --- refunds -------------------------------------------------------------------

test('deposit-then-cancel refund math: due is the deposit, partial completion tracks the remainder', async () => {
  const { agenda } = makeAgenda();
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  await payDeposit(agenda, appointment.id);
  const cancelled = await agenda.cancelVerified(appointment.id);
  expect(cancelled.appointment).toBeDefined();
  const pending = must(agenda.paymentFor(appointment.id));
  expect(pending.state).toBe('refund_pending');
  const view = must(agenda.paymentView(must(cancelled.appointment)));
  expect(view.paidMinor).toBe(10_000);
  expect(view.refundDueMinor).toBe(10_000);
  // Over-refunding is refused; a partial completion leaves the remainder due.
  expect(agenda.completeBookingRefund(appointment.id, 10_001)).toBeUndefined();
  const partial = must(agenda.completeBookingRefund(appointment.id, 4_000));
  expect(partial.state).toBe('partially_refunded');
  expect(partial.refundedMinor).toBe(4_000);
  expect(must(agenda.paymentView(must(cancelled.appointment))).refundDueMinor).toBe(6_000);
  const done = must(agenda.completeBookingRefund(appointment.id));
  expect(done.state).toBe('refunded');
  expect(done.refundedMinor).toBe(10_000);
  expect(agenda.completeBookingRefund(appointment.id)).toBeUndefined();
});

test('cancelling a fully paid deposit booking owes the full price back', async () => {
  const { agenda } = makeAgenda();
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  await payDeposit(agenda, appointment.id);
  const balance = successBody(appointment.id, 'evt_bal', 15_000);
  const { ts, sig } = sign(balance, now);
  await agenda.ingestPaymentWebhook(ts, sig, balance);
  await agenda.cancelVerified(appointment.id);
  const view = must(agenda.paymentView(appointment));
  expect(view.state).toBe('refund_pending');
  expect(view.paidMinor).toBe(25_000);
  expect(view.refundDueMinor).toBe(25_000);
});

// --- manual marks + surfaces ---------------------------------------------------

test('owner manual marks settle each leg: deposit confirms, balance completes as paid_manual', async () => {
  const { agenda } = makeAgenda();
  configureDeposit(agenda);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  const depositMarked = must(await agenda.markBookingPaidManual(appointment.id));
  expect(depositMarked.state).toBe('balance_pending');
  expect(must(agenda.listAppointments(now, slotStart + 60 * mins)[0]).status).toBe('confirmed');
  const balanceMarked = must(await agenda.markBookingPaidManual(appointment.id));
  expect(balanceMarked.state).toBe('paid_manual');
  expect(await agenda.markBookingPaidManual(appointment.id)).toBeUndefined();
});

test('reminder copy carries the balance due and its hosted link on the existing channels', () => {
  const { text } = renderReminderText({
    serviceId: 'consult', startMs: slotStart, timeZone: 'UTC', meetingUrl: null,
    nowMs: now, locale: 'en',
    balanceDue: { amountMinor: 15_000, currency: 'EGP', checkoutUrl: 'https://pay.example.com/c/balance-link' },
  });
  expect(text).toContain('150.00 EGP');
  expect(text).toContain('https://pay.example.com/c/balance-link');
  const ar = renderReminderText({
    serviceId: 'consult', startMs: slotStart, timeZone: 'UTC', meetingUrl: null,
    nowMs: now, locale: 'ar',
    balanceDue: { amountMinor: 15_000, currency: 'EGP', checkoutUrl: null },
  });
  expect(ar.text).toContain('150.00 EGP');
  // No balance outstanding: copy is unchanged (no balance line invented).
  const plain = renderReminderText({
    serviceId: 'consult', startMs: slotStart, timeZone: 'UTC', meetingUrl: null,
    nowMs: now, locale: 'en',
  });
  expect(plain.text).not.toContain('EGP');
});

test('REST refund completion accepts a partial amount and the payments list exposes the split', async () => {
  const { agenda } = makeAgenda();
  configureDeposit(agenda);
  const app = new Hono();
  registerOwnerAgendaRoutes(app, agenda, () => true);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  });
  const appointment = must(held.appointment);
  await payDeposit(agenda, appointment.id);
  await agenda.cancelVerified(appointment.id);
  const partial = await app.request(
    `/api/agenda/appointments/${appointment.id}/payment/refund/complete`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amountMinor: 2_500 }) },
  );
  expect(partial.status).toBe(200);
  const partialBody: unknown = await partial.json();
  expect(isRecord(partialBody) && isRecord(partialBody.payment) ? partialBody.payment : {})
    .toMatchObject({ state: 'partially_refunded', refundedMinor: 2_500, depositMinor: 10_000, balanceMinor: 15_000 });
  const over = await app.request(
    `/api/agenda/appointments/${appointment.id}/payment/refund/complete`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amountMinor: 99_999 }) },
  );
  expect(over.status).toBe(409);
  const list = await app.request('/api/agenda/payments');
  const listBody: unknown = await list.json();
  const rows = isRecord(listBody) && Array.isArray(listBody.payments) ? listBody.payments : [];
  expect(rows[0]).toMatchObject({ depositMinor: 10_000, balanceMinor: 15_000, refundedMinor: 2_500 });
  const status = await app.request('/api/agenda/payments/status');
  const statusBody: unknown = await status.json();
  expect(isRecord(statusBody) && isRecord(statusBody.counts) ? statusBody.counts : {})
    .toMatchObject({ partially_refunded: 1, balance_pending: 0, balance_overdue: 0 });
});
