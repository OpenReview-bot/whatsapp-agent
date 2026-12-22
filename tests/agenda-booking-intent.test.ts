import { describe, expect, it } from 'bun:test';
import {
  bookingSelectionId, buildConfirmHoldPayload, buildServicePickerPayload, buildSlotOfferPayload,
  buildWaitlistOfferPayload, detectBookingIntent, parseBookingSelectionId,
} from '../src/agenda/booking-intent';
import { validateInteractivePayload } from '../src/domain/interactive-message';

// #461 remainder: the deterministic booking-intent lane. Detection is bounded
// phrase matching with false-positive guards — a past booking, a negation, a
// question about an existing booking, or an order/shipping mention must never
// read as a fresh booking request.

describe('detectBookingIntent', () => {
  it('detects direct Arabic and English booking requests', () => {
    expect(detectBookingIntent('عايز احجز موعد بكرة')).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('ممكن احجز استشارة؟')).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('أريد حجز موعد')).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('I want to book an appointment')).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('can I schedule an appointment for tomorrow?')).toMatchObject({ kind: 'book' });
  });

  it('detects weak appointment words only with a request signal', () => {
    expect(detectBookingIntent('عندك مواعيد متاحة الاسبوع ده؟')).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('what appointments are available this week?')).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('الموعد كان حلو اوي شكرا')).toBeNull();
  });

  it('never reads a past booking or a negation as a fresh request', () => {
    expect(detectBookingIntent('انا حجزت امبارح خلاص')).toBeNull();
    expect(detectBookingIntent('مش عايز احجز دلوقتي')).toBeNull();
    expect(detectBookingIntent('لا مش عاوز حجز')).toBeNull();
    expect(detectBookingIntent("I don't want to book anything")).toBeNull();
    expect(detectBookingIntent('I booked yesterday already')).toBeNull();
  });

  it('routes existing-booking questions to manage, cancellation and reschedule kinds', () => {
    expect(detectBookingIntent('الحجز بتاعي امتى؟')).toMatchObject({ kind: 'manage' });
    expect(detectBookingIntent('موعدي الساعة كام؟')).toMatchObject({ kind: 'manage' });
    expect(detectBookingIntent('when is my appointment?')).toMatchObject({ kind: 'manage' });
    expect(detectBookingIntent('عايز الغي الحجز')).toMatchObject({ kind: 'cancel' });
    expect(detectBookingIntent('please cancel my booking')).toMatchObject({ kind: 'cancel' });
    expect(detectBookingIntent('ممكن نأجل الموعد؟')).toMatchObject({ kind: 'reschedule' });
    expect(detectBookingIntent('I need to reschedule my appointment')).toMatchObject({ kind: 'reschedule' });
  });

  it('rejects order and shipping context for weak words', () => {
    expect(detectBookingIntent('الطلب هيوصل امتى؟ الشحن اتأخر')).toBeNull();
    expect(detectBookingIntent('when will my order be delivered?')).toBeNull();
  });

  it('matches a service hint only by exact service or provider id token', () => {
    const services = [{ serviceId: 'consult', providerId: 'p1' }, { serviceId: 'checkup', providerId: 'p2' }];
    expect(detectBookingIntent('عايز احجز consult', services)).toMatchObject({ kind: 'book', serviceId: 'consult' });
    expect(detectBookingIntent('عايز احجز كشف', services)).toMatchObject({ kind: 'book' });
    expect(detectBookingIntent('عايز احجز كشف', services)?.serviceId).toBeUndefined();
  });

  it('stays linear and safe on long adversarial input', () => {
    const hostile = 'احجز '.repeat(5000) + 'موعد '.repeat(5000);
    const started = Date.now();
    detectBookingIntent(hostile);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(detectBookingIntent('')).toBeNull();
    expect(detectBookingIntent('   ')).toBeNull();
  });
});

