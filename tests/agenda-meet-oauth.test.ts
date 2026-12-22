import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { GoogleCalendarWriter, MicrosoftCalendarWriter, agendaEventInput, validMeetingUrl } from '../src/agenda/calendar-write';
import { OAuthTokenProvider, CalendarCredentialError } from '../src/agenda/oauth-token';
import { parseCalendarBinding, defaultCalendarFactory } from '../src/agenda/calendar-binding';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';
import { isRecord } from '../src/domain/sqlite-values';

// #461 remainder: Meet/Teams link lifecycle + OAuth refresh flow.
// All provider traffic runs over injected fake transports; no network, and
// dummy secrets are built dynamically (BK-AI-SEC-001).

const NOW = Date.parse('2026-12-21T08:00:00Z'); // Monday
const MIN = 60_000;
const KNOWN = '201111222333@s.whatsapp.net';
const SLOT = NOW + 60 * MIN;
const TOKEN = ['ya29', 'dummy', 'access'].join('-');
const REFRESH = ['1//0', 'dummy', 'refresh'].join('-');
const CLIENT_ID = ['dummy', 'client', 'id'].join('-');
const CLIENT_SECRET = ['GOCSPX', 'dummy', 'secret'].join('-');

type FetchCall = { url: string; method: string; body?: string; headers: Record<string, string> };
type FakeResponse = { ok: boolean; status: number; json(): Promise<unknown> };

function jsonResponse(status: number, payload: unknown): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function input(requestMeeting: boolean) {
  return { ...agendaEventInput({ id: 'appt-1', serviceId: 'consult', startMs: SLOT, endMs: SLOT + 30 * MIN }), requestMeeting };
}

test('google writer requests a Meet conference and returns the validated link', async () => {
  const calls: FetchCall[] = [];
  const writer = new GoogleCalendarWriter({
    calendarId: 'owner@example.com',
    getAccessToken: async () => TOKEN,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body, headers: init.headers });
      return jsonResponse(200, {
        id: 'x',
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] },
      });
    },
  });
  const result = await writer.createEvent(input(true));
  expect(result.meetingState).toBe('created');
  expect(result.meetingUrl).toBe('https://meet.google.com/abc-defg-hij');
  expect(calls[0]?.url).toContain('conferenceDataVersion=1');
  const body: unknown = JSON.parse(calls[0]?.body ?? '{}');
  if (!isRecord(body) || !isRecord(body.conferenceData) || !isRecord(body.conferenceData.createRequest) ||
      !isRecord(body.conferenceData.createRequest.conferenceSolutionKey)) throw new Error('missing conferenceData');
  expect(body.conferenceData.createRequest.conferenceSolutionKey.type).toBe('hangoutsMeet');
  expect(body.conferenceData.createRequest.requestId).toBe(result.externalId);
  expect(JSON.stringify(body)).not.toContain(KNOWN);
});

test('google writer recovers the Meet link on a 409 replay and falls back honestly when conferencing is refused', async () => {
  let mode: 'replay' | 'refused' = 'replay';
  const calls: FetchCall[] = [];
  const writer = new GoogleCalendarWriter({
    calendarId: 'owner@example.com',
    getAccessToken: async () => TOKEN,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body, headers: init.headers });
      if (mode === 'replay') {
        if (init.method === 'POST') return jsonResponse(409, {});
        return jsonResponse(200, { hangoutLink: 'https://meet.google.com/replayed-link' });
      }
      // Conferencing refused (scope): the conference POST fails, plain create succeeds.
      if ((init.body ?? '').includes('conferenceData')) return jsonResponse(403, {});
      return jsonResponse(200, { id: 'plain' });
    },
  });
  const replayed = await writer.createEvent(input(true));
  expect(replayed.meetingState).toBe('created');
  expect(replayed.meetingUrl).toBe('https://meet.google.com/replayed-link');

  mode = 'refused';
  const refused = await writer.createEvent(input(true));
  expect(refused.meetingState).toBe('unavailable');
  expect(refused.meetingUrl).toBeNull();
  expect(refused.externalId).toBeTruthy();
});

test('microsoft writer requests a Teams meeting and rejects untrusted join URLs', async () => {
  let joinUrl = 'https://teams.microsoft.com/l/meetup-join/abc';
  const calls: FetchCall[] = [];
  const writer = new MicrosoftCalendarWriter({
    getAccessToken: async () => TOKEN,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body, headers: init.headers });
      return jsonResponse(201, { id: 'ms-1', onlineMeeting: { joinUrl } });
    },
  });
  const created = await writer.createEvent(input(true));
  expect(created.meetingState).toBe('created');
  expect(created.meetingUrl).toBe(joinUrl);
  const body: unknown = JSON.parse(calls[0]?.body ?? '{}');
  if (!isRecord(body)) throw new Error('missing body');
  expect(body.isOnlineMeeting).toBe(true);
  expect(body.onlineMeetingProvider).toBe('teamsForBusiness');

  joinUrl = 'https://evil.example.com/phish';
  const rejected = await writer.createEvent(input(true));
  expect(rejected.meetingState).toBe('unavailable');
  expect(rejected.meetingUrl).toBeNull();

  expect(validMeetingUrl('google', 'https://meet.google.com/x')).toBe(true);
  expect(validMeetingUrl('google', 'http://meet.google.com/x')).toBe(false);
  expect(validMeetingUrl('google', 'https://meet.google.com.evil.example/x')).toBe(false);
  expect(validMeetingUrl('microsoft', 'https://teams.microsoft.com/l/meetup-join/x')).toBe(true);
  expect(validMeetingUrl('microsoft', 'https://user:pass@teams.microsoft.com/x')).toBe(false);
  expect(validMeetingUrl('microsoft', 'not a url')).toBe(false);
});

