import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { AgendaReservations } from '../src/agenda/reservations';
import type { SalesDealState } from '../src/sales/types';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';

const NOW = Date.parse('2026-12-21T08:00:00Z'); // Monday
const MIN = 60_000;
const ANA = '201111222333@s.whatsapp.net';
const OMAR = '201222333444@s.whatsapp.net';
const SLOT = NOW + 60 * MIN; // 09:00

function setup() {
  const db = new Database(':memory:');
  let clock = NOW;
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === ANA || id === OMAR, () => clock);
  expect(agenda.configure(AGENDA_SCHEDULE)).toBe(true);
  return { db, agenda, setClock: (ms: number) => { clock = ms; } };
}

async function book(agenda: OwnerAgenda, contactId: string, startMs: number) {
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId, startMs });
  if (!held.appointment) throw new Error('expected hold');
  const confirmed = await agenda.confirmVerified(held.appointment.id);
  if (!confirmed.appointment) throw new Error('expected confirm');
  return confirmed.appointment;
}

test('waitlist join requires explicit consent and dedupes an active entry', () => {
  const { agenda } = setup();
  const base = { serviceId: 'consult', providerId: 'p1', contactId: ANA, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, urgency: 1 };
  expect(agenda.joinWaitlist({ ...base, consent: false })).toBeUndefined();
  expect(agenda.joinWaitlist({ ...base, consent: 'yes' })).toBeUndefined();
  const entry = agenda.joinWaitlist({ ...base, consent: true });
  if (!entry) throw new Error('expected waitlist entry');
  expect(entry.status).toBe('waiting');
  const again = agenda.joinWaitlist({ ...base, consent: true, urgency: 3 });
  expect(again?.id).toBe(entry.id);
  expect(agenda.listWaitlist()).toHaveLength(1);
  expect(agenda.joinWaitlist({ ...base, contactId: '209999999999@s.whatsapp.net', consent: true })).toBeUndefined();
  expect(agenda.joinWaitlist({ ...base, latestMs: NOW - MIN, consent: true })).toBeUndefined();
});

test('cancellation promotes the most urgent waiting entry into a time-boxed offer', async () => {
  const { agenda } = setup();
  const booked = await book(agenda, ANA, SLOT);
  await book(agenda, ANA, SLOT + 60 * MIN);
  await book(agenda, ANA, SLOT + 120 * MIN);
  const low = agenda.joinWaitlist({ serviceId: 'consult', providerId: 'p1', contactId: OMAR, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, urgency: 0, consent: true });
  const high = agenda.joinWaitlist({ serviceId: 'consult', providerId: 'p1', contactId: ANA, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, urgency: 3, consent: true });
  // Every published slot is taken (buffers block the half hours), so nobody is offered yet.
  expect(agenda.listWaitlist().every(e => e.status === 'waiting')).toBe(true);

  await agenda.cancelVerified(booked.id);
  const entries = agenda.listWaitlist();
  const offered = entries.find(e => e.id === high?.id);
  expect(offered?.status).toBe('offered');
  expect(offered?.offerAppointmentId).toBeDefined();
  expect(entries.find(e => e.id === low?.id)?.status).toBe('waiting');
  const offerHold = agenda.listAppointments(NOW, NOW + 4 * 60 * MIN)
    .find(a => a.id === offered?.offerAppointmentId);
  expect(offerHold?.status).toBe('held');
  expect(offerHold?.contactId).toBe(ANA);
  expect(offerHold?.startMs).toBe(SLOT);
  // Accepting the offer is the ordinary confirm path.
  const accepted = await agenda.confirmVerified(offered?.offerAppointmentId ?? '');
  expect(accepted.appointment?.status).toBe('confirmed');
});

test('a lapsed offer returns the entry to waiting once, then expires it, promoting the next in line', async () => {
  const { agenda, setClock } = setup();
  const booked = await book(agenda, ANA, SLOT);
  await book(agenda, ANA, SLOT + 60 * MIN);
  await book(agenda, ANA, SLOT + 120 * MIN);
  const first = agenda.joinWaitlist({ serviceId: 'consult', providerId: 'p1', contactId: OMAR, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, urgency: 2, consent: true });
  const second = agenda.joinWaitlist({ serviceId: 'consult', providerId: 'p1', contactId: ANA, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, urgency: 1, consent: true });
  await agenda.cancelVerified(booked.id);
  expect(agenda.listWaitlist().find(e => e.id === first?.id)?.status).toBe('offered');

  setClock(NOW + 16 * MIN); // offer hold (15 min) lapses
  await agenda.tick();
  const afterFirst = agenda.listWaitlist();
  expect(afterFirst.find(e => e.id === first?.id)?.status).toBe('waiting');
  expect(afterFirst.find(e => e.id === first?.id)?.offersMissed).toBe(1);
  expect(afterFirst.find(e => e.id === second?.id)?.status).toBe('offered');

  setClock(NOW + 32 * MIN);
  await agenda.tick();
  const afterSecond = agenda.listWaitlist();
  expect(afterSecond.find(e => e.id === first?.id)?.status).toBe('offered');
  setClock(NOW + 48 * MIN);
  await agenda.tick();
  expect(agenda.waitlistEntry(first?.id ?? '')?.status).toBe('expired');
});

