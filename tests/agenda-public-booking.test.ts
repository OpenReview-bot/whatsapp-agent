import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { PublicBooking } from '../src/agenda/public-booking';
import { registerPublicBookingRoutes } from '../src/agenda/public-booking-routes';
import { AGENDA_BINDING, AGENDA_SCHEDULE, FakeCalendar, fakeCalendarFactory } from './helpers/agenda-fakes';

// #461 remainder: public booking page. Monday 2026-12-21 08:00 UTC; the
// fixture schedule publishes Mondays 09:00-12:00 UTC, 30m slots, +10m buffer.
const T0 = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const SLOT = T0 + 60 * MIN; // 09:00
const KNOWN = '201111222333@s.whatsapp.net';

function harness(options: { calendar?: boolean } = {}) {
  let now = T0;
  const db = new Database(':memory:');
  const calendar = new FakeCalendar(() => now);
  const agenda = new OwnerAgenda(db, 'brand-a', id => id === KNOWN, () => now, {
    calendarFactory: fakeCalendarFactory(calendar),
  });
  agenda.configure(AGENDA_SCHEDULE);
  if (options.calendar) {
    process.env.WA_TEST_CALENDAR_TOKEN = 'fixture';
    agenda.configureCalendar({ ...AGENDA_BINDING, meetingEnabled: true });
  }
  const booking = new PublicBooking(db, 'brand-a', agenda, () => now);
  const app = new Hono();
  registerPublicBookingRoutes(app, booking);
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner', booking);
  const call = (route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('content-type', 'application/json');
    return app.request(route, { ...init, headers });
  };
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    call(route, { method: 'POST', body: JSON.stringify(body), headers });
  const owner = (route: string, body: unknown, method = 'PUT') =>
    call(route, { method, body: JSON.stringify(body), headers: { authorization: 'fixture-owner' } });
  return {
    db, agenda, booking, calendar, call, post, owner,
    setNow: (ms: number) => { now = ms; },
    getNow: () => now,
  };
}

const PAGE = { slug: 'consult', serviceId: 'consult', providerId: 'p1', title: 'Consultation', enabled: true };
const BOOKER = { name: 'Sara Nour', phone: '+201012345678', consent: true };

test('public booking is off by default and unknown or disabled slugs answer one generic 404', async () => {
  const h = harness();
  expect((await h.call('/api/public/booking/consult')).status).toBe(404);
  expect(h.booking.configurePage({ ...PAGE, enabled: false })).toBe(true);
  const disabled = await h.call('/api/public/booking/consult');
  expect(disabled.status).toBe(404);
  expect(await disabled.json()).toEqual({ error: 'Not found' });
  expect(h.booking.configurePage(PAGE)).toBe(true);
  const live = await h.call('/api/public/booking/consult');
  expect(live.status).toBe(200);
  const body = await live.json();
  expect(body.page).toMatchObject({ slug: 'consult', title: 'Consultation', durationMin: 30, timeZone: 'UTC' });
  expect(JSON.stringify(body)).not.toContain('p1');
});

test('slug validation refuses reserved, malformed and cross-schedule pages', async () => {
  const h = harness();
  for (const slug of ['api', 'book', 'start', 'lp', 'manage', 'A', 'a', '-x', 'x-', 'x_y', 'x'.repeat(64), 'x y']) {
    expect(h.booking.configurePage({ ...PAGE, slug })).toBe(false);
  }
  expect(h.booking.configurePage({ ...PAGE, serviceId: 'missing' })).toBe(false);
  expect(h.booking.configurePage({ ...PAGE, title: '' })).toBe(false);
  expect(h.booking.configurePage({ ...PAGE, title: 'x'.repeat(121) })).toBe(false);
  expect(h.booking.configurePage({ ...PAGE, extra: 1 })).toBe(false);
  expect(h.booking.configurePage(PAGE)).toBe(true);
  expect(h.booking.configurePage({ ...PAGE, slug: 'consult-2' })).toBe(true);
  expect(h.booking.listPages().map(p => p.slug)).toEqual(['consult', 'consult-2']);
});

