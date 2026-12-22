import type { BusyInterval } from './slot-engine';
import { isRecord } from '../domain/sqlite-values';
import {
  eventInvolvement, normalizePersonId, PERSON_FILTER_OFF,
  type EventParties, type EventParty, type PartyResponse, type PersonFilter,
} from './person-filter';

/**
 * External calendar sync behind one provider interface. Google ships first,
 * Microsoft second; both are thin free/busy readers over an injected fetch so
 * tests never touch the network. Freshness is the contract that matters:
 * callers must fail closed to "the owner will confirm" when the last sync is
 * stale, never offer a slot they cannot verify.
 */

export interface CalendarBusyResult {
  busy: BusyInterval[];
  syncedAtMs: number;
}

export interface CalendarReadOptions {
  /**
   * Cross-provider person filter (#461): when enabled, readers switch to
   * attendee-bearing reads and drop only events that verifiably involve
   * none of the configured persons. Absent/off keeps the lean busy read.
   */
  personFilter?: PersonFilter;
}

export interface CalendarProvider {
  readonly name: string;
  fetchBusy(range: { fromMs: number; toMs: number }, signal?: AbortSignal,
    options?: CalendarReadOptions): Promise<CalendarBusyResult>;
}

export function isSyncStale(syncedAtMs: number, nowMs: number, staleAfterMs: number): boolean {
  return !Number.isSafeInteger(syncedAtMs) || !Number.isSafeInteger(nowMs) || syncedAtMs <= 0 ||
    nowMs < syncedAtMs || !Number.isSafeInteger(staleAfterMs) || staleAfterMs <= 0 || nowMs - syncedAtMs >= staleAfterMs;
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

const MAX_RANGE_MS = 7 * 86_400_000;
const MAX_BUSY_ENTRIES = 250;
/** Filtered Google reads page events.list; past this many pages the read is unverified. */
const MAX_EVENT_PAGES = 4;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/u;
const UTC_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?$/u;

export function validateCalendarRange(range: { fromMs: number; toMs: number }): void {
  if (!Number.isSafeInteger(range.fromMs) || !Number.isSafeInteger(range.toMs) ||
      range.fromMs <= 0 || range.toMs <= range.fromMs || range.toMs - range.fromMs > MAX_RANGE_MS ||
      range.toMs > Date.UTC(9998, 0, 1)) throw new Error('Invalid calendar range');
}

function parseAbsolute(value: unknown): number {
  return typeof value === 'string' && WITH_OFFSET.test(value) ? Date.parse(value) : Number.NaN;
}

function graphTime(value: unknown): number {
  if (!isRecord(value) || typeof value.dateTime !== 'string') return Number.NaN;
  if (WITH_OFFSET.test(value.dateTime)) return Date.parse(value.dateTime);
  if ((value.timeZone === 'UTC' || value.timeZone === 'Etc/UTC') && UTC_CLOCK.test(value.dateTime)) {
    return Date.parse(value.dateTime + 'Z');
  }
  return Number.NaN;
}

function busyInterval(startMs: number, endMs: number, range: { fromMs: number; toMs: number }): BusyInterval | undefined {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error('Invalid calendar interval');
  }
  const start = Math.max(startMs, range.fromMs);
  const end = Math.min(endMs, range.toMs);
  return start < end ? { startMs: start, endMs: end } : undefined;
}

export class GoogleCalendarProvider implements CalendarProvider {
  readonly name = 'google';
  constructor(private readonly deps: {
    fetchFn: FetchFn;
    getAccessToken: (signal?: AbortSignal) => Promise<string>;
    calendarId: string;
    now?: () => number;
  }) {}

