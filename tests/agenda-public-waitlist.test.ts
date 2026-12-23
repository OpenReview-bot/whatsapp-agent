import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { PublicBooking, type PublicOfferDelivery } from '../src/agenda/public-booking';
import { registerPublicBookingRoutes } from '../src/agenda/public-booking-routes';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';

// #461 remainder: public waitlist joins. Monday 2026-12-21 08:00 UTC; the
// fixture schedule publishes Mondays 09:00-12:00 UTC, 30m slots, +10m buffer.
const T0 = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const SLOT = T0 + 60 * MIN; // 09:00
const KNOWN = '201111222333@s.whatsapp.net';
const PAGE = { slug: 'consult', serviceId: 'consult', providerId: 'p1', title: 'Consultation', enabled: true };
const SARA = { name: 'Sara Nour', phone: '+201012345678', consent: true };
const OMAR = { name: 'Omar Adel', phone: '+201098765432', consent: true };

function harness(options: { deliver?: (d: PublicOfferDelivery) => Promise<boolean> } = {}) {
  let now = T0;
  const db = new Database(':memory:');
  const deliveries: PublicOfferDelivery[] = [];
  const agenda = new OwnerAgenda(db, 'brand-a', id => id === KNOWN, () => now, {
    deliverPublicOffer: options.deliver ?? (async d => { deliveries.push(d); return true; }),
  });
  agenda.configure(AGENDA_SCHEDULE);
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
  const owner = (route: string, init: RequestInit = {}) =>
    call(route, { ...init, headers: { authorization: 'fixture-owner' } });
  return {
    db, agenda, booking, deliveries, call, post, owner,
    setNow: (ms: number) => { now = ms; },
  };
}

async function bookOut(h: ReturnType<typeof harness>) {
  for (const startMs of [SLOT, SLOT + 60 * MIN, SLOT + 120 * MIN]) {
    const held = await h.agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs });
    if (!held.appointment) throw new Error('expected hold');
    await h.agenda.confirmVerified(held.appointment.id);
  }
}

async function join(h: ReturnType<typeof harness>, who: { name: string; phone: string; consent: boolean }, window = {}) {
  const res = await h.post('/api/public/booking/consult/waitlist', {
    ...who, earliestMs: T0, latestMs: T0 + 4 * 60 * MIN, ...window,
  });
  return { res, body: await res.json() };
}

test('public waitlist join is off with the page and enforces consent, honeypot and phone delivery', async () => {
  const h = harness();
  expect((await join(h, SARA)).res.status).toBe(404);
  h.booking.configurePage({ ...PAGE, enabled: false });
  expect((await join(h, SARA)).res.status).toBe(404);
  h.booking.configurePage(PAGE);
  expect((await join(h, { ...SARA, consent: false })).res.status).toBe(400);
  expect((await h.post('/api/public/booking/consult/waitlist', { ...SARA, earliestMs: T0, latestMs: T0 + 60 * MIN, website: 'bot' })).status).toBe(400);
  // Email alone cannot receive a WhatsApp offer: refused, PII-free.
  const emailOnly = await h.post('/api/public/booking/consult/waitlist', {
    name: 'Sara Nour', email: 'sara@example.com', consent: true, earliestMs: T0, latestMs: T0 + 60 * MIN,
  });
  expect(emailOnly.status).toBe(400);
  expect(JSON.stringify(await emailOnly.json())).not.toContain('sara@example.com');
  // Window guards mirror the internal store.
  expect((await join(h, SARA, { latestMs: T0 - MIN })).res.status).toBe(400);
  expect((await join(h, SARA, { latestMs: T0 + 63 * 24 * 60 * MIN })).res.status).toBe(400);
  expect((await h.post('/api/public/booking/consult/waitlist', { ...SARA, earliestMs: T0, latestMs: T0 + 60 * MIN, urgency: 3 })).status).toBe(400);
  await bookOut(h); // no slots: the join queues instead of offering instantly
  const ok = await join(h, SARA);
  expect(ok.res.status).toBe(201);
  expect(ok.body.waitlist).toMatchObject({ status: 'waiting', position: 1, title: 'Consultation' });
  expect(typeof ok.body.token).toBe('string');
  expect(JSON.stringify(ok.body)).not.toContain('201012345678');
  // Re-joining dedupes onto the same entry instead of stacking queue rows.
  const again = await join(h, SARA);
  expect(again.res.status).toBe(201);
  expect(again.body.waitlist.status).toBe('waiting');
  expect(h.agenda.listWaitlist()).toHaveLength(1);
  expect(h.booking.ownerWaitlist()).toHaveLength(1);
});

