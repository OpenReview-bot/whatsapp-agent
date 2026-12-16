import type { BusyInterval } from './slot-engine';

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
  fetchBusy(range: { fromMs: number; toMs: number }): Promise<CalendarBusyResult>;
}

export function isSyncStale(syncedAtMs: number, nowMs: number, staleAfterMs: number): boolean {
  return !Number.isFinite(syncedAtMs) || syncedAtMs <= 0 || nowMs - syncedAtMs > staleAfterMs;
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class GoogleCalendarProvider implements CalendarProvider {
  readonly name = 'google';
  constructor(private readonly deps: {
    fetchFn: FetchFn;
    getAccessToken: () => Promise<string>;
    calendarId: string;
    now?: () => number;
  }) {}

  async fetchBusy(range: { fromMs: number; toMs: number }): Promise<CalendarBusyResult> {
    const token = await this.deps.getAccessToken();
    const response = await this.deps.fetchFn('https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        timeMin: new Date(range.fromMs).toISOString(),
        timeMax: new Date(range.toMs).toISOString(),
        items: [{ id: this.deps.calendarId }],
      }),
    });
    if (!response.ok) throw new Error(`Google freeBusy failed: ${response.status}`);
    const payload: unknown = await response.json();
    const busy: BusyInterval[] = [];
    if (isRecord(payload) && isRecord(payload.calendars)) {
      const calendar = payload.calendars[this.deps.calendarId];
      if (isRecord(calendar) && Array.isArray(calendar.busy)) {
        for (const entry of calendar.busy) {
          if (!isRecord(entry)) continue;
          const startMs = typeof entry.start === 'string' ? Date.parse(entry.start) : Number.NaN;
          const endMs = typeof entry.end === 'string' ? Date.parse(entry.end) : Number.NaN;
          if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) busy.push({ startMs, endMs });
        }
      }
    }
    return { busy, syncedAtMs: (this.deps.now ?? Date.now)() };
  }
}

export class MicrosoftCalendarProvider implements CalendarProvider {
  readonly name = 'microsoft';
  constructor(private readonly deps: {
    fetchFn: FetchFn;
    getAccessToken: () => Promise<string>;
    now?: () => number;
  }) {}

  async fetchBusy(range: { fromMs: number; toMs: number }): Promise<CalendarBusyResult> {
    const token = await this.deps.getAccessToken();
    const start = encodeURIComponent(new Date(range.fromMs).toISOString());
    const end = encodeURIComponent(new Date(range.toMs).toISOString());
    const response = await this.deps.fetchFn(
      `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${start}&endDateTime=${end}&$select=start,end,showAs&$top=250`,
      { method: 'GET', headers: { authorization: `Bearer ${token}` } },
    );
    if (!response.ok) throw new Error(`Microsoft calendarView failed: ${response.status}`);
    const payload: unknown = await response.json();
    const busy: BusyInterval[] = [];
    if (isRecord(payload) && Array.isArray(payload.value)) {
      for (const entry of payload.value) {
        if (!isRecord(entry) || entry.showAs === 'free') continue;
        const startMs = isRecord(entry.start) && typeof entry.start.dateTime === 'string' ? Date.parse(entry.start.dateTime) : Number.NaN;
        const endMs = isRecord(entry.end) && typeof entry.end.dateTime === 'string' ? Date.parse(entry.end.dateTime) : Number.NaN;
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) busy.push({ startMs, endMs });
      }
    }
    return { busy, syncedAtMs: (this.deps.now ?? Date.now)() };
  }
}
