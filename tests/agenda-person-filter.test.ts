import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  eventInvolvement, normalizePersonId, parsePersonFilter, personFilterFingerprint,
  type PersonFilter,
} from '../src/agenda/person-filter';
import { GoogleCalendarProvider, MicrosoftCalendarProvider, type CalendarBusyResult, type CalendarProvider } from '../src/agenda/calendar-sync';
import { parseCalendarBinding } from '../src/agenda/calendar-binding';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { AGENDA_BINDING, AGENDA_SCHEDULE } from './helpers/agenda-fakes';

// #461 remainder: cross-provider person filter. Busy intervals from a bound
// external calendar block a provider's slots only when the event verifiably
// involves a configured person; anything unverifiable still blocks
// (fail-closed — the filter never widens availability on unverified data).

const OFF: PersonFilter = { enabled: false, persons: [] };
const DR: PersonFilter = { enabled: true, persons: ['dr@example.com'] };

test('person ids normalize across email and WhatsApp JID spellings', () => {
  expect(normalizePersonId('  Dr@Example.COM ')).toBe('dr@example.com');
  expect(normalizePersonId('Dr Sara <dr@example.com>')).toBe('dr@example.com');
  expect(normalizePersonId('mailto:dr@example.com')).toBe('dr@example.com');
  expect(normalizePersonId('201111222333@s.whatsapp.net')).toBe('wa:201111222333');
  expect(normalizePersonId('201111222333@c.us')).toBe('wa:201111222333');
  expect(normalizePersonId('+20 111 122 2333')).toBe('wa:201111222333');
  expect(normalizePersonId('201111222333')).toBe('wa:201111222333');
  for (const bad of ['', '   ', 'not-an-id', 'a@b', 'dr@exam ple.com', '12345', 'dr@@example.com',
    '@example.com', 'dr@', 'x'.repeat(300) + '@example.com', 42, null, undefined, {}]) {
    expect(normalizePersonId(bad)).toBeNull();
  }
});

test('person filter config refuses shapes that could silently widen availability', () => {
  expect(parsePersonFilter(undefined)).toEqual(OFF);
  expect(parsePersonFilter(null)).toEqual(OFF);
  expect(parsePersonFilter({ enabled: false })).toEqual(OFF);
  expect(parsePersonFilter({ enabled: true, persons: ['Dr@Example.com', 'dr@example.com', '201111222333@s.whatsapp.net'] }))
    .toEqual({ enabled: true, persons: ['dr@example.com', 'wa:201111222333'] });
  // Enabled with nobody to match would drop every event: refused, never stored.
  expect(parsePersonFilter({ enabled: true, persons: [] })).toBeNull();
  expect(parsePersonFilter({ enabled: true })).toBeNull();
  expect(parsePersonFilter({ enabled: true, persons: ['dr@example.com', 'bogus'] })).toBeNull();
  expect(parsePersonFilter({ enabled: 'yes', persons: ['dr@example.com'] })).toBeNull();
  expect(parsePersonFilter({ enabled: true, persons: 'dr@example.com' })).toBeNull();
  expect(parsePersonFilter({ enabled: true, persons: ['dr@example.com'], extra: 1 })).toBeNull();
  expect(parsePersonFilter({ enabled: true, persons: Array.from({ length: 21 }, (_, i) => `p${i}@example.com`) })).toBeNull();
  expect(parsePersonFilter('dr@example.com')).toBeNull();
  expect(personFilterFingerprint(OFF)).toBe('off');
  expect(personFilterFingerprint({ enabled: true, persons: ['b@example.com', 'a@example.com'] }))
    .toBe(personFilterFingerprint({ enabled: true, persons: ['a@example.com', 'b@example.com'] }));
  expect(personFilterFingerprint(DR)).not.toBe(personFilterFingerprint(OFF));
});

test('involvement: organizer and non-declined attendees involve; verified strangers exclude', () => {
  expect(eventInvolvement({ organizer: 'dr@example.com', attendees: [] }, DR)).toBe('involves');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: 'dr@example.com', response: 'accepted' }] }, DR)).toBe('involves');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: 'dr@example.com', response: 'tentative' }] }, DR)).toBe('involves');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: 'dr@example.com', response: 'unknown' }] }, DR)).toBe('involves');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: 'dr@example.com', response: 'declined' }] }, DR)).toBe('excludes');
  expect(eventInvolvement({ organizer: 'dr@example.com', attendees: [{ id: 'dr@example.com', response: 'declined' }] }, DR)).toBe('involves');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: 'nurse@example.com', response: 'accepted' }] }, DR)).toBe('excludes');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [] }, DR)).toBe('excludes');
  // WhatsApp JID person matches a phone-spelled attendee id.
  const byPhone: PersonFilter = { enabled: true, persons: ['wa:201111222333'] };
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: 'wa:201111222333', response: 'accepted' }] }, byPhone)).toBe('involves');
});