test('promotion offers the freed slot over WhatsApp with a signed claim link and claim confirms it', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  await bookOut(h);
  const sara = await join(h, SARA);
  const omar = await join(h, OMAR);
  expect(omar.body.waitlist.position).toBe(2);
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
  // Exactly one offer: the queue head, delivered to her WhatsApp number.
  expect(h.deliveries).toHaveLength(1);
  const delivery = h.deliveries[0];
  if (!delivery) throw new Error('expected offer delivery');
  expect(delivery.chatId).toBe('201012345678@s.whatsapp.net');
  expect(delivery.claimPath).toBe(`/book/waitlist/${sara.body.token}`);
  expect(delivery.text).toContain(delivery.claimPath);
  expect(delivery.text).not.toContain('201098765432');
  const view = await (await h.call(`/api/public/booking/waitlist/${sara.body.token}`)).json();
  expect(view.waitlist).toMatchObject({ status: 'offered', position: 1 });
  expect(view.waitlist.offer.startMs).toBe(SLOT);
  // Claim confirms through the verified path and hands back a manage token.
  const claimed = await h.post(`/api/public/booking/waitlist/${sara.body.token}/claim`, {});
  expect(claimed.status).toBe(200);
  const claimedBody = await claimed.json();
  expect(claimedBody.booking).toMatchObject({ status: 'confirmed', startMs: SLOT, name: 'Sara Nour' });
  expect(typeof claimedBody.token).toBe('string');
  const entry = h.agenda.listWaitlist();
  expect(entry.find(e => e.status === 'offered')).toBeUndefined();
  expect(h.booking.ownerWaitlist().find(e => e.name === 'Sara Nour')?.status).toBe('accepted');
  expect(h.booking.ownerBookings().some(b => b.name === 'Sara Nour' && b.status === 'confirmed')).toBe(true);
});

test('claim race: two claimants, one hold — only the offered entry confirms', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  await bookOut(h);
  const sara = await join(h, SARA);
  const omar = await join(h, OMAR);
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
  // Omar was never offered the hold: his claim cannot steal it.
  const steal = await h.post(`/api/public/booking/waitlist/${omar.body.token}/claim`, {});
  expect(steal.status).toBe(409);
  // Sara double-claims concurrently: exactly one confirmation lands.
  const [a, b] = await Promise.all([
    h.post(`/api/public/booking/waitlist/${sara.body.token}/claim`, {}),
    h.post(`/api/public/booking/waitlist/${sara.body.token}/claim`, {}),
  ]);
  const statuses = [a.status, b.status].toSorted((x, y) => x - y);
  expect(statuses).toEqual([200, 200]); // idempotent replay returns the same confirmed booking
  const confirmed = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN)
    .filter(x => x.startMs === SLOT && x.status === 'confirmed');
  expect(confirmed).toHaveLength(1);
  expect(confirmed[0]?.contactId.startsWith('pub:')).toBe(true);
  // Omar is still waiting for the next opening.
  const omarView = await (await h.call(`/api/public/booking/waitlist/${omar.body.token}`)).json();
  expect(omarView.waitlist.status).toBe('waiting');
});

test('waitlist token tamper, payload swap and owner revocation all fail closed', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  const sara = await join(h, SARA);
  const omar = await join(h, OMAR);
  const token: string = sara.body.token;
  const [prefix, payload, sig] = token.split('.');
  if (!prefix || !payload || !sig) throw new Error('expected three-part token');
  const flipped = `${prefix}.${payload}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`;
  expect((await h.call(`/api/public/booking/waitlist/${flipped}`)).status).toBe(404);
  const swapped = `${prefix}.${omar.body.token.split('.')[1]}.${sig}`;
  expect((await h.call(`/api/public/booking/waitlist/${swapped}`)).status).toBe(404);
  expect((await h.call(`/api/public/booking/waitlist/${'x'.repeat(600)}`)).status).toBe(404);
  // A booking manage token is not a waitlist token.
  const held = await h.post('/api/public/booking/consult/hold', { ...SARA, startMs: SLOT });
  const holdBody = await held.json();
  expect((await h.call(`/api/public/booking/waitlist/${holdBody.token}`)).status).toBe(404);
  // Owner revocation kills the waitlist link; the entry itself stays queued.
  const entryId = h.booking.ownerWaitlist()[0]?.entryId ?? '';
  expect((await h.owner(`/api/agenda/public-waitlist/${entryId}/revoke-token`, { method: 'POST', body: '{}' })).status).toBe(200);
  expect((await h.call(`/api/public/booking/waitlist/${token}`)).status).toBe(404);
  expect(h.agenda.listWaitlist()).toHaveLength(2);
});