  async fetchBusy(range: { fromMs: number; toMs: number }, signal?: AbortSignal,
    options?: CalendarReadOptions): Promise<CalendarBusyResult> {
    validateCalendarRange(range);
    signal?.throwIfAborted();
    const token = (await this.deps.getAccessToken(signal)).trim();
    signal?.throwIfAborted();
    if (!token) throw new Error('Calendar credential unavailable');
    const filter = options?.personFilter ?? PERSON_FILTER_OFF;
    // freeBusy carries no attendees, so a filtered read must list events
    // (needs the calendar.events scope the OAuth acquisition requests).
    if (filter.enabled) return this.fetchBusyFiltered(range, token, filter, signal);
    const response = await this.deps.fetchFn('https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        timeMin: new Date(range.fromMs).toISOString(),
        timeMax: new Date(range.toMs).toISOString(),
        items: [{ id: this.deps.calendarId }],
      }),
    });
    if (!response.ok) throw new Error(`Google freeBusy failed: ${response.status}`);
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isRecord(payload.calendars)) throw new Error('Unverified Google availability');
    const min = parseAbsolute(payload.timeMin);
    const max = parseAbsolute(payload.timeMax);
    const calendar = Object.hasOwn(payload.calendars, this.deps.calendarId) ? payload.calendars[this.deps.calendarId] : undefined;
    if (!Number.isFinite(min) || !Number.isFinite(max) || min > range.fromMs || max < range.toMs ||
        !isRecord(calendar) || !Array.isArray(calendar.busy) || calendar.busy.length > MAX_BUSY_ENTRIES ||
        (calendar.errors !== undefined && (!Array.isArray(calendar.errors) || calendar.errors.length > 0))) {
      throw new Error('Unverified Google availability');
    }
    const busy: BusyInterval[] = [];
    for (const entry of calendar.busy) {
      if (!isRecord(entry)) throw new Error('Invalid Google busy entry');
      const interval = busyInterval(parseAbsolute(entry.start), parseAbsolute(entry.end), range);
      if (interval) busy.push(interval);
    }
    return { busy, syncedAtMs: (this.deps.now ?? Date.now)() };
  }

  /**
   * Person-filtered read over events.list (singleEvents expands recurrences).
   * Cancelled and transparent (free) events never block; every other event
   * blocks unless its party data verifiably excludes every filtered person.
   * All-day events carry date-only bounds (end exclusive) read as UTC days.
   */
  private async fetchBusyFiltered(range: { fromMs: number; toMs: number }, token: string,
    filter: PersonFilter, signal?: AbortSignal): Promise<CalendarBusyResult> {
    const busy: BusyInterval[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      signal?.throwIfAborted();
      const params = new URLSearchParams({
        timeMin: new Date(range.fromMs).toISOString(),
        timeMax: new Date(range.toMs).toISOString(),
        singleEvents: 'true', orderBy: 'startTime', maxResults: String(MAX_BUSY_ENTRIES),
      });
      if (pageToken !== undefined) params.set('pageToken', pageToken);
      const response = await this.deps.fetchFn(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.deps.calendarId)}/events?${params}`,
        { method: 'GET', redirect: 'error', signal, headers: { authorization: `Bearer ${token}` } },
      );
      if (!response.ok) throw new Error(`Google events failed: ${response.status}`);
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload.items) || payload.items.length > MAX_BUSY_ENTRIES ||
          (payload.nextPageToken !== undefined && typeof payload.nextPageToken !== 'string')) {
        throw new Error('Unverified Google availability');
      }
      for (const item of payload.items) {
        const interval = googleEventBusy(item, range, filter);
        if (interval) busy.push(interval);
      }
      if (payload.nextPageToken === undefined) {
        return { busy, syncedAtMs: (this.deps.now ?? Date.now)() };
      }
      pageToken = payload.nextPageToken;
    }
    throw new Error('Unverified Google availability');
  }
}

function googleEventTime(value: unknown): number {
  if (!isRecord(value)) return Number.NaN;
  if (typeof value.dateTime === 'string') return parseAbsolute(value.dateTime);
  if (typeof value.date === 'string' && DATE_ONLY.test(value.date)) {
    const ms = Date.parse(`${value.date}T00:00:00Z`);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  return Number.NaN;
}

function googleResponse(value: unknown): PartyResponse {
  if (value === 'accepted') return 'accepted';
  if (value === 'tentative') return 'tentative';
  if (value === 'declined') return 'declined';
  return 'unknown';
}

function googleEventParties(item: Record<string, unknown>): EventParties {
  const organizer = isRecord(item.organizer) ? normalizePersonId(item.organizer.email) : null;
  if (item.attendees === undefined) return { organizer, attendees: [] };
  if (!Array.isArray(item.attendees)) return { organizer, attendees: null };
  const attendees: EventParty[] = item.attendees.flatMap(entry => {
    if (!isRecord(entry)) return [{ id: null, response: 'unknown' }];
    // Rooms/resources are not persons; they neither involve nor taint.
    if (entry.resource === true) return [];
    return [{ id: normalizePersonId(entry.email), response: googleResponse(entry.responseStatus) }];
  });
  return { organizer, attendees };
}

function googleEventBusy(item: unknown, range: { fromMs: number; toMs: number },
  filter: PersonFilter): BusyInterval | undefined {
  if (!isRecord(item)) throw new Error('Invalid Google event entry');
  if (item.status === 'cancelled') return undefined;
  if (item.status !== 'confirmed' && item.status !== 'tentative') {
    throw new Error('Unverified Google availability');
  }
  if (item.transparency === 'transparent') return undefined;
  if (item.transparency !== undefined && item.transparency !== 'opaque') {
    throw new Error('Unverified Google availability');
  }
  const interval = busyInterval(googleEventTime(item.start), googleEventTime(item.end), range);
  if (!interval) return undefined;
  return eventInvolvement(googleEventParties(item), filter) === 'excludes' ? undefined : interval;
}

export class MicrosoftCalendarProvider implements CalendarProvider {
  readonly name = 'microsoft';
  constructor(private readonly deps: {
    fetchFn: FetchFn;
    getAccessToken: (signal?: AbortSignal) => Promise<string>;
    now?: () => number;
  }) {}

  async fetchBusy(range: { fromMs: number; toMs: number }, signal?: AbortSignal,
    options?: CalendarReadOptions): Promise<CalendarBusyResult> {
    validateCalendarRange(range);
    signal?.throwIfAborted();
    const token = (await this.deps.getAccessToken(signal)).trim();
    signal?.throwIfAborted();
    if (!token) throw new Error('Calendar credential unavailable');
    const filter = options?.personFilter ?? PERSON_FILTER_OFF;
    const start = encodeURIComponent(new Date(range.fromMs).toISOString());
    const end = encodeURIComponent(new Date(range.toMs).toISOString());
    // A filtered read also selects the party data the filter decides on.
    const select = filter.enabled
      ? 'start,end,showAs,attendees,organizer,isOrganizer,isCancelled'
      : 'start,end,showAs';
    const response = await this.deps.fetchFn(
      `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${start}&endDateTime=${end}&$select=${select}&$top=250`,
      { method: 'GET', redirect: 'error', signal, headers: { authorization: `Bearer ${token}`, prefer: 'outlook.timezone="UTC"' } },
    );
    if (!response.ok) throw new Error(`Microsoft calendarView failed: ${response.status}`);
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.value) || payload.value.length > MAX_BUSY_ENTRIES ||
        Object.hasOwn(payload, '@odata.nextLink')) throw new Error('Incomplete Microsoft availability');
    const busy: BusyInterval[] = [];
    for (const entry of payload.value) {
      if (!isRecord(entry)) throw new Error('Invalid Microsoft calendar entry');
      if (entry.showAs === 'free') continue;
      if (entry.showAs !== 'tentative' && entry.showAs !== 'busy' && entry.showAs !== 'oof' &&
          entry.showAs !== 'workingElsewhere') throw new Error('Unverified Microsoft availability');
      if (filter.enabled) {
        if (entry.isCancelled !== undefined && typeof entry.isCancelled !== 'boolean') {
          throw new Error('Unverified Microsoft availability');
        }
        if (entry.isCancelled === true) continue;
        if (eventInvolvement(microsoftEventParties(entry), filter) === 'excludes') continue;
      }
      const interval = busyInterval(graphTime(entry.start), graphTime(entry.end), range);
      if (interval) busy.push(interval);
    }
    return { busy, syncedAtMs: (this.deps.now ?? Date.now)() };
  }
}

function microsoftResponse(value: unknown): PartyResponse {
  if (!isRecord(value)) return 'unknown';
  if (value.response === 'accepted' || value.response === 'organizer') return 'accepted';
  if (value.response === 'tentativelyAccepted') return 'tentative';
  if (value.response === 'declined') return 'declined';
  return 'unknown';
}

function microsoftPartyId(value: unknown): string | null {
  return isRecord(value) && isRecord(value.emailAddress)
    ? normalizePersonId(value.emailAddress.address) : null;
}

function microsoftEventParties(entry: Record<string, unknown>): EventParties {
  const organizer = microsoftPartyId(entry.organizer);
  if (entry.attendees === undefined) return { organizer, attendees: [] };
  if (!Array.isArray(entry.attendees)) return { organizer, attendees: null };
  const attendees: EventParty[] = entry.attendees.flatMap(attendee => {
    if (!isRecord(attendee)) return [{ id: null, response: 'unknown' }];
    // Rooms/resources are not persons; they neither involve nor taint.
    if (attendee.type === 'resource') return [];
    return [{ id: microsoftPartyId(attendee), response: microsoftResponse(attendee.status) }];
  });
  return { organizer, attendees };
}
