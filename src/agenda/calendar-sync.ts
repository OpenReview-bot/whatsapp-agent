import type { BusyInterval } from './slot-engine';
import { isRecord } from '../domain/sqlite-values';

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

export interface CalendarProvider {
  readonly name: string;
  fetchBusy(range: { fromMs: number; toMs: number }, signal?: AbortSignal): Promise<CalendarBusyResult>;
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

  async fetchBusy(range: { fromMs: number; toMs: number }, signal?: AbortSignal): Promise<CalendarBusyResult> {
    validateCalendarRange(range);
    signal?.throwIfAborted();
    const token = (await this.deps.getAccessToken(signal)).trim();
    signal?.throwIfAborted();
    if (!token) throw new Error('Calendar credential unavailable');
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
}

export class MicrosoftCalendarProvider implements CalendarProvider {
  readonly name = 'microsoft';
  constructor(private readonly deps: {
    fetchFn: FetchFn;
    getAccessToken: (signal?: AbortSignal) => Promise<string>;
    now?: () => number;
  }) {}

  async fetchBusy(range: { fromMs: number; toMs: number }, signal?: AbortSignal): Promise<CalendarBusyResult> {
    validateCalendarRange(range);
    signal?.throwIfAborted();
    const token = (await this.deps.getAccessToken(signal)).trim();
    signal?.throwIfAborted();
    if (!token) throw new Error('Calendar credential unavailable');
    const start = encodeURIComponent(new Date(range.fromMs).toISOString());
    const end = encodeURIComponent(new Date(range.toMs).toISOString());
    const response = await this.deps.fetchFn(
      `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${start}&endDateTime=${end}&$select=start,end,showAs&$top=250`,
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
      const interval = busyInterval(graphTime(entry.start), graphTime(entry.end), range);
      if (interval) busy.push(interval);
    }
    return { busy, syncedAtMs: (this.deps.now ?? Date.now)() };
  }
}
