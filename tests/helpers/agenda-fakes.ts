import type { BusyInterval } from '../../src/agenda/slot-engine';
import type { CalendarBusyResult, CalendarProvider } from '../../src/agenda/calendar-sync';
import type { CalendarEventInput, CalendarWriteResult, CalendarWriter } from '../../src/agenda/calendar-write';
import type { CalendarBinding, CalendarBindingClient } from '../../src/agenda/calendar-binding';

/** Controllable in-memory calendar: reader + writer over one event map. */
export class FakeCalendar implements CalendarProvider, CalendarWriter {
  readonly name = 'fake';
  busy: BusyInterval[] = [];
  failRead = false;
  staleRead = false;
  failWrites = 0;
  failDeletes = 0;
  reads = 0;
  creates = 0;
  readonly events = new Map<string, { startMs: number; endMs: number; summary: string }>();

  constructor(private readonly now: () => number) {}

  async fetchBusy(range: { fromMs: number; toMs: number }): Promise<CalendarBusyResult> {
    this.reads++;
    if (this.failRead) throw new Error('provider unavailable');
    const fromEvents: BusyInterval[] = [...this.events.values()]
      .map(e => ({ startMs: e.startMs, endMs: e.endMs }));
    const busy = [...this.busy, ...fromEvents]
      .map(b => ({ startMs: Math.max(b.startMs, range.fromMs), endMs: Math.min(b.endMs, range.toMs) }))
      .filter(b => b.startMs < b.endMs);
    return { busy, syncedAtMs: this.staleRead ? this.now() - 120_000 : this.now() };
  }

  meetingRefused = false;

  async createEvent(input: CalendarEventInput): Promise<CalendarWriteResult> {
    this.creates++;
    if (this.failWrites > 0) {
      this.failWrites--;
      throw new Error('write failed');
    }
    if (!this.events.has(input.eventId)) {
      this.events.set(input.eventId, { startMs: input.startMs, endMs: input.endMs, summary: input.summary });
    }
    if (!input.requestMeeting) return { externalId: input.eventId, meetingUrl: null, meetingState: 'none' };
    return this.meetingRefused
      ? { externalId: input.eventId, meetingUrl: null, meetingState: 'unavailable' }
      : { externalId: input.eventId, meetingUrl: 'https://meet.google.com/fake-link', meetingState: 'created' };
  }

  async moveEvent(externalId: string, input: CalendarEventInput): Promise<CalendarWriteResult> {
    if (this.failWrites > 0) {
      this.failWrites--;
      throw new Error('move failed');
    }
    if (!this.events.has(externalId)) return this.createEvent(input);
    this.events.set(externalId, { startMs: input.startMs, endMs: input.endMs, summary: input.summary });
    return { externalId, meetingUrl: null, meetingState: 'none' };
  }

  async deleteEvent(externalId: string): Promise<void> {
    if (this.failDeletes > 0) {
      this.failDeletes--;
      throw new Error('delete failed');
    }
    this.events.delete(externalId);
  }
}

export function fakeCalendarFactory(calendar: FakeCalendar) {
  return (_binding: CalendarBinding): CalendarBindingClient => ({ reader: calendar, writer: calendar });
}

export const AGENDA_SCHEDULE = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 1: [{ start: '09:00', end: '12:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 10, minLeadMin: 0, horizonDays: 7,
};

export const AGENDA_BINDING = {
  providerId: 'p1', kind: 'google', calendarId: 'owner@example.com',
  tokenEnv: 'WA_TEST_CALENDAR_TOKEN', writeEnabled: true,
};
