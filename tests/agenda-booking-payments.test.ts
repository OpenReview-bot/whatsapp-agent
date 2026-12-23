import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { isRecord } from '../src/domain/sqlite-values';
import {
  parseBookingPaymentConfig, parseServicePaymentTerms,
} from '../src/agenda/booking-payments';

// #461 remainder (named in #676 exclusions: "Payments/deposits: no payment
// surface exists for bookings today"). Owner-configured payment slot for
// bookings: off by default, a generic HTTPS hosted-checkout provider slot
// (env-name config, SSRF-guarded create call, no card data ever touches
// this repo), a signed confirmation webhook (X-WA HMAC + freshness +
// event-id replay protection), payment_pending holds that confirm only on
// a verified payment, expiry that releases the slot, and an honest-manual
// refund state. RED-first.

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
const paidSchedule = { ...baseSchedule, payment: { amountMinor: 25_000, currency: 'EGP' } };

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected fixture value');
  return value;
}

interface CheckoutCall { url: string; headers: Record<string, string>; body: string }

function checkoutSender(calls: CheckoutCall[], reply: (call: CheckoutCall) => { status: number; json?: unknown }) {
  return async (req: { url: string; headers: Record<string, string>; body?: string | Uint8Array }) => {
    const call: CheckoutCall = { url: req.url, headers: req.headers, body: (typeof req.body === 'string' ? req.body : req.body ? new TextDecoder().decode(req.body) : '') };
    calls.push(call);
    const out = reply(call);
    const text = out.json === undefined ? '' : JSON.stringify(out.json);
    return {
      status: out.status, headers: new Headers(),
      body: text ? (async function* () { yield new TextEncoder().encode(text); })() : null,
    };
  };
}

const okSender = (calls: CheckoutCall[]) => checkoutSender(calls, () => ({
  status: 201, json: { checkout_url: 'https://pay.example.com/c/abc123', provider_ref: 'prov_1' },
}));

function makeAgenda(opts: { at?: number; sender?: ReturnType<typeof okSender>; envMap?: Record<string, string | undefined> } = {}) {
  const db = new Database(':memory:');
  let clock = opts.at ?? now;
  const agenda = new OwnerAgenda(db, 'brand1', chatId => chatId === known, () => clock, {
    env: opts.envMap ?? env,
    paymentSender: opts.sender,
    paymentLookup: async () => ['93.184.216.34'],
  });
  return { db, agenda, setClock: (ms: number) => { clock = ms; } };
}

function configurePaid(agenda: OwnerAgenda): void {
  expect(agenda.configure(paidSchedule)).toBe(true);
  const saved = agenda.configureBookingPayments({
    checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
  });
  expect(saved.ok).toBe(true);
}

function sign(body: string, atMs: number, secret = webhookSecret): { ts: string; sig: string } {
  const ts = String(Math.floor(atMs / 1000));
  return { ts, sig: `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` };
}

function successBody(reservationId: string, eventId = 'evt_1', amountMinor = 25_000, currency = 'EGP'): string {
  return JSON.stringify({
    event_id: eventId, type: 'booking.payment_succeeded',
    data: { booking_ref: reservationId, provider_ref: 'prov_1', amount_minor: amountMinor, currency },
  });
}

// --- config + terms validation ------------------------------------------------

test('payment config parses env names only and refuses malformed shapes whole', () => {
  expect(parseBookingPaymentConfig(null).ok).toBe(true);
  expect(parseBookingPaymentConfig({
    checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
  }).ok).toBe(true);
  // A raw URL or secret value is not an env name: refused, never stored.
  expect(parseBookingPaymentConfig({
    checkoutEndpointEnv: 'https://pay.example.com', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
  }).ok).toBe(false);
  expect(parseBookingPaymentConfig({
    checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: apiSecret, webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
  }).ok).toBe(false);
  expect(parseBookingPaymentConfig({ checkoutEndpointEnv: 'PAY_CHECKOUT_URL' }).ok).toBe(false);
  expect(parseBookingPaymentConfig({
    checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET',
    webhookSecretEnv: 'PAY_WEBHOOK_SECRET', extra: true,
  }).ok).toBe(false);
});

