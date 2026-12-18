import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { GoogleCalendarProvider, isSyncStale, MicrosoftCalendarProvider } from '../src/agenda/calendar-sync';

const fromMs = Date.parse('2026-12-21T08:00:00Z');
const window = { fromMs, toMs: fromMs + 3_600_000 };
const token = async () => 'fake-calendar-credential';
const coverage = { timeMin: new Date(window.fromMs).toISOString(), timeMax: new Date(window.toMs).toISOString() };
const block = { start: '2026-12-21T08:00:00Z', end: '2026-12-21T08:30:00Z' };
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => data });

test('Google distinguishes a valid empty calendar from failed, missing or corrupted busy data', async () => {
  for (const response of [
    { calendars: {} }, { calendars: { fake: { errors: [{ reason: 'notFound' }], busy: [] } } },
    { calendars: { fake: { busy: [block, { ...block, end: 'invalid' }] } } },
  ]) {
    const provider = new GoogleCalendarProvider({ calendarId: 'fake', getAccessToken: token, fetchFn: async () => ok({ ...coverage, ...response }) });
    await rejects(provider.fetchBusy(window));
  }
  const provider = new GoogleCalendarProvider({ calendarId: 'fake', getAccessToken: token, now: () => fromMs,
    fetchFn: async () => ok({ ...coverage, calendars: { fake: { busy: [] } } }) });
  expect(await provider.fetchBusy(window)).toEqual({ busy: [], syncedAtMs: fromMs });
});

test('Microsoft does not treat partial pages or unverified local timestamps as free', async () => {
  const partial = new MicrosoftCalendarProvider({ getAccessToken: token, fetchFn: async () =>
    ok({ value: [], '@odata.nextLink': 'https://example.invalid/remaining' }) });
  await rejects(partial.fetchBusy(window));
  const unknownZone = { dateTime: '2026-12-21T08:00:00', timeZone: 'Unverified' };
  const malformed = new MicrosoftCalendarProvider({ getAccessToken: token, fetchFn: async () =>
    ok({ value: [{ showAs: 'busy', start: unknownZone, end: { ...unknownZone, dateTime: '2026-12-21T08:30:00' } }] }) });
  await rejects(malformed.fetchBusy(window));
});
test('Microsoft requests UTC and preserves an explicit busy interval', async () => {
  const provider = new MicrosoftCalendarProvider({ getAccessToken: token, now: () => fromMs, fetchFn: async (_url, init) => {
    expect(init.headers.prefer).toBe('outlook.timezone="UTC"');
    return ok({ value: [
      { showAs: 'free' },
      { showAs: 'tentative', start: { dateTime: '2026-12-21T08:00:00', timeZone: 'UTC' },
        end: { dateTime: '2026-12-21T08:30:00', timeZone: 'UTC' } },
    ] });
  } });
  expect(await provider.fetchBusy(window)).toEqual({ busy: [{ startMs: fromMs, endMs: fromMs + 1_800_000 }], syncedAtMs: fromMs });
});
test('future or invalid freshness and missing credentials fail before fetch', async () => {
  expect(isSyncStale(fromMs + 1, fromMs, 1000)).toBe(true);
  expect(isSyncStale(fromMs, fromMs, Number.NaN)).toBe(true);
  expect(isSyncStale(fromMs - 1000, fromMs, 1000)).toBe(true);
  let fetched = false;
  const provider = new GoogleCalendarProvider({ calendarId: 'fake', getAccessToken: async () => '',
    fetchFn: async () => { fetched = true; return ok({}); } });
  await rejects(provider.fetchBusy(window));
  expect(fetched).toBe(false);
});

test('aborting while a calendar token is pending prevents any later network request', async () => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const controller = new AbortController();
  let calls = 0;
  const provider = new GoogleCalendarProvider({
    calendarId: 'fake',
    getAccessToken: (signal) => {
      expect(signal).toBe(controller.signal);
      return promise;
    },
    fetchFn: () => {
      calls += 1;
      return Promise.resolve(ok({ ...coverage, calendars: { fake: { busy: [] } } }));
    },
  });
  const pending = provider.fetchBusy(window, controller.signal);
  controller.abort(new Error('Cancelled'));
  resolve('fixture-calendar-token');
  await rejects(pending, /Cancelled/);
  expect(calls).toBe(0);
});
