import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getConnInfo } from 'hono/bun';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isRecord } from '../domain/sqlite-values';
import { DAY, DIRECT_CHAT, id, int, keys } from './agenda-guards';
import { OAuthAcquisitionError } from './oauth-acquisition';
import type { OwnerAgenda, VerifiedResult } from './owner-agenda';
import type { PublicBooking } from './public-booking';
import { FixedWindowLimiter } from './reminder-optouts';
import type { AgendaReservation } from './reservations';

/**
 * HTTP routes for the owner agenda (split out of owner-agenda.ts for #270): the owner-gated
 * /api/agenda surface, the booking-payment and SMS webhooks, and the public unsubscribe pages.
 */

function verifiedResponse(result: VerifiedResult, okStatus: 200 | 201):
  { body: { appointment: AgendaReservation } | { error: string }; status: 200 | 201 | 409 | 503 } {
  if (result.appointment) return { body: { appointment: result.appointment }, status: okStatus };
  if (result.error === 'calendar_unverified') return { body: { error: 'calendar_unverified' }, status: 503 };
  if (result.error === 'payment_pending') return { body: { error: 'payment_pending' }, status: 409 };
  return { body: { error: 'Appointment unavailable' }, status: 409 };
}

export function registerOwnerAgendaRoutes(app: Hono, agenda: OwnerAgenda, isOwner: (c: Context) => boolean,
  publicBooking?: PublicBooking): void {
  app.use('/api/agenda/*', async (c, next) => {
    if (!isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    c.header('Cache-Control', 'no-store');
    await next();
    return undefined;
  });
  app.use('/api/agenda/*', bodyLimit({ maxSize: 24_000 }));
  app.put('/api/agenda/schedule', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return agenda.configure(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid agenda schedule' }, 400);
  });
  app.get('/api/agenda/schedules', (c) => c.json({ schedules: agenda.listSchedules() }));
  app.put('/api/agenda/calendar', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return agenda.configureCalendar(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid calendar binding' }, 400);
  });
  app.get('/api/agenda/calendar', (c) => {
    const providerId = c.req.query('providerId') ?? '';
    if (!id(providerId)) return c.json({ error: 'Invalid provider' }, 400);
    return c.json({ binding: agenda.calendarBinding(providerId) });
  });
  app.delete('/api/agenda/calendar', (c) => {
    const providerId = c.req.query('providerId') ?? '';
    if (!id(providerId)) return c.json({ error: 'Invalid provider' }, 400);
    return agenda.removeCalendar(providerId) ? c.json({ removed: true }) : c.json({ error: 'No calendar binding' }, 404);
  });
  app.get('/api/agenda/status', (c) => c.json(agenda.status()));
  app.get('/api/agenda/message-settings', (c) => c.json({ settings: agenda.messageSettings() }));
  app.put('/api/agenda/message-settings', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const result = agenda.setMessageSettings(body);
    return result.saved
      ? c.json({ saved: true, settings: agenda.messageSettings() })
      : c.json({ error: 'Agenda message settings refused', errors: result.errors }, 400);
  });
  app.get('/api/agenda/consent-aliases', (c) => c.json({ aliases: agenda.consentAliases() }));
  app.post('/api/agenda/consent-aliases/revoke', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['jid']) || typeof body.jid !== 'string' ||
        !/^[0-9]{5,20}@s\.whatsapp\.net$/.test(body.jid)) {
      return c.json({ error: 'A direct phone chat id is required' }, 400);
    }
    return c.json({ revoked: agenda.revokeConsentAlias(body.jid) });
  });
  app.get('/api/agenda/calendar/health', async (c) => c.json({ health: await agenda.bindingHealthAll() }));
  // OAuth acquisition (#461 remainder): owner-only via the /api/agenda/*
  // gate above. Responses carry no-store; the refresh token is returned
  // exactly once by /complete and is never persisted or logged.
  app.post('/api/agenda/calendar/oauth/start', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['providerId', 'redirectUri']) || !id(body.providerId) ||
        typeof body.redirectUri !== 'string') {
      return c.json({ error: 'Invalid OAuth acquisition request' }, 400);
    }
    try {
      return c.json(agenda.startOAuthAcquisition(body.providerId, body.redirectUri));
    } catch (err) {
      if (err instanceof OAuthAcquisitionError && err.code === 'missing_credentials') {
        return c.json({ error: 'oauth_not_configured' }, 409);
      }
      return c.json({ error: 'oauth_acquisition_refused' }, 400);
    }
  });
  app.post('/api/agenda/calendar/oauth/complete', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['state', 'code', 'error']) || typeof body.state !== 'string' ||
        (body.code !== undefined && typeof body.code !== 'string') ||
        (body.error !== undefined && typeof body.error !== 'string')) {
      return c.json({ error: 'oauth_acquisition_refused' }, 400);
    }
    try {
      const result = await agenda.completeOAuthAcquisition({
        state: body.state,
        ...(body.code === undefined ? {} : { code: body.code }),
        ...(body.error === undefined ? {} : { error: body.error }),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof OAuthAcquisitionError &&
          (err.code === 'exchange_failed' || err.code === 'no_refresh_token' || err.code === 'missing_credentials')) {
        return c.json({ error: 'oauth_exchange_failed' }, 503);
      }
      return c.json({ error: 'oauth_acquisition_refused' }, 400);
    }
  });
  app.post('/api/agenda/slots', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'fromMs', 'toMs']) ||
        !id(body.serviceId) || !id(body.providerId) || !int(body.fromMs, DAY, Date.UTC(9998, 0, 1)) ||
        !int(body.toMs, DAY, Date.UTC(9998, 0, 1))) return c.json({ error: 'Invalid slot search' }, 400);
    return c.json(await agenda.slotsVerified(body.serviceId, body.providerId, body.fromMs, body.toMs));
  });
  app.post('/api/agenda/hold', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'contactId', 'startMs']) ||
        !id(body.serviceId) || !id(body.providerId) || typeof body.contactId !== 'string' ||
        !int(body.startMs, DAY, Date.UTC(9998, 0, 1))) return c.json({ error: 'Invalid reservation request' }, 400);
    const held = await agenda.holdVerified({
      serviceId: body.serviceId, providerId: body.providerId, contactId: body.contactId, startMs: body.startMs
    });
    const result = verifiedResponse(held, 201);
    if (!held.appointment) return c.json(result.body, result.status);
    // A priced hold carries its payment view (state + hosted checkout
    // link) so the booking surface can hand the link to the customer.
    const payment = agenda.paymentView(held.appointment);
    return c.json(payment ? { appointment: held.appointment, payment } : result.body, result.status);
  });
  app.get('/api/agenda/appointments', (c) => {
    const fromMs = Number(c.req.query('fromMs'));
    const toMs = Number(c.req.query('toMs'));
    if (!int(fromMs, 0, Date.UTC(9998, 0, 1)) || !int(toMs, 0, Date.UTC(9998, 0, 1)) || toMs < fromMs) {
      return c.json({ error: 'Invalid appointment range' }, 400);
    }
    return c.json({
      appointments: agenda.listAppointments(fromMs, toMs).map(appointment =>
        Object.assign({}, appointment, { payment: agenda.paymentView(appointment) })),
    });
  });
  app.post('/api/agenda/appointments/:id/confirm', async (c) => {
    const result = verifiedResponse(await agenda.confirmVerified(c.req.param('id')), 200);
    return c.json(result.body, result.status);
  });
  app.post('/api/agenda/appointments/:id/cancel', async (c) => {
    const result = verifiedResponse(await agenda.cancelVerified(c.req.param('id')), 200);
    return c.json(result.body, result.status);
  });
  app.post('/api/agenda/appointments/:id/reschedule', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['startMs']) || !int(body.startMs, DAY, Date.UTC(9998, 0, 1))) {
      return c.json({ error: 'Invalid reschedule request' }, 400);
    }
    const result = verifiedResponse(await agenda.rescheduleVerified(c.req.param('id'), body.startMs), 200);
    return c.json(result.body, result.status);
  });
  app.post('/api/agenda/appointments/:id/outcome', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['outcome']) ||
        (body.outcome !== 'attended' && body.outcome !== 'no_show')) {
      return c.json({ error: 'Invalid outcome request' }, 400);
    }
    const appointment = agenda.outcome(c.req.param('id'), body.outcome);
    return appointment ? c.json({ appointment }) : c.json({ error: 'Appointment unavailable' }, 409);
  });
  app.post('/api/agenda/waitlist', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'contactId', 'earliestMs', 'latestMs', 'urgency', 'consent']) ||
        !id(body.serviceId) || !id(body.providerId) || typeof body.contactId !== 'string' ||
        !int(body.earliestMs, 0, Date.UTC(9998, 0, 1)) || !int(body.latestMs, 0, Date.UTC(9998, 0, 1)) ||
        (body.urgency !== undefined && !int(body.urgency, 0, 3))) {
      return c.json({ error: 'Invalid waitlist request' }, 400);
    }
    const entry = agenda.joinWaitlist({
      serviceId: body.serviceId, providerId: body.providerId, contactId: body.contactId,
      earliestMs: body.earliestMs, latestMs: body.latestMs, urgency: body.urgency, consent: body.consent,
    });
    if (!entry) return c.json({ error: 'Waitlist join refused' }, 409);
    await agenda.promote();
    return c.json({ entry: agenda.listWaitlist().find(e => e.id === entry.id) ?? entry }, 201);
  });
  app.get('/api/agenda/waitlist', (c) => c.json({
    entries: agenda.listWaitlist().map(entry => {
      const delivery = agenda.outboundForEntry(entry.id);
      return Object.assign({}, entry, {
        deliveryState: delivery?.state ?? null,
        deliveryRoute: delivery?.route ?? null,
        holdReason: delivery?.holdReason ?? null,
      });
    }),
  }));
  app.post('/api/agenda/waitlist/:id/leave', (c) =>
    agenda.leaveWaitlist(c.req.param('id')) ? c.json({ left: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409));
  // Email/SMS reminder channels (#461): owner-only via the gate above.
  // Transport config carries env-var names only; delivery rows are the audit.
  app.put('/api/agenda/reminders/transports', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const result = agenda.configureReminderTransportsDetailed(body);
    return result.ok
      ? c.json({ saved: true })
      : c.json({ error: 'Invalid reminder transports', reason: result.reason ?? 'invalid_transports' }, 400);
  });
  app.get('/api/agenda/reminders/status', (c) => c.json(agenda.reminderStatus()));
  app.get('/api/agenda/reminders/deliveries', (c) => c.json({ deliveries: agenda.listReminderDeliveries() }));
  app.put('/api/agenda/reminders/contacts', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['contactId', 'email', 'smsPhone', 'locale']) ||
        typeof body.contactId !== 'string' ||
        (body.email !== null && typeof body.email !== 'string') ||
        (body.smsPhone !== null && typeof body.smsPhone !== 'string') ||
        (body.locale !== null && body.locale !== 'ar' && body.locale !== 'en')) {
      return c.json({ error: 'Invalid reminder contact' }, 400);
    }
    const saved = agenda.setReminderContact(body.contactId, {
      email: body.email, smsPhone: body.smsPhone, locale: body.locale,
    });
    return saved ? c.json({ saved: true }) : c.json({ error: 'Reminder contact refused' }, 409);
  });
  app.get('/api/agenda/reminders/contacts', (c) => {
    const contactId = c.req.query('contactId') ?? '';
    if (!DIRECT_CHAT.test(contactId)) return c.json({ error: 'Invalid contact' }, 400);
    return c.json({ contact: agenda.reminderContact(contactId) });
  });
  app.post('/api/agenda/reminders/suppressions', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['channel', 'address', 'reason']) ||
        (body.channel !== 'email' && body.channel !== 'sms') ||
        typeof body.address !== 'string' ||
        (body.reason !== undefined && typeof body.reason !== 'string')) {
      return c.json({ error: 'Invalid suppression' }, 400);
    }
    const saved = agenda.suppressReminderAddress(body.channel, body.address, body.reason);
    return saved ? c.json({ suppressed: true }, 201) : c.json({ error: 'Suppression refused' }, 409);
  });
  app.get('/api/agenda/reminders/suppressions', (c) =>
    c.json({ suppressions: agenda.listReminderSuppressions() }));
  app.get('/api/agenda/reminders/optout-events', (c) =>
    c.json({ events: agenda.listOptoutEvents() }));
  app.delete('/api/agenda/reminders/suppressions', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['channel', 'address']) ||
        (body.channel !== 'email' && body.channel !== 'sms') || typeof body.address !== 'string') {
      return c.json({ error: 'Invalid suppression' }, 400);
    }
    return agenda.unsuppressReminderAddress(body.channel, body.address)
      ? c.json({ removed: true }) : c.json({ error: 'No suppression' }, 404);
  });
  app.post('/api/agenda/reminders/test', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['channel', 'address']) ||
        (body.channel !== 'email' && body.channel !== 'sms' && body.channel !== 'whatsapp') ||
        typeof body.address !== 'string') {
      return c.json({ error: 'Invalid test request' }, 400);
    }
    // WhatsApp test-sends go to the owner's configured number only; the
    // agenda refuses any other address (test_send_owner_only).
    return c.json(await agenda.testReminder(body.channel, body.address));
  });
  // Booking payments (#461 remainder): owner-only via the gate above.
  // Config carries env-var names only; payment rows are the audit.
  app.put('/api/agenda/payments/config', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const result = agenda.configureBookingPayments(body);
    return result.ok
      ? c.json({ saved: true })
      : c.json({ error: 'Invalid payment config', reason: result.reason ?? 'invalid_payment_config' }, 400);
  });
  app.get('/api/agenda/payments/status', (c) => c.json(agenda.paymentStatus()));
  app.get('/api/agenda/payments', (c) => c.json({ payments: agenda.listPayments() }));
  app.post('/api/agenda/appointments/:id/payment/retry', async (c) => {
    const payment = await agenda.retryBookingPayment(c.req.param('id'));
    return payment ? c.json({ payment }) : c.json({ error: 'Payment retry refused' }, 409);
  });
  app.post('/api/agenda/appointments/:id/payment/mark-paid', async (c) => {
    const payment = await agenda.markBookingPaidManual(c.req.param('id'));
    return payment ? c.json({ payment }) : c.json({ error: 'Payment mark refused' }, 409);
  });
  app.post('/api/agenda/appointments/:id/payment/refund', (c) => {
    const payment = agenda.requestBookingRefund(c.req.param('id'));
    return payment ? c.json({ payment }) : c.json({ error: 'Refund request refused' }, 409);
  });
  app.post('/api/agenda/appointments/:id/payment/refund/complete', async (c) => {
    // Optional partial amount (#461 remainder): absent completes
    // everything still due; a malformed body refuses whole.
    const body: unknown = await c.req.json().catch(() => ({}));
    if (!isRecord(body) || !keys(body, ['amountMinor']) ||
        (body.amountMinor !== undefined &&
          (typeof body.amountMinor !== 'number' || !Number.isSafeInteger(body.amountMinor)))) {
      return c.json({ error: 'Invalid refund amount' }, 400);
    }
    const payment = agenda.completeBookingRefund(c.req.param('id'), body.amountMinor);
    return payment ? c.json({ payment }) : c.json({ error: 'Refund completion refused' }, 409);
  });
  registerReminderOptoutRoutes(app, agenda);
  registerBookingPaymentRoutes(app, agenda);
  app.get('/api/agenda/booking-offers', (c) => c.json({ offers: agenda.listBookingOffers() }));
  app.post('/api/agenda/booking-offers', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['chatId', 'serviceId', 'providerId', 'locale']) ||
        typeof body.chatId !== 'string' || !/^\d{5,20}@s\.whatsapp\.net$/.test(body.chatId) ||
        !id(body.serviceId) || !id(body.providerId) ||
        (body.locale !== undefined && body.locale !== 'ar' && body.locale !== 'en')) {
      return c.json({ error: 'Invalid booking offer request' }, 400);
    }
    const result = await agenda.sendBookingOffer({
      chatId: body.chatId, serviceId: body.serviceId, providerId: body.providerId,
      locale: body.locale === 'en' ? 'en' : 'ar',
    });
    return 'offer' in result
      ? c.json({ offer: result.offer, delivered: result.delivered }, 201)
      : c.json({ error: `Booking offer refused: ${result.error}` }, 409);
  });
  if (publicBooking) registerPublicBookingOwnerRoutes(app, publicBooking);
}

