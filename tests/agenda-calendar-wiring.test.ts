import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { agendaEventId } from '../src/agenda/calendar-write';
import { AGENDA_BINDING, AGENDA_SCHEDULE, FakeCalendar, fakeCalendarFactory } from './helpers/agenda-fakes';

// 2026-12-21 is a Monday; schedule publishes Mondays 09:00-12:00 UTC.
const NOW = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const KNOWN = '201111222333@s.whatsapp.net';
const SLOT = NOW + 60 * MIN; // 09:00

function setup() {
  const db = new Database(':memory:');
  let clock = NOW;
  const calendar = new FakeCalendar(() => clock);
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => clock, {
    calendarFactory: fakeCalendarFactory(calendar),
  });
  expect(agenda.configure(AGENDA_SCHEDULE)).toBe(true);
  return { db, agenda, calendar, setClock: (ms: number) => { clock = ms; } };
}

test('calendar binding validates kind, calendar id and token env name, never a secret value', () => {
  const { agenda } = setup();
  expect(agenda.configureCalendar(AGENDA_BINDING)).toBe(true);
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, kind: 'yahoo' })).toBe(false);
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, calendarId: '' })).toBe(false);
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, tokenEnv: 'lowercase' })).toBe(false);
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, tokenEnv: 'has space' })).toBe(false);
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, accessToken: 'secret' })).toBe(false);
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, kind: 'microsoft', calendarId: '' })).toBe(true);
  const binding = agenda.calendarBinding('p1');
  expect(binding?.kind).toBe('microsoft');
  expect(JSON.stringify(binding)).not.toContain('secret');
});

test('verified slots merge external busy and fail closed when the provider is stale or down', async () => {
  const { agenda, calendar, setClock } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  calendar.busy = [{ startMs: SLOT, endMs: SLOT + 30 * MIN }];
  const merged = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(merged.calendar).toBe('verified');
  expect(merged.slots.map(s => s.startMs)).not.toContain(SLOT);
  expect(merged.slots.map(s => s.startMs)).toContain(SLOT + 60 * MIN);

  // Past the listing cache's freshness window, a stale provider read fails closed.
  setClock(NOW + 31_000);
  calendar.staleRead = true;
  const stale = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(stale.status).toBe('sync_stale');
  expect(stale.slots).toEqual([]);

  setClock(NOW + 62_000);
  calendar.staleRead = false;
  calendar.failRead = true;
  const down = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(down.status).toBe('sync_stale');
  expect(down.slots).toEqual([]);
});

test('hold rechecks the calendar fresh: a busy block appearing after listing blocks the hold', async () => {
  const { agenda, calendar } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  const listed = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(listed.slots.map(s => s.startMs)).toContain(SLOT);
  // External event lands between listing and hold; the listing cache must not authorize the hold.
  calendar.busy = [{ startMs: SLOT + 5 * MIN, endMs: SLOT + 20 * MIN }];
  const blocked = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  expect(blocked.appointment).toBeUndefined();
  expect(blocked.error).toBe('unavailable');
  const ok = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT + 60 * MIN });
  expect(ok.appointment?.status).toBe('held');
});

test('hold and confirm fail closed to calendar_unverified when availability cannot be verified', async () => {
  const { agenda, calendar } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  calendar.failRead = true;
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  expect(held).toEqual({ error: 'calendar_unverified' });

  calendar.failRead = false;
  const ok = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!ok.appointment) throw new Error('expected hold');
  calendar.staleRead = true;
  const confirmed = await agenda.confirmVerified(ok.appointment.id);
  expect(confirmed).toEqual({ error: 'calendar_unverified' });
  expect(agenda.listAppointments(NOW, NOW + 4 * 60 * MIN)[0]?.status).toBe('held');
});

test('confirm writes the calendar event idempotently and records sync state', async () => {
  const { agenda, calendar } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('expected hold');
  const confirmed = await agenda.confirmVerified(held.appointment.id);
  expect(confirmed.appointment?.status).toBe('confirmed');
  expect(confirmed.appointment?.syncState).toBe('synced');
  expect(confirmed.appointment?.externalEventId).toBe(agendaEventId(held.appointment.id));
  expect(calendar.events.size).toBe(1);
  // A second confirm is a no-op and never duplicates the external event.
  const again = await agenda.confirmVerified(held.appointment.id);
  expect(again.appointment).toBeUndefined();
  expect(calendar.events.size).toBe(1);
  // The written event now blocks overlapping holds through the reader.
  const clash = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT + 30 * MIN });
  expect(clash.error).toBe('unavailable');
});