test('writers without a meeting request keep the plain #647 behaviour', async () => {
  const calls: FetchCall[] = [];
  const writer = new GoogleCalendarWriter({
    calendarId: 'owner@example.com',
    getAccessToken: async () => TOKEN,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body, headers: init.headers });
      return jsonResponse(200, { id: 'plain' });
    },
  });
  const result = await writer.createEvent(input(false));
  expect(result.meetingState).toBe('none');
  expect(result.meetingUrl).toBeNull();
  expect(calls[0]?.url).not.toContain('conferenceDataVersion');
});

test('oauth provider exchanges the refresh token, caches until expiry, and single-flights', async () => {
  let clock = NOW;
  let exchanges = 0;
  const bodies: string[] = [];
  const provider = new OAuthTokenProvider({
    kind: 'google',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    env: { WA_CAL_REFRESH: REFRESH, WA_CAL_CLIENT_ID: CLIENT_ID, WA_CAL_CLIENT_SECRET: CLIENT_SECRET },
    now: () => clock,
    fetchFn: async (_url, init) => {
      exchanges++;
      bodies.push(init.body ?? '');
      return jsonResponse(200, { access_token: TOKEN, expires_in: 3600, token_type: 'Bearer' });
    },
  });
  const [a, b] = await Promise.all([provider.getAccessToken(), provider.getAccessToken()]);
  expect(a).toBe(TOKEN);
  expect(b).toBe(TOKEN);
  expect(exchanges).toBe(1);
  const form = new URLSearchParams(bodies[0]);
  expect(form.get('grant_type')).toBe('refresh_token');
  expect(form.get('refresh_token')).toBe(REFRESH);
  expect(form.get('client_id')).toBe(CLIENT_ID);

  clock = NOW + 30 * MIN; // still cached
  await provider.getAccessToken();
  expect(exchanges).toBe(1);
  clock = NOW + 61 * MIN; // past expiry minus skew
  await provider.getAccessToken();
  expect(exchanges).toBe(2);
  const health = await provider.health();
  expect(health.state).toBe('ok');
  expect(health.mode).toBe('oauth_refresh');
  expect(JSON.stringify(health)).not.toContain(TOKEN);
  expect(JSON.stringify(health)).not.toContain(REFRESH);
});

test('oauth provider fails closed on a revoked grant and reports missing env names', async () => {
  const revoked = new OAuthTokenProvider({
    kind: 'microsoft',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    env: { WA_CAL_REFRESH: REFRESH, WA_CAL_CLIENT_ID: CLIENT_ID, WA_CAL_CLIENT_SECRET: CLIENT_SECRET },
    now: () => NOW,
    fetchFn: async () => jsonResponse(400, { error: 'invalid_grant', error_description: 'revoked' }),
  });
  const failure = await revoked.getAccessToken().catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(CalendarCredentialError);
  if (!(failure instanceof CalendarCredentialError)) throw new Error('wrong failure');
  expect(failure.code).toBe('revoked');
  expect((await revoked.health()).state).toBe('revoked');

  const missing = new OAuthTokenProvider({
    kind: 'google',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    env: {},
    now: () => NOW,
    fetchFn: async () => jsonResponse(200, {}),
  });
  const missingFailure = await missing.getAccessToken().catch((err: unknown) => err);
  expect(missingFailure).toBeInstanceOf(CalendarCredentialError);
  if (!(missingFailure instanceof CalendarCredentialError)) throw new Error('wrong failure');
  expect(missingFailure.code).toBe('missing');
  expect((await missing.health()).state).toBe('missing');
});

test('oauth provider treats 5xx as transient and surfaces microsoft refresh rotation', async () => {
  let fail = true;
  const provider = new OAuthTokenProvider({
    kind: 'microsoft',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    env: { WA_CAL_REFRESH: REFRESH, WA_CAL_CLIENT_ID: CLIENT_ID, WA_CAL_CLIENT_SECRET: CLIENT_SECRET },
    now: () => NOW,
    fetchFn: async () => fail
      ? jsonResponse(503, {})
      : jsonResponse(200, { access_token: TOKEN, expires_in: 3600, refresh_token: ['rotated', 'value'].join('-') }),
  });
  const failure = await provider.getAccessToken().catch((err: unknown) => err);
  if (!(failure instanceof CalendarCredentialError)) throw new Error('wrong failure');
  expect(failure.code).toBe('transient');
  fail = false;
  await provider.getAccessToken();
  const health = await provider.health();
  expect(health.state).toBe('ok');
  expect(health.refreshRotated).toBe(true);
  expect(JSON.stringify(health)).not.toContain('rotated-value');
});

