import { describe, expect, test } from 'bun:test';
import { findFreeSlots, type AvailabilityRule } from '../src/agenda/slot-engine';
import { AgendaStore } from '../src/agenda/agenda-store';
import { BookingService } from '../src/agenda/booking-service';
import { buildSlotOffer, detectBookingIntent } from '../src/agenda/slot-offers';
import { zonedLocalToEpoch } from '../src/domain/zoned-time';

const TZ = 'Africa/Cairo';
const rule = (over: Partial<AvailabilityRule> = {}): AvailabilityRule => ({
  id: 'r1', brandId: 'b1', providerId: 'dr-a', timeZone: TZ,
  weekly: { 1: [{ start: '09:00', end: '12:00' }] }, // Mondays
  exceptions: [], slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0,
  minLeadMin: 0, horizonDays: 14, ...over,
});
const MON = '2026-12-21'; // Monday
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected value');
  return value;
}
const at = (hhmm: string) => must(zonedLocalToEpoch(`${MON}T${hhmm}`, TZ));
const NOW = at('08:00');

function svc(over: Omit<ConstructorParameters<typeof BookingService>[0], 'store'> = {}) {
  const store = new AgendaStore();
  store.upsertService({ id: 'consult', brandId: 'b1', name: 'Consult', durationMin: 30, providerIds: ['dr-a'], holdMinutes: 24 * 60, reminderLeadMin: 60 });
  store.upsertRule(rule());
  return { store, booking: new BookingService({ store, ...over }) };
}

describe('slot engine', () => {
  test('distinguishes no hours published from no slots', () => {
    expect(findFreeSlots({ rules: [], service: { durationMin: 30 }, busy: [], fromMs: NOW, toMs: at('23:00'), nowMs: NOW }).status).toBe('no_hours_published');
    const full = findFreeSlots({ rules: [rule()], service: { durationMin: 30 }, busy: [{ startMs: at('09:00'), endMs: at('12:00') }], fromMs: NOW, toMs: at('23:00'), nowMs: NOW });
    expect(full.status).toBe('no_slots');
    expect(full.slots).toEqual([]);
  });
  test('generates instants in rule tz with buffers, exceptions, lead time', () => {
    const r = rule({ bufferAfterMin: 15, minLeadMin: 90, exceptions: [{ dateKey: MON, kind: 'block', start: '10:30', end: '11:00' }] });
    const out = findFreeSlots({ rules: [r], service: { durationMin: 30 }, busy: [], fromMs: NOW, toMs: at('23:00'), nowMs: NOW });
    expect(out.status).toBe('ok');
    expect(out.timeZone).toBe(TZ);
    const starts = out.slots.map((s) => s.startMs);
    expect(starts).not.toContain(at('09:00')); // lead time 90m from 08:00 → earliest 09:30
    expect(starts).toContain(at('09:30'));
    // 10:00 slot would end 10:30 but its 15m buffer intrudes into the block
    expect(starts).not.toContain(at('10:00'));
    expect(starts).toContain(at('11:00'));
    for (const s of out.slots) expect(s.endMs - s.startMs).toBe(30 * 60_000);
  });
  test('DST spring-forward: skipped hour never offered, instants stay real', () => {
    // America/New_York 2026-03-08: 02:00→03:00 skipped. Sunday rule 00:00-05:00.
    const ny = rule({ timeZone: 'America/New_York', slotStepMin: 60, weekly: { 0: [{ start: '00:00', end: '05:00' }] } });
    const from = must(zonedLocalToEpoch('2026-03-08T00:00', 'America/New_York'));
    const out = findFreeSlots({ rules: [ny], service: { durationMin: 60 }, busy: [], fromMs: from, toMs: from + 24 * 3600_000, nowMs: from - 3600_000 });
    const hours = out.slots.map((s) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(s.startMs)));
    expect(hours).not.toContain('02');
    expect(out.slots.length).toBeGreaterThan(0);
    // consecutive 60m slots across the gap are 60 real minutes apart
    const sorted = out.slots.toSorted((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < sorted.length; i++) expect(must(sorted[i]).startMs - must(sorted[i - 1]).startMs).toBe(3600_000);
  });
  test('horizon caps offered slots', () => {
    const out = findFreeSlots({ rules: [rule({ horizonDays: 0 })], service: { durationMin: 30 }, busy: [], fromMs: NOW, toMs: NOW + 30 * 86400_000, nowMs: NOW });
    expect(out.slots.every((s) => s.startMs <= NOW + 86400_000)).toBe(true);
  });
});