test('write-back failure keeps the local confirmation and the tick retries to synced', async () => {
  const { agenda, calendar } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('expected hold');
  calendar.failWrites = 1;
  const confirmed = await agenda.confirmVerified(held.appointment.id);
  expect(confirmed.appointment?.status).toBe('confirmed');
  expect(confirmed.appointment?.syncState).toBe('write_failed');
  expect(confirmed.appointment?.syncAttempts).toBe(1);
  const summary = await agenda.tick();
  expect(summary.syncRetried).toBe(1);
  const after = agenda.listAppointments(NOW, NOW + 4 * 60 * MIN)[0];
  expect(after?.syncState).toBe('synced');
  expect(calendar.events.size).toBe(1);
  expect(calendar.creates).toBe(2);
});

test('cancel deletes the external event; a failed delete is retried by the tick', async () => {
  const { agenda, calendar } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('expected hold');
  await agenda.confirmVerified(held.appointment.id);
  calendar.failDeletes = 1;
  const cancelled = await agenda.cancelVerified(held.appointment.id);
  expect(cancelled.appointment?.status).toBe('cancelled');
  expect(cancelled.appointment?.syncState).toBe('delete_failed');
  await agenda.tick();
  expect(calendar.events.size).toBe(0);
  expect(agenda.listAppointments(NOW, NOW + 4 * 60 * MIN)).toEqual([]);
});

test('reschedule moves the local reservation and the external event together', async () => {
  const { agenda, calendar } = setup();
  agenda.configureCalendar(AGENDA_BINDING);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('expected hold');
  await agenda.confirmVerified(held.appointment.id);
  const moved = await agenda.rescheduleVerified(held.appointment.id, SLOT + 90 * MIN);
  expect(moved.appointment?.startMs).toBe(SLOT + 90 * MIN);
  expect(moved.appointment?.syncState).toBe('synced');
  const event = calendar.events.get(agendaEventId(held.appointment.id));
  expect(event?.startMs).toBe(SLOT + 90 * MIN);
  // Moving onto an externally busy slot is refused and leaves both sides untouched.
  calendar.busy = [{ startMs: SLOT + 150 * MIN, endMs: SLOT + 180 * MIN }];
  const refused = await agenda.rescheduleVerified(held.appointment.id, SLOT + 150 * MIN);
  expect(refused.error).toBe('unavailable');
  expect(agenda.listAppointments(NOW, NOW + 4 * 60 * MIN)[0]?.startMs).toBe(SLOT + 90 * MIN);
});

test('without a calendar binding the local-only flow is unchanged', async () => {
  const { agenda } = setup();
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('expected hold');
  const confirmed = await agenda.confirmVerified(held.appointment.id);
  expect(confirmed.appointment?.status).toBe('confirmed');
  expect(confirmed.appointment?.syncState).toBe('none');
  const slots = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(slots.calendar).toBe('none');
});

test('routes expose calendar config without secrets and surface calendar_unverified distinctly', async () => {
  const { agenda, calendar } = setup();
  const app = new Hono();
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner');
  const call = (route: string, body: unknown, method = 'POST') =>
    app.request(route, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: 'fixture-owner' } });
  expect((await call('/api/agenda/calendar', AGENDA_BINDING, 'PUT')).status).toBe(200);
  const read = await call('/api/agenda/calendar?providerId=p1', {}, 'GET');
  expect(read.status).toBe(200);
  const body = await read.text();
  expect(body).toContain('WA_TEST_CALENDAR_TOKEN');
  expect(body).not.toContain('Bearer');
  calendar.failRead = true;
  const hold = await call('/api/agenda/hold', { serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  expect(hold.status).toBe(503);
  expect((await hold.json()).error).toBe('calendar_unverified');
  const status = await call('/api/agenda/status', {}, 'GET');
  expect(status.status).toBe(200);
  expect((await status.json()).bindings).toHaveLength(1);
});