test('outcome recording moves confirmed appointments to attended or no_show exactly once', async () => {
  const { agenda, setClock } = setup();
  const booked = await book(agenda, ANA, SLOT);
  expect(agenda.outcome(booked.id, 'attended')).toBeUndefined(); // before start
  setClock(SLOT + 5 * MIN);
  expect(agenda.outcome(booked.id, 'attended')?.status).toBe('attended');
  expect(agenda.outcome(booked.id, 'no_show')).toBeUndefined();
  expect((await agenda.cancelVerified(booked.id)).appointment).toBeUndefined();
});

test('tick expires stale holds proactively and auto-marks no-shows after the appointment ends', async () => {
  const { agenda, setClock } = setup();
  const events: string[] = [];
  const booked = await book(agenda, ANA, SLOT);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: OMAR, startMs: SLOT + 60 * MIN });
  if (!held.appointment) throw new Error('expected hold');
  setClock(SLOT + 31 * MIN); // first appointment ended; second hold (15m) lapsed
  const summary = await agenda.tick();
  expect(summary.holdsExpired).toBe(1);
  expect(summary.noShows).toBe(1);
  expect(agenda.listAppointments(NOW, NOW + 4 * 60 * MIN).find(a => a.id === booked.id)?.status).toBe('no_show');
  expect(events).toEqual([]);
  const again = await agenda.tick();
  expect(again.noShows).toBe(0);
});

test('no-show and stage-move hooks fire through injected ports', async () => {
  const db = new Database(':memory:');
  let clock = NOW;
  const seen: string[] = [];
  const dealState = (stage: 'discovery' | 'closing'): SalesDealState => ({
    brandId: 'owner-brand', chatId: ANA, stage, intentScore: 50, detectedSignals: [],
    recommendedSkus: [], discountAppliedPct: 0, nextBestAction: 'confirm appointment',
    qualification: {}, qualified: false, turnCount: 1, lastUpdatedAt: NOW,
    stageEnteredAt: NOW, createdAt: NOW, nextActionState: 'open',
  });
  const deals = new Map<string, SalesDealState>([[ANA, dealState('discovery')]]);
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === ANA, () => clock, {
    onAgendaEvent: e => seen.push(e.type),
    salesPipeline: {
      getDeal: (_brand, chatId) => deals.get(chatId) ?? null,
      upsertDeal: (deal) => {
        const next = dealState(deal.stage === 'closing' ? 'closing' : 'discovery');
        deals.set(deal.chatId, next);
        return next;
      },
    },
  });
  agenda.configure(AGENDA_SCHEDULE);
  const booked = await book(agenda, ANA, SLOT);
  expect(deals.get(ANA)?.stage).toBe('closing');
  clock = SLOT + 31 * MIN;
  await agenda.tick();
  expect(seen).toContain('no_show');
  expect(booked.id).toBeDefined();
});

test('reservations migration v2 preserves v1 rows and admits outcome statuses', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (store TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (store, version));
    INSERT INTO schema_migrations VALUES ('agenda.reservations', 1, 'scoped_holds', 1);
    CREATE TABLE agenda_reservations (
      brand_id TEXT NOT NULL, id TEXT NOT NULL, provider_id TEXT NOT NULL, service_id TEXT NOT NULL,
      contact_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL CHECK(end_ms > start_ms),
      before_min INTEGER NOT NULL CHECK(before_min BETWEEN 0 AND 240),
      after_min INTEGER NOT NULL CHECK(after_min BETWEEN 0 AND 240),
      blocked_start_ms INTEGER GENERATED ALWAYS AS (start_ms - before_min * 60000) STORED,
      blocked_end_ms INTEGER GENERATED ALWAYS AS (end_ms + after_min * 60000) STORED,
      expires_ms INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('held', 'confirmed', 'cancelled', 'expired')),
      PRIMARY KEY (brand_id, id)
    ) STRICT;
    INSERT INTO agenda_reservations VALUES ('b1','a1','p1','s1','c1', ${SLOT}, ${SLOT + 30 * MIN}, 0, 0, ${SLOT}, 'confirmed');
  `);
  const store = new AgendaReservations(db);
  const row = store.get('b1', 'a1');
  expect(row?.status).toBe('confirmed');
  expect(row?.syncState).toBe('none');
  expect(store.recordOutcome('b1', 'a1', 'no_show', SLOT + 31 * MIN)?.status).toBe('no_show');
  expect(store.recordOutcome('b1', 'a1', 'attended', SLOT + 32 * MIN)).toBeUndefined();
});