test('involvement: unverifiable party data is unknown (blocks), never excludes', () => {
  expect(eventInvolvement({ organizer: null, attendees: [] }, DR)).toBe('unknown');
  expect(eventInvolvement({ organizer: undefined, attendees: [] }, DR)).toBe('unknown');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: null }, DR)).toBe('unknown');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [{ id: null, response: 'accepted' }] }, DR)).toBe('unknown');
  // A matched declined attendee does not rescue an event whose other data is unverifiable.
  expect(eventInvolvement({ organizer: null, attendees: [{ id: 'dr@example.com', response: 'declined' }] }, DR)).toBe('unknown');
  // Filter off: everything involves (current behaviour, parity).
  expect(eventInvolvement({ organizer: null, attendees: null }, OFF)).toBe('involves');
  expect(eventInvolvement({ organizer: 'other@example.com', attendees: [] }, OFF)).toBe('involves');
});

const fromMs = Date.parse('2026-12-21T08:00:00Z');
const window = { fromMs, toMs: fromMs + 3_600_000 };
const token = async () => 'fake-calendar-credential';
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
const coverage = { timeMin: new Date(window.fromMs).toISOString(), timeMax: new Date(window.toMs).toISOString() };

function googleEvent(over: Record<string, unknown>) {
  return {
    status: 'confirmed', transparency: 'opaque',
    start: { dateTime: '2026-12-21T08:00:00Z' }, end: { dateTime: '2026-12-21T08:30:00Z' },
    organizer: { email: 'other@example.com' }, attendees: [],
    ...over,
  };
}

test('Google filtered read uses events.list and drops only verified-unrelated events', async () => {
  const urls: string[] = [];
  const provider = new GoogleCalendarProvider({ calendarId: 'team@example.com', getAccessToken: token, now: () => fromMs,
    fetchFn: async (url) => {
      urls.push(url);
      return ok({ items: [
        googleEvent({}), // unrelated solo event -> dropped
        googleEvent({ organizer: { email: 'dr@example.com' } }), // organizer match -> blocks
        googleEvent({ attendees: [{ email: 'dr@example.com', responseStatus: 'declined' }] }), // declined -> dropped
        googleEvent({ status: 'cancelled', organizer: { email: 'dr@example.com' } }), // cancelled -> dropped
        googleEvent({ transparency: 'transparent', organizer: { email: 'dr@example.com' } }), // free -> dropped
        googleEvent({ attendees: [{ responseStatus: 'accepted' }] }), // malformed attendee -> blocks
        googleEvent({ organizer: undefined, attendees: [] }), // no organizer -> blocks
        googleEvent({ attendees: [{ email: 'room@resource.calendar.google.com', resource: true, responseStatus: 'accepted' }] }), // room only -> dropped
      ] });
    } });
  const result = await provider.fetchBusy(window, undefined, { personFilter: DR });
  expect(urls[0]).toContain('/calendars/team%40example.com/events?');
  expect(urls[0]).toContain('singleEvents=true');
  expect(urls[0]).toContain('orderBy=startTime');
  expect(result.busy).toEqual([
    { startMs: fromMs, endMs: fromMs + 1_800_000 },
    { startMs: fromMs, endMs: fromMs + 1_800_000 },
    { startMs: fromMs, endMs: fromMs + 1_800_000 },
  ]);
});

test('Google filtered read follows pages, blocks all-day events, and fails closed past the page cap', async () => {
  let calls = 0;
  const provider = new GoogleCalendarProvider({ calendarId: 'team@example.com', getAccessToken: token, now: () => fromMs,
    fetchFn: async () => {
      calls++;
      return calls === 1
        ? ok({ items: [googleEvent({ organizer: { email: 'dr@example.com' } })], nextPageToken: 'page-2' })
        : ok({ items: [googleEvent({
            start: { date: '2026-12-21' }, end: { date: '2026-12-22' },
            organizer: { email: 'dr@example.com' },
          })] });
    } });
  const result = await provider.fetchBusy(window, undefined, { personFilter: DR });
  expect(calls).toBe(2);
  expect(result.busy).toEqual([{ startMs: fromMs, endMs: fromMs + 1_800_000 }, { startMs: fromMs, endMs: window.toMs }]);

  const endless = new GoogleCalendarProvider({ calendarId: 'team@example.com', getAccessToken: token,
    fetchFn: async () => ok({ items: [], nextPageToken: 'more' }) });
  await rejects(endless.fetchBusy(window, undefined, { personFilter: DR }));
  const malformed = new GoogleCalendarProvider({ calendarId: 'team@example.com', getAccessToken: token,
    fetchFn: async () => ok({ items: [googleEvent({ status: 'mystery' })] }) });
  await rejects(malformed.fetchBusy(window, undefined, { personFilter: DR }));
});