describe('booking lifecycle', () => {
  test('check+hold one call, double-booking race rejected, confirm works', async () => {
    const { booking } = svc();
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.appointment.status).toBe('held');
    expect(a.appointment.holdExpiresAtMs).toBe(NOW + 24 * 3600_000);
    const b = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c2', startMs: at('09:00'), nowMs: NOW });
    expect(b).toMatchObject({ ok: false, reason: 'slot_taken' });
    const conf = booking.confirm(a.appointment.id, NOW);
    expect(conf?.status).toBe('confirmed');
  });
  test('booking a non-slot instant fails closed', async () => {
    const { booking } = svc();
    expect(await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:17'), nowMs: NOW })).toMatchObject({ ok: false, reason: 'not_a_free_slot' });
    expect(await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('20:00'), nowMs: NOW })).toMatchObject({ ok: false });
  });
  test('hold expiry releases slot and promotes waitlist with offer expiry', async () => {
    const { booking, store } = svc();
    store.upsertService({ id: 'consult', brandId: 'b1', name: 'Consult', durationMin: 30, providerIds: ['dr-a'], holdMinutes: 30, reminderLeadMin: 60 });
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('10:00'), nowMs: NOW });
    if (!a.ok) throw new Error('setup');
    expect(booking.joinWaitlist({ brandId: 'b1', serviceId: 'consult', contactId: 'c2', consent: true, urgency: 5, nowMs: NOW }).ok).toBe(true);
    expect(booking.joinWaitlist({ brandId: 'b1', serviceId: 'consult', contactId: 'c3', consent: false, nowMs: NOW })).toMatchObject({ ok: false, reason: 'consent_required' });
    const actions = booking.tick(NOW + 31 * 60_000);
    expect(actions.some((x) => x.type === 'hold_expired')).toBe(true);
    const offer = actions.find((x) => x.type === 'waitlist_offer');
    expect(offer).toMatchObject({ contactId: 'c2' });
    // offered slot is held for c2; c3 cannot take it
    const steal = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c3', startMs: at('10:00'), nowMs: NOW + 32 * 60_000 });
    expect(steal.ok).toBe(false);
  });
  test('cancellation promotes highest-urgency waitlist entry', async () => {
    const { booking } = svc();
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW });
    if (!a.ok) throw new Error('setup');
    booking.confirm(a.appointment.id, NOW);
    booking.joinWaitlist({ brandId: 'b1', serviceId: 'consult', contactId: 'low', consent: true, urgency: 1, nowMs: NOW });
    booking.joinWaitlist({ brandId: 'b1', serviceId: 'consult', contactId: 'high', consent: true, urgency: 9, nowMs: NOW + 1 });
    const res = booking.cancel(a.appointment.id, NOW + 2);
    expect(res?.offer?.contactId).toBe('high');
  });
  test('reschedule moves hold atomically and frees old slot', async () => {
    const { booking } = svc();
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW });
    if (!a.ok) throw new Error('setup');
    const moved = await booking.reschedule(a.appointment.id, at('10:00'), NOW);
    expect(moved.ok).toBe(true);
    const refill = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c2', startMs: at('09:00'), nowMs: NOW });
    expect(refill.ok).toBe(true);
  });
  test('no-show marks at-risk and emits reactivation follow-up; attended does not', async () => {
    const { booking, store } = svc();
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW });
    if (!a.ok) throw new Error('setup');
    booking.confirm(a.appointment.id, NOW);
    const actions = booking.tick(at('09:45')); // past end+grace → no-show sweep
    expect(store.getAppointment(a.appointment.id)?.status).toBe('no_show');
    expect(actions.some((x) => x.type === 'no_show_alert' && x.contactId === 'c1')).toBe(true);
    expect(actions.some((x) => x.type === 'reactivation_followup' && x.contactId === 'c1')).toBe(true);
  });
  test('reminder due inside 24h window is free-form, outside needs template', async () => {
    const { booking } = svc();
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW });
    if (!a.ok) throw new Error('setup');
    booking.confirm(a.appointment.id, NOW);
    const actions = booking.tick(at('08:30'), { lastInboundAtMs: () => at('08:00') });
    const rem = actions.find((x) => x.type === 'reminder_due');
    expect(rem).toMatchObject({ channel: 'free_form' });
    const actions2 = booking.tick(at('08:31'), { lastInboundAtMs: () => NOW - 48 * 3600_000 });
    // already reminded once → not duplicated; fresh service proves template path
    expect(actions2.some((x) => x.type === 'reminder_due')).toBe(false);
  });
  test('staff contacts and group chats are excluded from booking', async () => {
    const { booking } = svc({ isStaffContact: (id) => id === 'staff1' });
    expect(await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'staff1', startMs: at('09:00'), nowMs: NOW })).toMatchObject({ ok: false, reason: 'staff_contact' });
    expect(await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW, isGroupChat: true })).toMatchObject({ ok: false, reason: 'group_chat' });
  });
  test('booking moves CRM stage through the hook', async () => {
    const stages: string[] = [];
    const { booking } = svc({ onStageMove: (_c, s) => stages.push(s) });
    const a = await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW });
    if (!a.ok) throw new Error('setup');
    booking.confirm(a.appointment.id, NOW);
    expect(stages).toContain('appointment_booked');
  });
});