test('slots come from the verified path and a stale calendar fails closed with no slots', async () => {
  const h = harness({ calendar: true });
  h.booking.configurePage(PAGE);
  const ok = await h.call(`/api/public/booking/consult/slots?fromMs=${T0}&toMs=${T0 + 4 * 60 * MIN}`);
  expect(ok.status).toBe(200);
  const okBody = await ok.json();
  expect(okBody.slots.map((s: { startMs: number }) => s.startMs)).toContain(SLOT);
  expect(okBody.slots[0]).not.toHaveProperty('providerId');
  h.calendar.staleRead = true;
  h.setNow(T0 + 31_000); // past the 30s listing-cache freshness window
  const stale = await h.call(`/api/public/booking/consult/slots?fromMs=${T0}&toMs=${T0 + 4 * 60 * MIN}`);
  expect(stale.status).toBe(503);
  expect(await stale.json()).toEqual({ error: 'temporarily_unavailable' });
  const hold = await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT });
  expect(hold.status).toBe(503);
  expect(await hold.json()).toEqual({ error: 'temporarily_unavailable' });
});

test('hold then confirm books end to end and the confirmation carries the Meet link', async () => {
  const h = harness({ calendar: true });
  h.booking.configurePage(PAGE);
  const held = await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT });
  expect(held.status).toBe(201);
  const holdBody = await held.json();
  expect(holdBody.expiresAtMs).toBe(T0 + 10 * MIN);
  expect(typeof holdBody.token).toBe('string');
  expect(JSON.stringify(holdBody)).not.toContain(BOOKER.phone);
  const confirmed = await h.post('/api/public/booking/confirm', { token: holdBody.token });
  expect(confirmed.status).toBe(200);
  const view = (await confirmed.json()).booking;
  expect(view).toMatchObject({ status: 'confirmed', startMs: SLOT, endMs: SLOT + 30 * MIN, timeZone: 'UTC' });
  expect(view.meetingUrl).toBe('https://meet.google.com/fake-link');
  expect(view.name).toBe('Sara Nour');
  expect(view.contactMasked).not.toContain('12345678');
  expect(view.managePath).toBe(`/book/manage/${holdBody.token}`);
  // The slot is gone for the next visitor.
  const slots = await (await h.call(`/api/public/booking/consult/slots?fromMs=${T0}&toMs=${T0 + 4 * 60 * MIN}`)).json();
  expect(slots.slots.map((s: { startMs: number }) => s.startMs)).not.toContain(SLOT);
});

test('double-book race: two holds for one slot, exactly one confirms', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const [a, b] = await Promise.all([
    h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT }, { 'x-forwarded-for': '10.0.0.1' }),
    h.post('/api/public/booking/consult/hold', { name: 'Omar Adel', email: 'omar@example.com', consent: true, startMs: SLOT }, { 'x-forwarded-for': '10.0.0.2' }),
  ]);
  const statuses = [a.status, b.status].toSorted((x, y) => x - y);
  expect(statuses).toEqual([201, 409]);
  const winner = a.status === 201 ? await a.json() : await b.json();
  const loser = a.status === 201 ? await b.json() : await a.json();
  expect(loser).toEqual({ error: 'unavailable' });
  expect((await h.post('/api/public/booking/confirm', { token: winner.token })).status).toBe(200);
  const confirmed = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).filter(x => x.status === 'confirmed');
  expect(confirmed).toHaveLength(1);
  expect(confirmed[0]?.contactId.startsWith('pub:')).toBe(true);
});

test('an expired hold frees the slot and its token can no longer confirm', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const held = await (await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT })).json();
  h.setNow(T0 + 11 * MIN);
  expect((await h.post('/api/public/booking/confirm', { token: held.token })).status).toBe(409);
  const again = await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT });
  expect(again.status).toBe(201);
});