test('service payment terms validate amount and currency at save', () => {
  expect(parseServicePaymentTerms(undefined).ok).toBe(true);
  expect(parseServicePaymentTerms(null)).toEqual({ ok: true, value: null });
  expect(parseServicePaymentTerms({ amountMinor: 100, currency: 'EGP' }).ok).toBe(true);
  expect(parseServicePaymentTerms({ amountMinor: 0, currency: 'EGP' }).ok).toBe(false);
  expect(parseServicePaymentTerms({ amountMinor: -5, currency: 'EGP' }).ok).toBe(false);
  expect(parseServicePaymentTerms({ amountMinor: 10.5, currency: 'EGP' }).ok).toBe(false);
  expect(parseServicePaymentTerms({ amountMinor: 100, currency: 'egp' }).ok).toBe(false);
  expect(parseServicePaymentTerms({ amountMinor: 100, currency: 'XXX' }).ok).toBe(false);
  // Zero-decimal currencies cannot express minor units in this slot.
  expect(parseServicePaymentTerms({ amountMinor: 100, currency: 'JPY' }).ok).toBe(false);
  expect(parseServicePaymentTerms({ amountMinor: 100, currency: 'EGP', deposit: true }).ok).toBe(false);
});

test('a schedule with invalid payment terms is refused whole; valid terms round-trip', () => {
  const { agenda } = makeAgenda();
  expect(agenda.configure({ ...baseSchedule, payment: { amountMinor: 100, currency: 'JPY' } })).toBe(false);
  expect(agenda.configure(paidSchedule)).toBe(true);
  expect(must(agenda.listSchedules()[0]).payment).toEqual({ amountMinor: 25_000, currency: 'EGP', deposit: null });
  // Pre-payment stored configs (no payment key) still parse as off.
  expect(agenda.configure(baseSchedule)).toBe(true);
  expect(must(agenda.listSchedules()[0]).payment).toBeNull();
});

// --- off by default ------------------------------------------------------------

test('payments are off by default: holds confirm exactly as before, no payment row', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]) });
  expect(agenda.configure(baseSchedule)).toBe(true);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  expect(agenda.paymentFor(held.id)).toBeUndefined();
  const confirmed = await agenda.confirmVerified(held.id);
  expect(confirmed.appointment?.status).toBe('confirmed');
});

test('terms without a resolved provider slot still gate confirm, honestly unconfigured', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]), envMap: {} });
  expect(agenda.configure(paidSchedule)).toBe(true);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const payment = must(agenda.paymentFor(held.id));
  expect(payment.state).toBe('pending');
  expect(payment.checkoutUrl).toBeNull();
  expect(payment.lastError).toBe('payment_unconfigured');
  const confirmed = await agenda.confirmVerified(held.id);
  expect(confirmed.error).toBe('payment_pending');
});

// --- hold → checkout link -------------------------------------------------------

