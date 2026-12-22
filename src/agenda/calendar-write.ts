import { createHash } from 'node:crypto';
import { isRecord } from '../domain/sqlite-values';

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
  /** Ask the provider to mint a Meet/Teams join link on the event (#461). */
  requestMeeting?: boolean;
}

/**
 * Meeting outcome of a write. `created` carries a validated join URL;
 * `unavailable` means the event exists but the provider refused or omitted
 * conferencing (fail-soft: the booking stands, the state stays honest);
 * `none` means no meeting was requested, or a move kept the existing link.
 */
export type MeetingState = 'created' | 'unavailable' | 'none';

export interface CalendarWriteResult {
  externalId: string;
  meetingUrl: string | null;
  meetingState: MeetingState;
}

export interface CalendarWriter {
  createEvent(input: CalendarEventInput, signal?: AbortSignal): Promise<CalendarWriteResult>;
  moveEvent(externalId: string, input: CalendarEventInput, signal?: AbortSignal): Promise<CalendarWriteResult>;
  deleteEvent(externalId: string, signal?: AbortSignal): Promise<void>;
}

/** Join URLs are provider-minted but still untrusted input: https only, no credentials, provider host only. */
export function validMeetingUrl(kind: 'google' | 'microsoft', value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (kind === 'google') return url.hostname === 'meet.google.com';
  return url.hostname === 'teams.microsoft.com' || url.hostname.endsWith('.teams.microsoft.com');
}