describe('booking selection ids', () => {
  it('round-trips every booking selection kind and rejects foreign ids', () => {
    const offerId = '123e4567-e89b-12d3-a456-426614174000';
    expect(parseBookingSelectionId(bookingSelectionId.slot(offerId, 1766307600000)))
      .toEqual({ kind: 'slot', offerId, startMs: 1766307600000 });
    expect(parseBookingSelectionId(bookingSelectionId.confirm(offerId))).toEqual({ kind: 'confirm', offerId });
    expect(parseBookingSelectionId(bookingSelectionId.release(offerId))).toEqual({ kind: 'release', offerId });
    expect(parseBookingSelectionId(bookingSelectionId.service('consult', 'p1')))
      .toEqual({ kind: 'service', serviceId: 'consult', providerId: 'p1' });
    expect(parseBookingSelectionId(bookingSelectionId.waitlist('consult', 'p1')))
      .toEqual({ kind: 'waitlist', serviceId: 'consult', providerId: 'p1' });
    expect(parseBookingSelectionId(bookingSelectionId.cancelAppointment(offerId)))
      .toEqual({ kind: 'cancel_appointment', appointmentId: offerId });
    expect(parseBookingSelectionId(bookingSelectionId.keepAppointment(offerId)))
      .toEqual({ kind: 'keep_appointment', appointmentId: offerId });
    expect(parseBookingSelectionId('sku_42')).toBeNull();
    expect(parseBookingSelectionId('bk1:not-a-uuid:123')).toBeNull();
    expect(parseBookingSelectionId('bk1:123e4567-e89b-12d3-a456-426614174000:notanumber')).toBeNull();
    expect(parseBookingSelectionId('')).toBeNull();
  });
});

const slot = (startMs: number) => ({ startMs, endMs: startMs + 30 * 60_000 });

describe('slot offer payloads', () => {
  const offerId = '123e4567-e89b-12d3-a456-426614174000';
  const monday9 = Date.parse('2026-12-21T09:00:00Z');

  it('uses reply buttons for three or fewer slots and a day-grouped list above that', () => {
    const few = buildSlotOfferPayload({ offerId, slots: [slot(monday9), slot(monday9 + 3600_000)], timeZone: 'UTC', locale: 'ar' });
    expect(few.kind).toBe('buttons');
    expect(validateInteractivePayload(few).ok).toBe(true);
    const many = buildSlotOfferPayload({
      offerId,
      slots: [0, 1, 2, 3].map(i => slot(monday9 + i * 3600_000)).concat([slot(monday9 + 86_400_000)]),
      timeZone: 'UTC', locale: 'en',
    });
    expect(many.kind).toBe('list');
    expect(validateInteractivePayload(many).ok).toBe(true);
    if (many.kind === 'list') {
      expect(many.sections.length).toBe(2);
      expect(many.sections[0]?.rows[0]?.id).toBe(bookingSelectionId.slot(offerId, monday9));
    }
  });

  it('caps the offer at ten slots and keeps every title inside Meta limits', () => {
    const payload = buildSlotOfferPayload({
      offerId, slots: Array.from({ length: 20 }, (_, i) => slot(monday9 + i * 3600_000)),
      timeZone: 'Africa/Cairo', locale: 'ar',
    });
    expect(validateInteractivePayload(payload).ok).toBe(true);
    if (payload.kind === 'list') {
      expect(payload.sections.flatMap(s => s.rows).length).toBe(10);
    }
  });

  it('builds confirm, service-picker and waitlist payloads inside Meta limits', () => {
    const confirm = buildConfirmHoldPayload({ offerId, startMs: monday9, timeZone: 'UTC', locale: 'ar', holdMinutes: 15 });
    expect(validateInteractivePayload(confirm).ok).toBe(true);
    expect(confirm.kind).toBe('buttons');
    const picker = buildServicePickerPayload({
      services: [{ serviceId: 'consult', providerId: 'p1' }, { serviceId: 'checkup', providerId: 'p2' }], locale: 'en',
    });
    expect(validateInteractivePayload(picker).ok).toBe(true);
    const waitlist = buildWaitlistOfferPayload({ serviceId: 'consult', providerId: 'p1', locale: 'ar' });
    expect(validateInteractivePayload(waitlist).ok).toBe(true);
  });
});