// --- booking payment webhook (#461 remainder) -------------------------------
// Public by design and outside the /api/agenda owner gate: the provider
// proves itself with the shared X-WA HMAC scheme. Body-bounded before
// parsing (FL-072), rate-limited per peer, replay-protected by event
// id; every refusal fails closed with no state change.

const PAYMENT_WEBHOOK_BODY_CAP = 16_384;

export function registerBookingPaymentRoutes(app: Hono, agenda: OwnerAgenda): void {
  const peerLimiter = new FixedWindowLimiter(120, 60_000);
  const globalLimiter = new FixedWindowLimiter(600, 60_000);

  app.post('/api/webhooks/booking-payment', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!agenda.paymentWebhookConfigured()) {
      return c.json({ error: 'payment_webhook_unconfigured' }, 503);
    }
    const peer = optoutPeer(c);
    const now = Date.now();
    for (const limiter of [peerLimiter, globalLimiter]) {
      const verdict = limiter.allow(limiter === peerLimiter ? peer : 'global', now);
      if (!verdict.ok) {
        c.header('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
        return c.json({ error: 'rate_limited' }, 429);
      }
    }
    let rawBody: string;
    try {
      rawBody = await readRequestBodyTextWithCap(c.req.raw, PAYMENT_WEBHOOK_BODY_CAP);
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'payload_too_large' }, 413);
      throw err;
    }
    const outcome = await agenda.ingestPaymentWebhook(
      c.req.header('x-wa-timestamp'), c.req.header('x-wa-signature-256'), rawBody);
    if (outcome === 'invalid_signature') return c.json({ error: 'invalid_signature' }, 401);
    if (outcome === 'malformed_payload') return c.json({ error: 'malformed_payload' }, 400);
    if (outcome === 'unconfigured') return c.json({ error: 'payment_webhook_unconfigured' }, 503);
    // Domain outcomes (confirmed, replayed, amount_mismatch, …) are
    // acknowledged: the provider has nothing to fix by resending, and
    // the event id is already recorded against replay.
    return c.json({ ok: true, outcome });
  });
}