test('a lapsed public offer settles like an internal one and the next in line is offered', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  await bookOut(h);
  const sara = await join(h, SARA);
  const omar = await join(h, OMAR);
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
  expect(h.deliveries).toHaveLength(1);
  // Sara ignores the 10-minute public offer hold; the tick lapses it.
  h.setNow(T0 + 11 * MIN);
  const summary = await h.agenda.tick();
  expect(summary.offersLapsed).toBe(1);
  const saraView = await (await h.call(`/api/public/booking/waitlist/${sara.body.token}`)).json();
  expect(saraView.waitlist.status).toBe('waiting'); // one miss returns her to the queue
  const omarView = await (await h.call(`/api/public/booking/waitlist/${omar.body.token}`)).json();
  expect(omarView.waitlist.status).toBe('offered');
  expect(h.deliveries).toHaveLength(2);
  expect(h.deliveries[1]?.chatId).toBe('201098765432@s.whatsapp.net');
  // Omar's claim still works after Sara's lapse.
  const claimed = await h.post(`/api/public/booking/waitlist/${omar.body.token}/claim`, {});
  expect(claimed.status).toBe(200);
  expect((await claimed.json()).booking.status).toBe('confirmed');
});

test('leaving the public waitlist releases an offer to the next entry', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  await bookOut(h);
  const sara = await join(h, SARA);
  const omar = await join(h, OMAR);
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
  const left = await h.post(`/api/public/booking/waitlist/${sara.body.token}/leave`, {});
  expect(left.status).toBe(200);
  expect((await left.json()).waitlist.status).toBe('left');
  const omarView = await (await h.call(`/api/public/booking/waitlist/${omar.body.token}`)).json();
  expect(omarView.waitlist.status).toBe('offered');
  expect(h.deliveries.at(-1)?.chatId).toBe('201098765432@s.whatsapp.net');
});

test('failed offer delivery is retried on the tick while the offer is live', async () => {
  let attempts = 0;
  const h = harness({ deliver: async () => { attempts++; return attempts >= 2; } });
  h.booking.configurePage(PAGE);
  await bookOut(h);
  await join(h, SARA);
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
  expect(attempts).toBe(1);
  await h.agenda.tick();
  expect(attempts).toBe(2);
  await h.agenda.tick();
  expect(attempts).toBe(2); // sent deliveries are not resent
});

test('owner surface lists, reprioritizes and removes public waitlist entries', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  await bookOut(h);
  const sara = await join(h, SARA);
  const omar = await join(h, OMAR);
  const listed = await (await h.owner('/api/agenda/public-waitlist')).json();
  expect(listed.entries).toHaveLength(2);
  expect(listed.entries[0]).toMatchObject({ name: 'Sara Nour', phone: '+201012345678', status: 'waiting', urgency: 0 });
  const omarId = listed.entries.find((e: { name: string }) => e.name === 'Omar Adel').entryId;
  expect((await h.owner(`/api/agenda/public-waitlist/${omarId}/urgency`, {
    method: 'POST', body: JSON.stringify({ urgency: 3 }),
  })).status).toBe(200);
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
  // Owner-raised urgency wins the offer over FIFO.
  expect(h.deliveries[0]?.chatId).toBe('201098765432@s.whatsapp.net');
  expect((await h.owner(`/api/agenda/public-waitlist/${omarId}/leave`, { method: 'POST', body: '{}' })).status).toBe(200);
  const saraView = await (await h.call(`/api/public/booking/waitlist/${sara.body.token}`)).json();
  expect(saraView.waitlist.status).toBe('offered');
  expect(omar.res.status).toBe(201);
});

test('public waitlist joins share the hold abuse controls: rate limits and the active cap', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  // Three active public bookings already: a waitlist join hits the same cap.
  for (const startMs of [SLOT, SLOT + 60 * MIN, SLOT + 120 * MIN]) {
    expect((await h.post('/api/public/booking/consult/hold', { ...SARA, startMs })).status).toBe(201);
  }
  expect((await join(h, SARA)).res.status).toBe(409);
  // Peer write limiter: repeated joins from one peer eventually rate-limit.
  let limited = false;
  for (let i = 0; i < 8; i++) {
    const res = await h.post('/api/public/booking/consult/waitlist', {
      name: `Visitor ${i}`, phone: `+2010${String(10000000 + i)}`, consent: true,
      earliestMs: T0, latestMs: T0 + 60 * MIN,
    });
    if (res.status === 429) { limited = true; break; }
  }
  expect(limited).toBe(true);
});

test('waiting entries past their window expire on the tick for public and internal entries alike', async () => {
  const h = harness();
  h.booking.configurePage(PAGE);
  await bookOut(h);
  await join(h, SARA, { latestMs: T0 + 30 * MIN });
  h.agenda.joinWaitlist({
    serviceId: 'consult', providerId: 'p1', contactId: KNOWN,
    earliestMs: T0, latestMs: T0 + 30 * MIN, consent: true,
  });
  h.setNow(T0 + 31 * MIN);
  await h.agenda.tick();
  expect(h.agenda.listWaitlist()).toHaveLength(0);
  expect(h.booking.ownerWaitlist().every(e => e.status !== 'waiting')).toBe(true);
});