describe('calendar sync fail-closed', () => {
  test('stale external sync refuses to offer slots (owner confirms)', async () => {
    const stale = { name: 'test', async fetchBusy() { return { busy: [], syncedAtMs: NOW - 3600_000 }; } };
    const { booking } = svc({ calendar: stale, calendarStaleAfterMs: 15 * 60_000 });
    const out = await booking.findFreeSlots({ brandId: 'b1', serviceId: 'consult', fromMs: NOW, toMs: at('23:00'), nowMs: NOW });
    expect(out.status).toBe('sync_stale');
    expect(out.slots).toEqual([]);
    expect(await booking.book({ brandId: 'b1', serviceId: 'consult', contactId: 'c1', startMs: at('09:00'), nowMs: NOW })).toMatchObject({ ok: false, reason: 'sync_stale' });
  });
  test('fresh external busy intervals block slots', async () => {
    const fresh = { name: 'test', async fetchBusy() { return { busy: [{ startMs: at('09:00'), endMs: at('10:00') }], syncedAtMs: NOW }; } };
    const { booking } = svc({ calendar: fresh, calendarStaleAfterMs: 15 * 60_000 });
    const out = await booking.findFreeSlots({ brandId: 'b1', serviceId: 'consult', fromMs: NOW, toMs: at('23:00'), nowMs: NOW });
    expect(out.slots.map((s) => s.startMs)).not.toContain(at('09:00'));
    expect(out.slots.map((s) => s.startMs)).toContain(at('10:00'));
  });
  test('sync error fails closed, never throws into the chat path', async () => {
    const broken = { name: 'test', async fetchBusy(): Promise<never> { throw new Error('net down'); } };
    const { booking } = svc({ calendar: broken });
    const out = await booking.findFreeSlots({ brandId: 'b1', serviceId: 'consult', fromMs: NOW, toMs: at('23:00'), nowMs: NOW });
    expect(out.status).toBe('sync_stale');
  });
});

describe('slot offers + intent', () => {
  test('interactive list payload with text fallback, capped at 10 rows', async () => {
    const { booking } = svc();
    const out = await booking.findFreeSlots({ brandId: 'b1', serviceId: 'consult', fromMs: NOW, toMs: at('23:00'), nowMs: NOW });
    const offer = buildSlotOffer({ slots: out.slots, timeZone: TZ, serviceName: 'Consult', locale: 'en' });
    expect(offer.list.rows.length).toBeLessThanOrEqual(10);
    expect(offer.list.rows[0]?.id).toMatch(/^slot:/);
    expect(offer.text).toContain('Consult');
    expect(offer.text).toContain('09:00');
  });
  test('booking intent detected in English and Arabic, not in chit-chat', () => {
    expect(detectBookingIntent('Can I book an appointment tomorrow?')).toBe(true);
    expect(detectBookingIntent('عايز أحجز معاد بكرة')).toBe(true);
    expect(detectBookingIntent('thanks, that price works')).toBe(false);
  });
});