// --- inbound opt-out surfaces (#461 remainder) --------------------------------
// Public by design and outside the /api/agenda owner gate: the SMS
// webhook proves itself with the shared X-WA HMAC scheme, the
// unsubscribe link with its signed token. Both are body-bounded before
// parsing (FL-072) and rate-limited per peer; every refusal fails closed
// with no state change and no oracle detail.

const SMS_INBOUND_BODY_CAP = 16_384;

function optoutPeer(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
}

function unsubscribePage(c: Context, body: { title: string; lines: string[]; form?: string }): Response {
  const ar = (c.req.header('accept-language') ?? '').toLowerCase().includes('ar');
  const html = `<!doctype html><html lang="${ar ? 'ar' : 'en'}" dir="${ar ? 'rtl' : 'ltr'}">` +
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(body.title)}</title></head><body>` +
    `<h1>${escapeHtml(body.title)}</h1>` +
    body.lines.map(line => `<p>${escapeHtml(line)}</p>`).join('') +
    (body.form ?? '') +
    `</body></html>`;
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  return c.html(html);
}

export function registerReminderOptoutRoutes(app: Hono, agenda: OwnerAgenda): void {
  const smsLimiter = new FixedWindowLimiter(120, 60_000);
  const smsGlobalLimiter = new FixedWindowLimiter(600, 60_000);
  const unsubscribeLimiter = new FixedWindowLimiter(30, 60_000);

  app.post('/api/webhooks/sms-inbound', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!agenda.smsInboundConfigured()) {
      return c.json({ error: 'sms_inbound_unconfigured' }, 503);
    }
    const peer = optoutPeer(c);
    const now = Date.now();
    for (const limiter of [smsLimiter, smsGlobalLimiter]) {
      const verdict = limiter.allow(limiter === smsLimiter ? peer : 'global', now);
      if (!verdict.ok) {
        c.header('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
        return c.json({ error: 'rate_limited' }, 429);
      }
    }
    let rawBody: string;
    try {
      rawBody = await readRequestBodyTextWithCap(c.req.raw, SMS_INBOUND_BODY_CAP);
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'payload_too_large' }, 413);
      throw err;
    }
    if (!agenda.verifySmsInbound(c.req.header('x-wa-timestamp'), c.req.header('x-wa-signature-256'), rawBody)) {
      return c.json({ error: 'invalid_signature' }, 401);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'malformed_payload' }, 400);
    }
    const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : parsed;
    if (!isRecord(data) || typeof data.from !== 'string' || data.from.length > 64 ||
        typeof data.text !== 'string' || data.text.length > 1024 ||
        (data.id !== undefined && (typeof data.id !== 'string' || data.id.length > 128))) {
      return c.json({ error: 'malformed_payload' }, 400);
    }
    const result = agenda.ingestSmsOptout({
      from: data.from, text: data.text,
      providerMessageId: typeof data.id === 'string' ? data.id : null,
    });
    // An unparseable sender is acknowledged, not retried forever: no
    // state changed, and the provider has nothing to fix by resending.
    return c.json({ ok: true, outcome: result.outcome === 'invalid_address' ? 'ignored' : result.outcome });
  });

  app.get('/unsubscribe/:token', (c) => {
    const peek = agenda.peekUnsubscribeToken(c.req.param('token'));
    const ar = (c.req.header('accept-language') ?? '').toLowerCase().includes('ar');
    if (!peek) {
      return unsubscribePage(c, {
        title: ar ? 'رابط غير صالح' : 'Invalid link',
        lines: [ar ? 'الرابط ده مش صالح أو منتهي.' : 'This link is not valid.'],
      });
    }
    // GET never mutates: mail scanners prefetch links, so the state
    // change waits for the explicit POST below.
    if (peek.suppressed) {
      return unsubscribePage(c, {
        title: ar ? 'تم إيقاف التذكيرات' : 'Reminders are off',
        lines: [ar
          ? `تذكيرات ${peek.address} متوقفة بالفعل.`
          : `Reminders for ${peek.address} are already off.`],
        form: `<form method="post" action="/unsubscribe/${escapeHtml(c.req.param('token'))}/resubscribe">` +
          `<button type="submit">${ar ? 'إعادة التفعيل' : 'Turn reminders back on'}</button></form>`,
      });
    }
    return unsubscribePage(c, {
      title: ar ? 'إيقاف تذكيرات المواعيد' : 'Stop appointment reminders',
      lines: [ar
        ? `هنوقف تذكيرات المواعيد عن ${peek.address}.`
        : `We will stop appointment reminders to ${peek.address}.`],
      form: `<form method="post" action="/unsubscribe/${escapeHtml(c.req.param('token'))}">` +
        `<button type="submit">${ar ? 'إيقاف التذكيرات' : 'Stop reminders'}</button></form>`,
    });
  });

  const applyToken = (action: 'unsubscribe' | 'resubscribe') => (c: Context) => {
    const verdict = unsubscribeLimiter.allow(optoutPeer(c), Date.now());
    if (!verdict.ok) {
      c.header('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
      return c.json({ error: 'rate_limited' }, 429);
    }
    const token = c.req.param('token') ?? '';
    const result = agenda.applyUnsubscribeToken(token, action);
    const ar = (c.req.header('accept-language') ?? '').toLowerCase().includes('ar');
    if (!result.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'invalid_token' }, 400);
    }
    if (action === 'unsubscribe') {
      return unsubscribePage(c, {
        title: ar ? 'تم إيقاف التذكيرات' : 'Reminders stopped',
        lines: [ar
          ? `مش هنبعت تذكيرات مواعيد تاني إلى ${result.address}.`
          : `We will not send appointment reminders to ${result.address} again.`],
        form: `<form method="post" action="/unsubscribe/${escapeHtml(token)}/resubscribe">` +
          `<button type="submit">${ar ? 'تراجع — إعادة التفعيل' : 'Undo — turn reminders back on'}</button></form>`,
      });
    }
    return unsubscribePage(c, {
      title: ar ? 'تمت إعادة التفعيل' : 'Reminders are back on',
      lines: [ar
        ? `تذكيرات المواعيد إلى ${result.address} شغالة تاني.`
        : `Appointment reminders to ${result.address} are on again.`],
    });
  };
  app.post('/unsubscribe/:token', applyToken('unsubscribe'));
  app.post('/unsubscribe/:token/resubscribe', applyToken('resubscribe'));
}

/** Owner configuration for public booking pages (#461); same owner gate. */
function registerPublicBookingOwnerRoutes(app: Hono, booking: PublicBooking): void {
  app.put('/api/agenda/public-pages', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return booking.configurePage(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid public booking page' }, 400);
  });
  app.get('/api/agenda/public-pages', (c) => c.json({ pages: booking.listPages() }));
  app.delete('/api/agenda/public-pages/:slug', (c) =>
    booking.removePage(c.req.param('slug')) ? c.json({ removed: true }) : c.json({ error: 'No public booking page' }, 404));
  app.get('/api/agenda/public-bookings', (c) => c.json({ bookings: booking.ownerBookings() }));
  app.post('/api/agenda/public-bookings/:id/revoke-token', (c) =>
    booking.revokeToken(c.req.param('id')) ? c.json({ revoked: true }) : c.json({ error: 'Public booking unavailable' }, 404));
  app.get('/api/agenda/public-waitlist', (c) => c.json({ entries: booking.ownerWaitlist() }));
  app.post('/api/agenda/public-waitlist/:id/leave', async (c) =>
    await booking.ownerRemoveWaitlist(c.req.param('id')) ? c.json({ left: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409));
  app.post('/api/agenda/public-waitlist/:id/urgency', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['urgency']) || !int(body.urgency, 0, 3)) {
      return c.json({ error: 'Invalid urgency request' }, 400);
    }
    return booking.ownerSetWaitlistUrgency(c.req.param('id'), body.urgency)
      ? c.json({ saved: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409);
  });
  app.post('/api/agenda/public-waitlist/:id/revoke-token', (c) =>
    booking.revokeWaitlistToken(c.req.param('id')) ? c.json({ revoked: true }) : c.json({ error: 'Waitlist entry unavailable' }, 404));
}