test('a paid-service hold creates a signed checkout link and blocks confirm until paid', async () => {
  const calls: CheckoutCall[] = [];
  const { agenda } = makeAgenda({ sender: okSender(calls) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const payment = must(agenda.paymentFor(held.id));
  expect(payment.state).toBe('pending');
  expect(payment.checkoutUrl).toBe('https://pay.example.com/c/abc123');
  expect(payment.amountMinor).toBe(25_000);
  expect(payment.currency).toBe('EGP');
  // The create call is signed with the API secret over the exact body.
  expect(calls.length).toBe(1);
  const call = must(calls[0]);
  const ts = must(call.headers['X-WA-Timestamp']);
  const expected = `sha256=${createHmac('sha256', apiSecret).update(`${ts}.${call.body}`).digest('hex')}`;
  expect(call.headers['X-WA-Signature-256']).toBe(expected);
  const sent: unknown = JSON.parse(call.body);
  const sentData = isRecord(sent) && isRecord(sent.data) ? sent.data : {};
  expect(sentData.booking_ref).toBe(held.id);
  expect(sentData.amount_minor).toBe(25_000);
  // No card data anywhere in the outbound body.
  expect(call.body.toLowerCase()).not.toContain('card');
  const confirmed = await agenda.confirmVerified(held.id);
  expect(confirmed.error).toBe('payment_pending');
  expect(agenda.listAppointments(now, slotStart + 60 * mins)[0]?.status).toBe('held');
});

test('checkout creation fails closed: SSRF-blocked endpoint and bad provider replies mint no link', async () => {
  const calls: CheckoutCall[] = [];
  const envMap: Record<string, string | undefined> = { ...env };
  const { agenda } = makeAgenda({ sender: okSender(calls), envMap });
  configurePaid(agenda);
  // A metadata endpoint is refused at save when the env already resolves…
  envMap.PAY_CHECKOUT_URL = 'https://169.254.169.254/latest/meta-data';
  const saveRefused = agenda.configureBookingPayments({
    checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
  });
  expect(saveRefused.ok).toBe(false);
  expect(saveRefused.reason).toBe('checkout_endpoint_invalid');
  // …and if the env turns hostile after save, minting still fails closed.
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const blocked = must(agenda.paymentFor(held.id));
  expect(blocked.checkoutUrl).toBeNull();
  expect(blocked.lastError).toBe('ssrf_blocked');
  expect(calls.length).toBe(0);

  const bad = makeAgenda({ sender: checkoutSender([], () => ({ status: 200, json: { checkout_url: 'http://insecure.example.com/x' } })) });
  configurePaid(bad.agenda);
  const held2 = must((await bad.agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const refused = must(bad.agenda.paymentFor(held2.id));
  expect(refused.checkoutUrl).toBeNull();
  expect(refused.lastError).toBe('checkout_url_refused');
});

// --- webhook confirmation --------------------------------------------------------

test('a verified payment webhook confirms the booking exactly once', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const body = successBody(held.id);
  const { ts, sig } = sign(body, now);
  const outcome = await agenda.ingestPaymentWebhook(ts, sig, body);
  expect(outcome).toBe('confirmed');
  expect(must(agenda.paymentFor(held.id)).state).toBe('paid');
  expect(agenda.listAppointments(now, slotStart + 60 * mins)[0]?.status).toBe('confirmed');
  // Replay of the same event id: recorded, no second transition.
  expect(await agenda.ingestPaymentWebhook(ts, sig, body)).toBe('replayed');
  // A second distinct success event: idempotent already-paid, still one booking.
  const body2 = successBody(held.id, 'evt_2');
  const s2 = sign(body2, now);
  expect(await agenda.ingestPaymentWebhook(s2.ts, s2.sig, body2)).toBe('already_paid');
  expect(agenda.listAppointments(now, slotStart + 60 * mins).length).toBe(1);
});

test('forged, stale, mismatched, and unknown webhooks change nothing', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const body = successBody(held.id);
  const forged = sign(body, now, 'wrong-secret');
  expect(await agenda.ingestPaymentWebhook(forged.ts, forged.sig, body)).toBe('invalid_signature');
  const stale = sign(body, now - 10 * mins);
  expect(await agenda.ingestPaymentWebhook(stale.ts, stale.sig, body)).toBe('invalid_signature');
  const short = successBody(held.id, 'evt_short', 100);
  const ss = sign(short, now);
  expect(await agenda.ingestPaymentWebhook(ss.ts, ss.sig, short)).toBe('amount_mismatch');
  const wrongCcy = successBody(held.id, 'evt_ccy', 25_000, 'USD');
  const sc = sign(wrongCcy, now);
  expect(await agenda.ingestPaymentWebhook(sc.ts, sc.sig, wrongCcy)).toBe('amount_mismatch');
  const unknown = successBody('no-such-booking', 'evt_unknown');
  const su = sign(unknown, now);
  expect(await agenda.ingestPaymentWebhook(su.ts, su.sig, unknown)).toBe('unknown_booking');
  expect(must(agenda.paymentFor(held.id)).state).toBe('pending');
  expect(agenda.listAppointments(now, slotStart + 60 * mins)[0]?.status).toBe('held');
});

test('a failed-payment webhook marks the payment failed and a retry mints a fresh link', async () => {
  const calls: CheckoutCall[] = [];
  const { agenda } = makeAgenda({ sender: okSender(calls) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const body = JSON.stringify({
    event_id: 'evt_fail', type: 'booking.payment_failed',
    data: { booking_ref: held.id, provider_ref: 'prov_1' },
  });
  const { ts, sig } = sign(body, now);
  expect(await agenda.ingestPaymentWebhook(ts, sig, body)).toBe('payment_failed');
  expect(must(agenda.paymentFor(held.id)).state).toBe('failed');
  const retried = must(await agenda.retryBookingPayment(held.id));
  expect(retried.state).toBe('pending');
  expect(retried.checkoutUrl).toBe('https://pay.example.com/c/abc123');
  expect(calls.length).toBe(2);
});

// --- expiry, refund, manual ------------------------------------------------------

test('an unpaid hold expires, the payment expires with it, and the slot frees', async () => {
  const { agenda, setClock } = makeAgenda({ sender: okSender([]) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  setClock(now + 16 * mins); // past the 15-minute hold
  const summary = await agenda.tick(now + 16 * mins);
  expect(summary.holdsExpired).toBe(1);
  expect(must(agenda.paymentFor(held.id)).state).toBe('expired');
  const slots = await agenda.slotsVerified('consult', 'p1', slotStart, slotStart + 30 * mins);
  expect(slots.slots.some(s => s.startMs === slotStart)).toBe(true);
  // A late webhook for the expired booking cannot resurrect it.
  const body = successBody(held.id, 'evt_late');
  const { ts, sig } = sign(body, now + 16 * mins);
  expect(await agenda.ingestPaymentWebhook(ts, sig, body)).toBe('booking_expired');
  expect(agenda.listAppointments(now, slotStart + 60 * mins).length).toBe(0);
});

test('cancelling a paid booking lands in honest-manual refund_pending until the owner completes it', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const body = successBody(held.id);
  const { ts, sig } = sign(body, now);
  await agenda.ingestPaymentWebhook(ts, sig, body);
  const cancelled = await agenda.cancelVerified(held.id);
  expect(cancelled.appointment?.status).toBe('cancelled');
  expect(must(agenda.paymentFor(held.id)).state).toBe('refund_pending');
  const done = must(agenda.completeBookingRefund(held.id));
  expect(done.state).toBe('refunded');
  // Completing twice is refused: the state machine is forward-only.
  expect(agenda.completeBookingRefund(held.id)).toBeUndefined();
});

test('the owner can mark a payment paid manually (cash) and the booking confirms', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]) });
  configurePaid(agenda);
  const held = must((await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart,
  })).appointment);
  const marked = must(await agenda.markBookingPaidManual(held.id));
  expect(marked.state).toBe('paid_manual');
  expect(agenda.listAppointments(now, slotStart + 60 * mins)[0]?.status).toBe('confirmed');
});