test('manage token: view, reschedule and cancel round-trip; tampered tokens fail closed', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const held = await (await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT })).json();
  await h.post('/api/public/booking/confirm', { token: held.token });
  const view = await h.call(`/api/public/booking/manage/${held.token}`);
  expect(view.status).toBe(200);
  expect((await view.json()).booking).toMatchObject({ status: 'confirmed', startMs: SLOT, canCancel: true, canReschedule: true });

  const moved = await h.post(`/api/public/booking/manage/${held.token}/reschedule`, { startMs: SLOT + 60 * MIN });
  expect(moved.status).toBe(200);
  expect((await moved.json()).booking.startMs).toBe(SLOT + 60 * MIN);

  const tampered = held.token.slice(0, -2) + (held.token.endsWith('aa') ? 'bb' : 'aa');
  expect((await h.call(`/api/public/booking/manage/${tampered}`)).status).toBe(404);
  expect((await h.post(`/api/public/booking/manage/${tampered}/cancel`, {})).status).toBe(404);
  const payloadSwap = held.token.replace(/^pb1\.[^.]+\./, 'pb1.eyJhIjoiZm9yZ2VkIn0.');
  expect((await h.call(`/api/public/booking/manage/${payloadSwap}`)).status).toBe(404);
  expect((await h.call('/api/public/booking/manage/garbage')).status).toBe(404);
  expect((await h.call(`/api/public/booking/manage/${'x'.repeat(600)}`)).status).toBe(404);

  const cancelled = await h.post(`/api/public/booking/manage/${held.token}/cancel`, {});
  expect(cancelled.status).toBe(200);
  expect((await cancelled.json()).booking.status).toBe('cancelled');
  expect((await h.post(`/api/public/booking/manage/${held.token}/cancel`, {})).status).toBe(409);
  // Freed slot is bookable again.
  expect((await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT + 60 * MIN })).status).toBe(201);
});

test('owner token revocation kills the manage link without touching the booking', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const held = await (await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT })).json();
  await h.post('/api/public/booking/confirm', { token: held.token });
  const bookings = await (await h.owner('/api/agenda/public-bookings', undefined, 'GET')).json();
  expect(bookings.bookings).toHaveLength(1);
  expect(bookings.bookings[0]).toMatchObject({ name: 'Sara Nour', phone: BOOKER.phone, slug: 'consult' });
  const id = bookings.bookings[0].appointmentId;
  expect((await h.owner(`/api/agenda/public-bookings/${id}/revoke-token`, {}, 'POST')).status).toBe(200);
  expect((await h.call(`/api/public/booking/manage/${held.token}`)).status).toBe(404);
  expect(h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN)[0]?.status).toBe('confirmed');
});

test('abuse controls: consent literal, honeypot, body cap, rate limit and per-contact cap', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  expect((await h.post('/api/public/booking/consult/hold', { name: 'A B', phone: BOOKER.phone, startMs: SLOT })).status).toBe(400);
  expect((await h.post('/api/public/booking/consult/hold', { ...BOOKER, consent: 'yes', startMs: SLOT })).status).toBe(400);
  expect((await h.post('/api/public/booking/consult/hold', { ...BOOKER, website: 'http://spam.example', startMs: SLOT })).status).toBe(400);
  expect((await h.post('/api/public/booking/consult/hold', { ...BOOKER, name: 'x'.repeat(200), startMs: SLOT })).status).toBe(400);
  expect((await h.post('/api/public/booking/consult/hold', { name: 'A B', consent: true, startMs: SLOT })).status).toBe(400);
  expect((await h.post('/api/public/booking/consult/hold', { name: 'A B', email: 'not-an-email', consent: true, startMs: SLOT })).status).toBe(400);
  const big = await h.call('/api/public/booking/consult/hold', {
    method: 'POST', body: JSON.stringify({ ...BOOKER, startMs: SLOT, pad: 'x'.repeat(9000) }),
  });
  expect(big.status).toBe(413);
  // Rate limit: 5 holds per peer per 10 minutes; the 6th is refused.
  let limited = 0;
  for (let i = 0; i < 7; i++) {
    const res = await h.post('/api/public/booking/consult/hold',
      { name: `Person ${i}`, email: `p${i}@example.com`, consent: true, startMs: SLOT + i * 30 * MIN },
      { 'x-forwarded-for': '10.9.9.9' });
    if (res.status === 429) limited++;
  }
  expect(limited).toBeGreaterThan(0);
});

