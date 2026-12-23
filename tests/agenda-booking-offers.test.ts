import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { bookingSelectionId } from '../src/domain/booking-lane';
import { MemoryStore } from '../src/domain/memory-store';

// #461 remainder: in-chat booking offers. An offer only ever carries slots
// the verified slot search returned; a tap claims the offer atomically, the
// hold re-verifies availability, and a second claim on the same offer or a
// slot taken in between can never double-book.

const MIN = 60_000;
const NOW = Date.parse('2026-12-21T08:00:00Z'); // Monday
const KNOWN = '201111222333@s.whatsapp.net';
const SCHEDULE = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 1: [{ start: '09:00', end: '11:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minLeadMin: 0, horizonDays: 7,
};

function fixture(nowRef = { value: NOW }) {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => nowRef.value);
  agenda.configure(SCHEDULE);
  return { db, agenda, nowRef };
}

describe('booking offers on OwnerAgenda', () => {
  it('offers only verified slots and holds then confirms through the agenda paths', async () => {
    const { agenda } = fixture();
    const offered = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    expect(offered.status).toBe('offered');
    if (offered.status !== 'offered') return;
    expect(offered.slots.length).toBeGreaterThan(0);
    expect(offered.slots[0]?.startMs).toBe(NOW + 60 * MIN);
    const live = agenda.liveBookingOffer(KNOWN);
    expect(live?.id).toBe(offered.offerId);
    expect(live?.state).toBe('offered');

    const claimed = await agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 60 * MIN });
    expect(claimed.status).toBe('held');
    if (claimed.status !== 'held') return;
    expect(agenda.getAppointment(claimed.appointmentId)?.status).toBe('held');

    const confirmed = await agenda.confirmBookingHold({ offerId: offered.offerId, chatId: KNOWN });
    expect(confirmed.status).toBe('confirmed');
    expect(agenda.getAppointment(claimed.appointmentId)?.status).toBe('confirmed');
    expect(agenda.liveBookingOffer(KNOWN)).toBeUndefined();
    expect(agenda.nextAppointmentForChat(KNOWN)?.appointmentId).toBe(claimed.appointmentId);
  });

  it('a second claim on the same offer loses the race and books nothing twice', async () => {
    const { agenda } = fixture();
    const offered = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    if (offered.status !== 'offered') throw new Error('expected offer');
    const [first, second] = await Promise.all([
      agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 60 * MIN }),
      agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 90 * MIN }),
    ]);
    const held = [first, second].filter(r => r.status === 'held');
    expect(held.length).toBe(1);
    expect([first, second].some(r => r.status === 'stale')).toBe(true);
    expect(agenda.listAppointments(NOW, NOW + 7 * 86_400_000).filter(a => a.status === 'held').length).toBe(1);
  });

  it('a slot taken between offer and tap re-verifies and refuses the claim', async () => {
    const { agenda } = fixture();
    const offered = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    if (offered.status !== 'offered') throw new Error('expected offer');
    // Someone else takes the slot through the ordinary hold path first.
    const taken = agenda.hold({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: NOW + 60 * MIN });
    expect(taken).toBeDefined();
    const claimed = await agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 60 * MIN });
    expect(claimed.status).toBe('slot_taken');
    expect(agenda.liveBookingOffer(KNOWN)).toBeUndefined();
  });

  it('releasing a hold cancels the reservation and frees the slot', async () => {
    const { agenda } = fixture();
    const offered = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    if (offered.status !== 'offered') throw new Error('expected offer');
    const claimed = await agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 60 * MIN });
    if (claimed.status !== 'held') throw new Error('expected hold');
    const released = await agenda.releaseBookingHold({ offerId: offered.offerId, chatId: KNOWN });
    expect(released.status).toBe('released');
    expect(agenda.getAppointment(claimed.appointmentId)?.status).toBe('cancelled');
    const again = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    expect(again.status).toBe('offered');
    if (again.status === 'offered') expect(again.slots[0]?.startMs).toBe(NOW + 60 * MIN);
  });

  it('a new offer supersedes the previous live offer for the chat', async () => {
    const { agenda } = fixture();
    const first = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    const second = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    if (first.status !== 'offered' || second.status !== 'offered') throw new Error('expected offers');
    expect(agenda.liveBookingOffer(KNOWN)?.id).toBe(second.offerId);
    const staleClaim = await agenda.claimBookingSlot({ offerId: first.offerId, chatId: KNOWN, startMs: NOW + 60 * MIN });
    expect(staleClaim.status).toBe('stale');
  });

  it('expired offers lapse on tick and can no longer be claimed', async () => {
    const { agenda, nowRef } = fixture();
    const offered = await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    if (offered.status !== 'offered') throw new Error('expected offer');
    nowRef.value = NOW + 3 * 60 * MIN;
    const summary = await agenda.tick(nowRef.value);
    expect(summary.bookingOffersLapsed).toBe(1);
    const claimed = await agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 60 * MIN });
    expect(claimed.status).toBe('stale');
  });

  it('reports no_slots and no_hours honestly instead of inventing availability', async () => {
    const { agenda } = fixture();
    expect((await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'nope', providerId: 'p1' })).status).toBe('no_hours');
    agenda.configure({ ...SCHEDULE, weekly: { 2: [{ start: '09:00', end: '09:30' }] } });
    // Tuesday has one slot, already taken by a confirmed booking.
    const held = agenda.hold({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: Date.parse('2026-12-22T09:00:00Z') });
    expect(held).toBeDefined();
    if (held) agenda.confirm(held.id);
    expect((await agenda.offerBookingSlots({ chatId: KNOWN, serviceId: 'consult', providerId: 'p1' })).status).toBe('no_slots');
  });

  it('reschedule offers move the existing appointment instead of double-booking', async () => {
    const { agenda } = fixture();
    const held = agenda.hold({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: NOW + 60 * MIN });
    if (!held) throw new Error('expected hold');
    agenda.confirm(held.id);
    const offered = await agenda.offerBookingSlots({
      chatId: KNOWN, serviceId: 'consult', providerId: 'p1', mode: 'reschedule', appointmentId: held.id,
    });
    if (offered.status !== 'offered') throw new Error('expected offer');
    expect(offered.slots.some(s => s.startMs === NOW + 60 * MIN)).toBe(false);
    const moved = await agenda.claimBookingSlot({ offerId: offered.offerId, chatId: KNOWN, startMs: NOW + 90 * MIN });
    expect(moved.status).toBe('rescheduled');
    expect(agenda.getAppointment(held.id)?.startMs).toBe(NOW + 90 * MIN);
    expect(agenda.getAppointment(held.id)?.status).toBe('confirmed');
  });

  it('owner routes list offers and create an owner-sent offer', async () => {
    const { agenda } = fixture();
    const app = new Hono();
    const sent: unknown[] = [];
    agenda.setBookingOfferDelivery(async (chatId, payload) => { sent.push({ chatId, payload }); return true; });
    registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner');
    const post = (route: string, body: unknown, method = 'POST') =>
      app.request(route, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: 'fixture-owner' } });
    const created = await post('/api/agenda/booking-offers', { chatId: KNOWN, serviceId: 'consult', providerId: 'p1' });
    expect(created.status).toBe(201);
    expect(sent.length).toBe(1);
    const list = await post('/api/agenda/booking-offers', undefined, 'GET');
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.offers.length).toBe(1);
    expect(body.offers[0].state).toBe('offered');
    expect(agenda.status().counts.bookingOffersLive).toBe(1);
  });

  it('a booking tap persists with an inbound job carrying its selection for recovery', () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    try {
      const selection = {
        status: 'matched' as const, tapKind: 'button_reply' as const,
        selectedId: bookingSelectionId.slot('123e4567-e89b-12d3-a456-426614174000', NOW + 60 * MIN),
        selectedTitle: 'الاثنين 09:00', promptMessageId: 'wamid.P1', promptIntentId: 'intent-1',
      };
      const persisted = memory.saveInboundMessageWithJob({
        id: 'wamid.TAP9', chatId: KNOWN, sender: KNOWN, text: selection.selectedTitle,
        timestamp: NOW, isFromMe: false, type: 'text', replyToId: 'wamid.P1',
        interactiveSelection: selection,
      }, { createJob: true });
      expect(persisted.created).toBe(true);
      expect(persisted.job?.payload.interactiveSelection).toEqual(selection);
      expect(persisted.message?.interactiveSelection).toEqual(selection);
    } finally {
      memory.close();
    }
  });
});