// --- REST + webhook routes ---------------------------------------------------------

test('REST surfaces: owner config, hold carries the payment view, webhook route confirms', async () => {
  const { agenda } = makeAgenda({ sender: okSender([]) });
  const app = new Hono();
  registerOwnerAgendaRoutes(app, agenda, () => true);
  const put = await app.request('/api/agenda/payments/config', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
    }),
  });
  expect(put.status).toBe(200);
  expect(agenda.configure(paidSchedule)).toBe(true);
  const holdRes = await app.request('/api/agenda/hold', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serviceId: 'consult', providerId: 'p1', contactId: known, startMs: slotStart }),
  });
  expect(holdRes.status).toBe(201);
  const holdJson: unknown = await holdRes.json();
  const holdAppointment = isRecord(holdJson) && isRecord(holdJson.appointment) ? holdJson.appointment : {};
  const holdPayment = isRecord(holdJson) && isRecord(holdJson.payment) ? holdJson.payment : {};
  const appointmentId = typeof holdAppointment.id === 'string' ? holdAppointment.id : '';
  expect(appointmentId).not.toBe('');
  expect(holdPayment.state).toBe('payment_pending');
  expect(holdPayment.checkoutUrl).toBe('https://pay.example.com/c/abc123');
  // Confirm over REST refuses while unpaid, naming the reason.
  const confirmRes = await app.request(`/api/agenda/appointments/${appointmentId}/confirm`, { method: 'POST' });
  expect(confirmRes.status).toBe(409);
  const confirmJson: unknown = await confirmRes.json();
  expect(isRecord(confirmJson) ? confirmJson.error : undefined).toBe('payment_pending');
  // Forged webhook over the public route: 401, nothing changes.
  const body = successBody(appointmentId);
  const forged = sign(body, now, 'wrong-secret');
  const forgedRes = await app.request('/api/webhooks/booking-payment', {
    method: 'POST',
    headers: { 'x-wa-timestamp': forged.ts, 'x-wa-signature-256': forged.sig },
    body,
  });
  expect(forgedRes.status).toBe(401);
  // Genuine webhook confirms.
  const genuine = sign(body, now);
  const okRes = await app.request('/api/webhooks/booking-payment', {
    method: 'POST',
    headers: { 'x-wa-timestamp': genuine.ts, 'x-wa-signature-256': genuine.sig },
    body,
  });
  expect(okRes.status).toBe(200);
  expect(agenda.listAppointments(now, slotStart + 60 * mins)[0]?.status).toBe('confirmed');
});