test('Google unfiltered read keeps the freeBusy path (filter-off parity)', async () => {
  const urls: string[] = [];
  const provider = new GoogleCalendarProvider({ calendarId: 'fake', getAccessToken: token, now: () => fromMs,
    fetchFn: async (url) => {
      urls.push(url);
      return ok({ ...coverage, calendars: { fake: { busy: [{ start: '2026-12-21T08:00:00Z', end: '2026-12-21T08:30:00Z' }] } } });
    } });
  expect(await provider.fetchBusy(window, undefined, { personFilter: OFF }))
    .toEqual({ busy: [{ startMs: fromMs, endMs: fromMs + 1_800_000 }], syncedAtMs: fromMs });
  expect(urls[0]).toContain('/freeBusy');
});

function msEvent(over: Record<string, unknown>) {
  return {
    showAs: 'busy', isCancelled: false,
    start: { dateTime: '2026-12-21T08:00:00', timeZone: 'UTC' },
    end: { dateTime: '2026-12-21T08:30:00', timeZone: 'UTC' },
    organizer: { emailAddress: { address: 'other@example.com' } },
    attendees: [],
    ...over,
  };
}

test('Microsoft filtered read requests parties and drops only verified-unrelated events', async () => {
  const urls: string[] = [];
  const provider = new MicrosoftCalendarProvider({ getAccessToken: token, now: () => fromMs,
    fetchFn: async (url) => {
      urls.push(url);
      return ok({ value: [
        msEvent({}), // unrelated -> dropped
        msEvent({ attendees: [{ type: 'required', status: { response: 'accepted' }, emailAddress: { address: 'DR@example.com' } }] }),
        msEvent({ attendees: [{ type: 'required', status: { response: 'declined' }, emailAddress: { address: 'dr@example.com' } }] }),
        msEvent({ isCancelled: true, organizer: { emailAddress: { address: 'dr@example.com' } } }),
        msEvent({ organizer: undefined }), // unverifiable -> blocks
        msEvent({ attendees: [{ type: 'resource', status: { response: 'accepted' }, emailAddress: { address: 'room@example.com' } }] }),
      ] });
    } });
  const result = await provider.fetchBusy(window, undefined, { personFilter: DR });
  expect(urls[0]).toContain('attendees');
  expect(urls[0]).toContain('organizer');
  expect(result.busy).toEqual([
    { startMs: fromMs, endMs: fromMs + 1_800_000 },
    { startMs: fromMs, endMs: fromMs + 1_800_000 },
  ]);
});

test('Microsoft unfiltered read keeps the lean select (filter-off parity)', async () => {
  const urls: string[] = [];
  const provider = new MicrosoftCalendarProvider({ getAccessToken: token, now: () => fromMs,
    fetchFn: async (url) => { urls.push(url); return ok({ value: [msEvent({})] }); } });
  expect(await provider.fetchBusy(window)).toEqual({ busy: [{ startMs: fromMs, endMs: fromMs + 1_800_000 }], syncedAtMs: fromMs });
  expect(urls[0]).toContain('$select=start,end,showAs&');
});

test('calendar binding parses, normalizes and persists the person filter', () => {
  expect(parseCalendarBinding(AGENDA_BINDING)?.personFilter).toEqual(OFF);
  expect(parseCalendarBinding({ ...AGENDA_BINDING, personFilter: { enabled: true, persons: ['Dr@Example.com'] } })?.personFilter)
    .toEqual(DR);
  expect(parseCalendarBinding({ ...AGENDA_BINDING, personFilter: { enabled: true, persons: [] } })).toBeNull();
  expect(parseCalendarBinding({ ...AGENDA_BINDING, personFilter: { enabled: true, persons: ['bogus'] } })).toBeNull();
});

// Owner-level wiring: a person-aware fake reader proves the effective filter
// reaches the listing cache and the fresh booking read, and that a schedule
// override beats the binding default.
const NOW = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const KNOWN = '201111222333@s.whatsapp.net';
const SLOT = NOW + 60 * MIN;

interface FakeEvent { startMs: number; endMs: number; organizer: string | null; attendees: Array<{ id: string | null; response: 'accepted' | 'declined' | 'tentative' | 'unknown' }> | null }

