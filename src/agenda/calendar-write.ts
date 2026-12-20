import { createHash } from 'node:crypto';

/**
 * Idempotent calendar write-back (#461). The local reservation is the booking
 * source of truth; the external calendar is a mirror the owner already lives
 * in. Every write carries a deterministic identity derived from the
 * appointment id, so retries converge instead of duplicating events:
 * Google accepts a client-chosen event id (a replayed insert answers 409,
 * which is success here) and Microsoft deduplicates on transactionId.
 * Event text stays minimal: service id + appointment id, never customer data.
 */

export interface CalendarEventInput {
  /** Deterministic external identity (agendaEventId of the appointment). */
  eventId: string;
  summary: string;
  description: string;
  startMs: number;
  endMs: number;
}

export interface CalendarWriter {
  createEvent(input: CalendarEventInput, signal?: AbortSignal): Promise<{ externalId: string }>;
  moveEvent(externalId: string, input: CalendarEventInput, signal?: AbortSignal): Promise<void>;
  deleteEvent(externalId: string, signal?: AbortSignal): Promise<void>;
}

/** Google event ids allow [a-v0-9]; a sha256 hex digest stays inside that set. */
export function agendaEventId(appointmentId: string): string {
  return 'wa' + createHash('sha256').update(appointmentId).digest('hex').slice(0, 40);
}

export function agendaEventInput(appointment: {
  id: string; serviceId: string; startMs: number; endMs: number;
}): CalendarEventInput {
  return {
    eventId: agendaEventId(appointment.id),
    summary: `WhatsApp appointment: ${appointment.serviceId}`,
    description: `Booked via WhatsApp (appointment ${appointment.id}).`,
    startMs: appointment.startMs,
    endMs: appointment.endMs,
  };
}

type FetchFn = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface CalendarWriterDeps {
  fetchFn: FetchFn;
  getAccessToken: (signal?: AbortSignal) => Promise<string>;
}

async function bearer(deps: CalendarWriterDeps, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const token = (await deps.getAccessToken(signal)).trim();
  signal?.throwIfAborted();
  if (!token) throw new Error('Calendar credential unavailable');
  return token;
}

export class GoogleCalendarWriter implements CalendarWriter {
  constructor(private readonly deps: CalendarWriterDeps & { calendarId: string }) {}

  private url(suffix: string): string {
    return `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.deps.calendarId)}/events${suffix}`;
  }

  private body(input: CalendarEventInput): string {
    return JSON.stringify({
      id: input.eventId,
      summary: input.summary,
      description: input.description,
      start: { dateTime: new Date(input.startMs).toISOString() },
      end: { dateTime: new Date(input.endMs).toISOString() },
    });
  }

  async createEvent(input: CalendarEventInput, signal?: AbortSignal): Promise<{ externalId: string }> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(this.url(''), {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: this.body(input),
    });
    // 409: the deterministic id already exists — a retried write, not a conflict.
    if (response.ok || response.status === 409) return { externalId: input.eventId };
    throw new Error(`Google event create failed: ${response.status}`);
  }

  async moveEvent(externalId: string, input: CalendarEventInput, signal?: AbortSignal): Promise<void> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(this.url(`/${encodeURIComponent(externalId)}`), {
      method: 'PATCH', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        start: { dateTime: new Date(input.startMs).toISOString() },
        end: { dateTime: new Date(input.endMs).toISOString() },
      }),
    });
    if (response.status === 404) {
      await this.createEvent(input, signal);
      return;
    }
    if (!response.ok) throw new Error(`Google event move failed: ${response.status}`);
  }

  async deleteEvent(externalId: string, signal?: AbortSignal): Promise<void> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(this.url(`/${encodeURIComponent(externalId)}`), {
      method: 'DELETE', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}` },
    });
    if (response.ok || response.status === 404 || response.status === 410) return;
    throw new Error(`Google event delete failed: ${response.status}`);
  }
}

export class MicrosoftCalendarWriter implements CalendarWriter {
  constructor(private readonly deps: CalendarWriterDeps) {}

  private body(input: CalendarEventInput): string {
    return JSON.stringify({
      subject: input.summary,
      body: { contentType: 'text', content: input.description },
      start: { dateTime: new Date(input.startMs).toISOString(), timeZone: 'UTC' },
      end: { dateTime: new Date(input.endMs).toISOString(), timeZone: 'UTC' },
      transactionId: input.eventId,
    });
  }

  async createEvent(input: CalendarEventInput, signal?: AbortSignal): Promise<{ externalId: string }> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn('https://graph.microsoft.com/v1.0/me/events', {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: this.body(input),
    });
    if (!response.ok) throw new Error(`Microsoft event create failed: ${response.status}`);
    const payload: unknown = await response.json().catch(() => null);
    const id = typeof payload === 'object' && payload !== null && 'id' in payload
      ? (payload as { id?: unknown }).id : undefined;
    if (typeof id !== 'string' || !id) throw new Error('Microsoft event create returned no id');
    return { externalId: id };
  }

  async moveEvent(externalId: string, input: CalendarEventInput, signal?: AbortSignal): Promise<void> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(
      `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(externalId)}`, {
        method: 'PATCH', redirect: 'error', signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          start: { dateTime: new Date(input.startMs).toISOString(), timeZone: 'UTC' },
          end: { dateTime: new Date(input.endMs).toISOString(), timeZone: 'UTC' },
        }),
      });
    if (response.status === 404) {
      await this.createEvent(input, signal);
      return;
    }
    if (!response.ok) throw new Error(`Microsoft event move failed: ${response.status}`);
  }

  async deleteEvent(externalId: string, signal?: AbortSignal): Promise<void> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(
      `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(externalId)}`, {
        method: 'DELETE', redirect: 'error', signal,
        headers: { authorization: `Bearer ${token}` },
      });
    if (response.ok || response.status === 404) return;
    throw new Error(`Microsoft event delete failed: ${response.status}`);
  }
}