function meetingFrom(kind: 'google' | 'microsoft', candidate: unknown): CalendarWriteResult['meetingUrl'] {
  return validMeetingUrl(kind, candidate) ? candidate : null;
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

  private body(input: CalendarEventInput, withMeeting: boolean): string {
    return JSON.stringify({
      id: input.eventId,
      summary: input.summary,
      description: input.description,
      start: { dateTime: new Date(input.startMs).toISOString() },
      end: { dateTime: new Date(input.endMs).toISOString() },
      ...(withMeeting ? {
        conferenceData: {
          createRequest: {
            requestId: input.eventId,
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
      } : {}),
    });
  }

  private meetUrl(payload: unknown): string | null {
    if (!isRecord(payload)) return null;
    const direct = meetingFrom('google', payload.hangoutLink);
    if (direct) return direct;
    if (!isRecord(payload.conferenceData)) return null;
    const entryPoints = payload.conferenceData.entryPoints;
    if (!Array.isArray(entryPoints)) return null;
    for (const entry of entryPoints) {
      if (!isRecord(entry) || entry.entryPointType !== 'video') continue;
      const uri = meetingFrom('google', entry.uri);
      if (uri) return uri;
    }
    return null;
  }

  private async insert(input: CalendarEventInput, withMeeting: boolean, signal?: AbortSignal):
    Promise<{ status: number; payload: unknown }> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(this.url(withMeeting ? '?conferenceDataVersion=1' : ''), {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: this.body(input, withMeeting),
    });
    return { status: response.status, payload: response.ok ? await response.json().catch(() => null) : null };
  }

  /** A 409 replay already minted the conference; read it back instead of guessing. */
  private async recoverMeetUrl(externalId: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const token = await bearer(this.deps, signal);
      const response = await this.deps.fetchFn(this.url(`/${encodeURIComponent(externalId)}`), {
        method: 'GET', redirect: 'error', signal,
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) return null;
      return this.meetUrl(await response.json().catch(() => null));
    } catch {
      return null;
    }
  }

  async createEvent(input: CalendarEventInput, signal?: AbortSignal): Promise<CalendarWriteResult> {
    const wantMeeting = input.requestMeeting === true;
    const first = await this.insert(input, wantMeeting, signal);
    // 409: the deterministic id already exists — a retried write, not a conflict.
    if (first.status === 409) {
      if (!wantMeeting) return { externalId: input.eventId, meetingUrl: null, meetingState: 'none' };
      const recovered = await this.recoverMeetUrl(input.eventId, signal);
      return recovered
        ? { externalId: input.eventId, meetingUrl: recovered, meetingState: 'created' }
        : { externalId: input.eventId, meetingUrl: null, meetingState: 'unavailable' };
    }
    if (first.status >= 200 && first.status < 300) {
      if (!wantMeeting) return { externalId: input.eventId, meetingUrl: null, meetingState: 'none' };
      const url = this.meetUrl(first.payload);
      return url
        ? { externalId: input.eventId, meetingUrl: url, meetingState: 'created' }
        : { externalId: input.eventId, meetingUrl: null, meetingState: 'unavailable' };
    }
    if (wantMeeting) {
      // Conferencing refused (scope/policy): the event matters more than the
      // link, so fall back to a plain create and report the link honestly.
      const plain = await this.insert(input, false, signal);
      if ((plain.status >= 200 && plain.status < 300) || plain.status === 409) {
        return { externalId: input.eventId, meetingUrl: null, meetingState: 'unavailable' };
      }
      throw new Error(`Google event create failed: ${plain.status}`);
    }
    throw new Error(`Google event create failed: ${first.status}`);
  }

  async moveEvent(externalId: string, input: CalendarEventInput, signal?: AbortSignal): Promise<CalendarWriteResult> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn(this.url(`/${encodeURIComponent(externalId)}`), {
      method: 'PATCH', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        start: { dateTime: new Date(input.startMs).toISOString() },
        end: { dateTime: new Date(input.endMs).toISOString() },
      }),
    });
    if (response.status === 404) return this.createEvent(input, signal);
    if (!response.ok) throw new Error(`Google event move failed: ${response.status}`);
    // A time-only patch keeps the existing conference; the caller keeps its link.
    return { externalId, meetingUrl: null, meetingState: 'none' };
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

  private body(input: CalendarEventInput, withMeeting: boolean): string {
    return JSON.stringify({
      subject: input.summary,
      body: { contentType: 'text', content: input.description },
      start: { dateTime: new Date(input.startMs).toISOString(), timeZone: 'UTC' },
      end: { dateTime: new Date(input.endMs).toISOString(), timeZone: 'UTC' },
      transactionId: input.eventId,
      ...(withMeeting ? { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' } : {}),
    });
  }

  private async insert(input: CalendarEventInput, withMeeting: boolean, signal?: AbortSignal):
    Promise<{ status: number; payload: unknown }> {
    const token = await bearer(this.deps, signal);
    const response = await this.deps.fetchFn('https://graph.microsoft.com/v1.0/me/events', {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: this.body(input, withMeeting),
    });
    return { status: response.status, payload: response.ok ? await response.json().catch(() => null) : null };
  }

  private parseCreated(payload: unknown, wantMeeting: boolean): CalendarWriteResult {
    if (!isRecord(payload) || typeof payload.id !== 'string' || !payload.id) {
      throw new Error('Microsoft event create returned no id');
    }
    if (!wantMeeting) return { externalId: payload.id, meetingUrl: null, meetingState: 'none' };
    const url = isRecord(payload.onlineMeeting) ? meetingFrom('microsoft', payload.onlineMeeting.joinUrl) : null;
    return url
      ? { externalId: payload.id, meetingUrl: url, meetingState: 'created' }
      : { externalId: payload.id, meetingUrl: null, meetingState: 'unavailable' };
  }

  async createEvent(input: CalendarEventInput, signal?: AbortSignal): Promise<CalendarWriteResult> {
    const wantMeeting = input.requestMeeting === true;
    const first = await this.insert(input, wantMeeting, signal);
    if (first.status >= 200 && first.status < 300) return this.parseCreated(first.payload, wantMeeting);
    if (wantMeeting) {
      // Teams refused (scope/policy): keep the event, report the link honestly.
      const plain = await this.insert(input, false, signal);
      if (plain.status >= 200 && plain.status < 300) {
        return { ...this.parseCreated(plain.payload, false), meetingState: 'unavailable' };
      }
      throw new Error(`Microsoft event create failed: ${plain.status}`);
    }
    throw new Error(`Microsoft event create failed: ${first.status}`);
  }

  async moveEvent(externalId: string, input: CalendarEventInput, signal?: AbortSignal): Promise<CalendarWriteResult> {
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
    if (response.status === 404) return this.createEvent(input, signal);
    if (!response.ok) throw new Error(`Microsoft event move failed: ${response.status}`);
    return { externalId, meetingUrl: null, meetingState: 'none' };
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
