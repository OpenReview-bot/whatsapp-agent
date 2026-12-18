import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { CalendarListingCache } from '../src/agenda/calendar-listing-cache';
import type { CalendarBusyResult, CalendarProvider } from '../src/agenda/calendar-sync';

const start = 1770000000000;
const range = { fromMs: start, toMs: start + 60_000 };

test('calendar listings reuse only an exact, current window and return independent copies', async () => {
  let now = start;
  let calls = 0;
  const provider: CalendarProvider = {
    name: 'synthetic',
    fetchBusy: ({ fromMs }) => {
      calls += 1;
      return Promise.resolve({ busy: [{ startMs: fromMs, endMs: fromMs + 30_000 }], syncedAtMs: now });
    },
  };
  const cache = new CalendarListingCache(provider, { now: () => now, freshForMs: 100 });
  const first = await cache.read(range);
  first.busy.length = 0;
  expect((await cache.read(range)).busy).toHaveLength(1);
  await cache.read({ fromMs: range.fromMs + 1, toMs: range.toMs });
  expect(calls).toBe(2);
  now += 100;
  await cache.read(range);
  expect(calls).toBe(3);
});

test('stale and out-of-window provider results are rejected, never treated as empty availability', async () => {
  let calls = 0;
  const provider: CalendarProvider = {
    name: 'synthetic',
    fetchBusy: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ busy: [], syncedAtMs: start - 100 });
      if (calls === 2) return Promise.resolve({ busy: [{ startMs: start - 1, endMs: start + 20 }], syncedAtMs: start });
      return Promise.resolve({ busy: [], syncedAtMs: start });
    },
  };
  const cache = new CalendarListingCache(provider, { now: () => start, freshForMs: 100 });
  await rejects(cache.read(range), /Unverified calendar availability/);
  await rejects(cache.read(range), /Unverified calendar availability/);
  expect(await cache.read(range)).toEqual({ busy: [], syncedAtMs: start });
});

test('a deadline signals the underlying request and keeps its slot until it really settles', async () => {
  let calls = 0;
  let aborts = 0;
  const slow = Promise.withResolvers<CalendarBusyResult>();
  const provider: CalendarProvider = {
    name: 'synthetic',
    fetchBusy: (_range, signal) => {
      calls += 1;
      signal?.addEventListener('abort', () => { aborts += 1; }, { once: true });
      return calls <= 2 ? slow.promise : Promise.resolve({ busy: [], syncedAtMs: start });
    },
  };
  const cache = new CalendarListingCache(provider, { now: () => start, deadlineMs: 20 });
  const first = cache.read(range);
  const same = cache.read(range);
  const other = cache.read({ ...range, toMs: range.toMs + 1 });
  const results = Promise.allSettled([first, same, other]);
  await rejects(cache.read({ ...range, toMs: range.toMs + 2 }), /Calendar availability busy/);
  expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
  expect(aborts).toBe(2);
  expect(calls).toBe(2);
  await rejects(cache.read(range), /Calendar availability timed out/);
  slow.resolve({ busy: [], syncedAtMs: start });
  await setImmediate();
  expect(await cache.read(range)).toMatchObject({ syncedAtMs: start });
  expect(calls).toBe(3);
});

test('changing provider credentials invalidates a pending result instead of caching a late response', async () => {
  let calls = 0;
  const slow = Promise.withResolvers<CalendarBusyResult>();
  const cache = new CalendarListingCache({
    name: 'synthetic',
    fetchBusy: () => {
      calls += 1;
      return calls === 1 ? slow.promise : Promise.resolve({ busy: [], syncedAtMs: start });
    },
  }, { now: () => start });
  const pending = cache.read(range);
  const rejected = pending.then(() => 'unexpected success', (error: unknown) => error instanceof Error ? error.message : 'unexpected failure');
  cache.invalidate();
  slow.resolve({ busy: [{ startMs: start, endMs: start + 20 }], syncedAtMs: start });
  expect(await rejected).toBe('Calendar availability invalidated');
  await setImmediate();
  expect((await cache.read(range)).busy).toEqual([]);
  expect(calls).toBe(2);
});