test('binding parse accepts env-var names only and requires the refresh trio together', () => {
  const base = { providerId: 'p1', kind: 'google', calendarId: 'owner@example.com', tokenEnv: 'WA_CAL_TOKEN' };
  const full = parseCalendarBinding({
    ...base, meetingEnabled: true,
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
  });
  expect(full?.meetingEnabled).toBe(true);
  expect(full?.refreshTokenEnv).toBe('WA_CAL_REFRESH');
  expect(parseCalendarBinding({ ...base, refreshTokenEnv: 'WA_CAL_REFRESH' })).toBeNull();
  expect(parseCalendarBinding({ ...base, refreshTokenEnv: REFRESH, clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET' })).toBeNull();
  expect(parseCalendarBinding({ ...base, refreshToken: REFRESH })).toBeNull();
  const plain = parseCalendarBinding(base);
  expect(plain?.meetingEnabled).toBe(false);
  expect(plain?.refreshTokenEnv).toBeNull();
});

test('confirmed booking stores the meeting link; provider refusal keeps the booking with honest state', async () => {
  const db = new Database(':memory:');
  let clock = NOW;
  let meetingOk = true;
  const fetchFn = async (url: string, init: { method: string; body?: string }) => {
    if (url.includes('freeBusy')) {
      const parsed: unknown = JSON.parse(init.body ?? '{}');
      if (!isRecord(parsed) || typeof parsed.timeMin !== 'string' || typeof parsed.timeMax !== 'string') {
        throw new Error('missing range');
      }
      const asked = { timeMin: parsed.timeMin, timeMax: parsed.timeMax };
      return jsonResponse(200, {
        timeMin: asked.timeMin, timeMax: asked.timeMax,
        calendars: { 'owner@example.com': { busy: [] } },
      });
    }
    if (init.method === 'POST' && url.includes('/events')) {
      if ((init.body ?? '').includes('conferenceData')) {
        return meetingOk
          ? jsonResponse(200, { hangoutLink: 'https://meet.google.com/booking-link' })
          : jsonResponse(403, {});
      }
      return jsonResponse(200, { id: 'plain' });
    }
    return jsonResponse(404, {});
  };
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => clock, {
    calendarFactory: defaultCalendarFactory(
      { WA_CAL_TOKEN: TOKEN },
      async (url, init) => fetchFn(url, init),
      () => clock,
    ),
  });
  expect(agenda.configure(AGENDA_SCHEDULE)).toBe(true);
  expect(agenda.configureCalendar({
    providerId: 'p1', kind: 'google', calendarId: 'owner@example.com',
    tokenEnv: 'WA_CAL_TOKEN', writeEnabled: true, meetingEnabled: true,
  })).toBe(true);

  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('hold refused');
  const confirmed = await agenda.confirmVerified(held.appointment.id);
  expect(confirmed.appointment?.status).toBe('confirmed');
  expect(confirmed.appointment?.meetingState).toBe('created');
  expect(confirmed.appointment?.meetingUrl).toBe('https://meet.google.com/booking-link');
  expect(confirmed.appointment?.syncState).toBe('synced');

  // Second booking with conferencing refused: booking stands, state honest.
  meetingOk = false;
  clock = NOW;
  const held2 = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT + 60 * MIN });
  if (!held2.appointment) throw new Error('second hold refused');
  const confirmed2 = await agenda.confirmVerified(held2.appointment.id);
  expect(confirmed2.appointment?.status).toBe('confirmed');
  expect(confirmed2.appointment?.meetingState).toBe('unavailable');
  expect(confirmed2.appointment?.meetingUrl).toBeNull();

  // Cancel clears the stored link.
  if (!confirmed.appointment) throw new Error('confirm refused');
  const cancelled = await agenda.cancelVerified(confirmed.appointment.id);
  expect(cancelled.appointment?.meetingUrl).toBeNull();
  expect(cancelled.appointment?.meetingState).toBe('none');
});

test('revoked oauth grant fails bookings closed as calendar_unverified and health reports revoked', async () => {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW, {
    calendarFactory: defaultCalendarFactory(
      { WA_CAL_TOKEN: '', WA_CAL_REFRESH: REFRESH, WA_CAL_CLIENT_ID: CLIENT_ID, WA_CAL_CLIENT_SECRET: CLIENT_SECRET },
      async () => jsonResponse(400, { error: 'invalid_grant' }),
      () => NOW,
    ),
  });
  expect(agenda.configure(AGENDA_SCHEDULE)).toBe(true);
  expect(agenda.configureCalendar({
    providerId: 'p1', kind: 'google', calendarId: 'owner@example.com', tokenEnv: 'WA_CAL_TOKEN',
    writeEnabled: true, meetingEnabled: false,
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
  })).toBe(true);
  const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  expect(held.error).toBe('calendar_unverified');
  const health = await agenda.bindingHealthAll();
  expect(health[0]?.state).toBe('revoked');
  expect(health[0]?.mode).toBe('oauth_refresh');
});