class PersonCalendar implements CalendarProvider {
  readonly name = 'person-fake';
  events: FakeEvent[] = [];
  filtersSeen: PersonFilter[] = [];
  constructor(private readonly now: () => number) {}
  async fetchBusy(range: { fromMs: number; toMs: number }, _signal?: AbortSignal,
    options?: { personFilter?: PersonFilter }): Promise<CalendarBusyResult> {
    const filter = options?.personFilter ?? OFF;
    this.filtersSeen.push(filter);
    const busy = this.events
      .filter(e => eventInvolvement({ organizer: e.organizer, attendees: e.attendees }, filter) !== 'excludes')
      .map(e => ({ startMs: Math.max(e.startMs, range.fromMs), endMs: Math.min(e.endMs, range.toMs) }))
      .filter(b => b.startMs < b.endMs);
    return { busy, syncedAtMs: this.now() };
  }
}

function ownerSetup() {
  const db = new Database(':memory:');
  const clock = NOW;
  const calendar = new PersonCalendar(() => clock);
  const writer = {
    createEvent: async (input: { eventId: string }) => ({ externalId: input.eventId, meetingUrl: null, meetingState: 'none' as const }),
    moveEvent: async (externalId: string) => ({ externalId, meetingUrl: null, meetingState: 'none' as const }),
    deleteEvent: async () => undefined,
  };
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => clock, {
    calendarFactory: () => ({ reader: calendar, writer }),
  });
  expect(agenda.configure(AGENDA_SCHEDULE)).toBe(true);
  return { agenda, calendar };
}

test('binding person filter: unrelated external events stop blocking listings and holds', async () => {
  const { agenda, calendar } = ownerSetup();
  expect(agenda.configureCalendar({ ...AGENDA_BINDING, personFilter: { enabled: true, persons: ['dr@example.com'] } })).toBe(true);
  calendar.events = [{ startMs: SLOT, endMs: SLOT + 30 * MIN, organizer: 'nurse@example.com', attendees: [] }];
  const listed = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(listed.calendar).toBe('verified');
  expect(listed.personFilter).toEqual(DR);
  expect(listed.slots.map(s => s.startMs)).toContain(SLOT);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  expect(held.appointment?.status).toBe('held');
  expect(calendar.filtersSeen.every(f => f.enabled)).toBe(true);

  // The same event involving the person blocks again, in listing and hold.
  calendar.events = [{ startMs: SLOT + 60 * MIN, endMs: SLOT + 90 * MIN, organizer: 'dr@example.com', attendees: [] }];
  const blocked = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT + 60 * MIN });
  expect(blocked.error).toBe('unavailable');
});

test('filter-off parity and unverifiable party data never widen availability', async () => {
  const { agenda, calendar } = ownerSetup();
  agenda.configureCalendar(AGENDA_BINDING);
  calendar.events = [{ startMs: SLOT, endMs: SLOT + 30 * MIN, organizer: 'nurse@example.com', attendees: [] }];
  const listed = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(listed.personFilter).toEqual(OFF);
  expect(listed.slots.map(s => s.startMs)).not.toContain(SLOT);

  agenda.configureCalendar({ ...AGENDA_BINDING, personFilter: { enabled: true, persons: ['dr@example.com'] } });
  calendar.events = [{ startMs: SLOT, endMs: SLOT + 30 * MIN, organizer: null, attendees: null }];
  const unverified = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(unverified.slots.map(s => s.startMs)).not.toContain(SLOT);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  expect(held.error).toBe('unavailable');
});

test('schedule override beats the binding filter and invalid overrides are refused', async () => {
  const { agenda, calendar } = ownerSetup();
  agenda.configureCalendar({ ...AGENDA_BINDING, personFilter: { enabled: true, persons: ['dr@example.com'] } });
  expect(agenda.configure({ ...AGENDA_SCHEDULE, personFilter: { enabled: true, persons: [] } })).toBe(false);
  expect(agenda.configure({ ...AGENDA_SCHEDULE, personFilter: { enabled: false, persons: [] } })).toBe(true);
  calendar.events = [{ startMs: SLOT, endMs: SLOT + 30 * MIN, organizer: 'nurse@example.com', attendees: [] }];
  const listed = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(listed.personFilter).toEqual(OFF);
  expect(listed.slots.map(s => s.startMs)).not.toContain(SLOT);
  expect(agenda.listSchedules()[0]?.personFilter).toEqual(OFF);
  // Clearing the override inherits the binding filter again.
  expect(agenda.configure({ ...AGENDA_SCHEDULE, personFilter: null })).toBe(true);
  const inherited = await agenda.slotsVerified('consult', 'p1', NOW, NOW + 4 * 60 * MIN);
  expect(inherited.personFilter).toEqual(DR);
  expect(inherited.slots.map(s => s.startMs)).toContain(SLOT);
});