test('per-contact active cap stops one booker hoarding slots; errors never echo PII', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  // 60m spacing clears the fixture's 10m after-buffer between bookings.
  for (const offset of [0, 60, 120]) {
    const res = await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT + offset * MIN },
      { 'x-forwarded-for': `10.1.1.${offset}` });
    expect(res.status).toBe(201);
    await h.post('/api/public/booking/confirm', { token: (await res.json()).token });
  }
  const fourth = await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT + 150 * MIN },
    { 'x-forwarded-for': '10.1.1.99' });
  expect(fourth.status).toBe(409);
  const text = await fourth.text();
  expect(text).not.toContain('Sara');
  expect(text).not.toContain('12345678');
  expect(JSON.parse(text)).toEqual({ error: 'unavailable' });
});

test('disabling the page stops new holds and reschedules but honors existing manage rights', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const held = await (await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT })).json();
  h.booking.configurePage({ ...PAGE, enabled: false });
  expect((await h.post('/api/public/booking/confirm', { token: held.token })).status).toBe(200);
  expect((await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT + 30 * MIN })).status).toBe(404);
  expect((await h.post(`/api/public/booking/manage/${held.token}/reschedule`, { startMs: SLOT + 30 * MIN })).status).toBe(409);
  expect((await h.post(`/api/public/booking/manage/${held.token}/cancel`, {})).status).toBe(200);
});

test('public bookings never move deals, never join the waitlist, and stay brand-pinned', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const held = await (await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT })).json();
  await h.post('/api/public/booking/confirm', { token: held.token });
  const [appointment] = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN);
  expect(appointment?.contactId.startsWith('pub:')).toBe(true);
  expect(h.agenda.listWaitlist()).toHaveLength(0);
  const foreign = new PublicBooking(h.db, 'brand-b', new OwnerAgenda(h.db, 'brand-b', () => true, () => T0), () => T0);
  expect(foreign.publicPage('consult')).toBeNull();
  expect(foreign.view(held.token)).toBeNull();
  // Owner REST parity: pages are owner-only.
  expect((await h.call('/api/agenda/public-pages')).status).toBe(403);
  expect((await h.owner('/api/agenda/public-pages', PAGE)).status).toBe(200);
  const listed = await (await h.owner('/api/agenda/public-pages', undefined, 'GET')).json();
  expect(listed.pages[0]).toMatchObject({ slug: 'consult', enabled: true, path: '/book/consult' });
  expect((await h.owner('/api/agenda/public-pages/consult', undefined, 'DELETE')).status).toBe(200);
  expect((await h.call('/api/public/booking/consult')).status).toBe(404);
});

test('reschedule onto a taken slot refuses and keeps the original booking', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const a = await (await h.post('/api/public/booking/consult/hold', { ...BOOKER, startMs: SLOT })).json();
  await h.post('/api/public/booking/confirm', { token: a.token });
  const b = await (await h.post('/api/public/booking/consult/hold',
    { name: 'Omar Adel', email: 'omar@example.com', consent: true, startMs: SLOT + 60 * MIN },
    { 'x-forwarded-for': '10.2.2.2' })).json();
  await h.post('/api/public/booking/confirm', { token: b.token });
  expect((await h.post(`/api/public/booking/manage/${a.token}/reschedule`, { startMs: SLOT + 60 * MIN })).status).toBe(409);
  const view = await (await h.call(`/api/public/booking/manage/${a.token}`)).json();
  expect(view.booking.startMs).toBe(SLOT);
  expect(view.booking.status).toBe('confirmed');
});
