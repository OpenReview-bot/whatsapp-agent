import { expect, test } from 'bun:test';
import { findFreeSlots, type AvailabilityRule } from '../src/agenda/slot-engine';

const minute = 60_000;
const mon = Date.parse('2026-12-21T00:00:00Z');
const week: AvailabilityRule['weekly'] = { 1: [{ start: '09:00', end: '12:00' }] };
const base: AvailabilityRule = {
  id: 'rule1', brandId: 'brand', providerId: 'staff-a', timeZone: 'UTC', weekly: week, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minLeadMin: 0, horizonDays: 1
};
const query = { rules: [base], service: { durationMin: 30 }, busy: [], nowMs: mon, fromMs: mon, toMs: mon + 86_400_000 };
const at = (h: number, m = 0) => mon + (h * 60 + m) * minute;

test('a slot must finish inside the requested interval, not merely begin inside it', () => {
  const { slots } = findFreeSlots({ ...query, fromMs: at(9), toMs: at(9, 40) });
  expect(slots.map(s => [s.startMs, s.endMs])).toEqual([[at(9), at(9, 30)]]);
});
test('uses half-open busy intervals and does not block a different provider', () => {
  const { slots } = findFreeSlots({ ...query, toMs: at(10), busy: [
    { startMs: at(8, 30), endMs: at(9) },
    { startMs: at(9), endMs: at(9, 30), providerId: 'staff-b' },
    { startMs: at(9, 30), endMs: at(10) },
  ] });
  expect(slots.map(s => s.startMs)).toEqual([at(9)]);
});
test('does not mark an out-of-window duplicate as seen before a wider rule qualifies it', () => {
  const narrow = { ...base, weekly: { 1: [{ start: '09:00', end: '09:50' }, { start: '09:30', end: '10:10' }] } };
  const { slots } = findFreeSlots({ ...query, rules: [narrow], service: { durationMin: 30 } });
  expect(slots.map(s => s.startMs)).toEqual([at(9), at(9, 30)]);
});
test('one provider slot is returned only once across duplicated rules', () => {
  const { slots } = findFreeSlots({ ...query, toMs: at(9, 30), rules: [base, { ...base, id: 'rule2' }] });
  expect(slots).toHaveLength(1);
});
test('invalid query times, duration and busy rows fail closed rather than offering time', () => {
  expect(findFreeSlots({ ...query, fromMs: Number.POSITIVE_INFINITY }).slots).toEqual([]);
  expect(findFreeSlots({ ...query, service: { durationMin: -5 } }).slots).toEqual([]);
  expect(findFreeSlots({ ...query, busy: [{ startMs: at(9), endMs: Number.NaN }] }).slots).toEqual([]);
});
test('past search bounds do not consume the iteration budget before future dates', () => {
  const { slots } = findFreeSlots({ ...query, fromMs: mon - 100 * 86_400_000, toMs: at(9, 30) });
  expect(slots.map(s => s.startMs)).toEqual([at(9)]);
});
test('daylight-saving repeated times are not offered as an ambiguous booking', () => {
  const start = Date.parse('2026-11-01T04:00:00Z');
  const { slots } = findFreeSlots({
    ...query, nowMs: start, fromMs: start, toMs: start + 8 * 60 * minute,
    rules: [{ ...base, timeZone: 'America/New_York', weekly: { 0: [{ start: '00:30', end: '04:00' }] } }],
  });
  expect(slots.some(s => s.startMs === Date.parse('2026-11-01T05:00:00Z') || s.startMs === Date.parse('2026-11-01T06:00:00Z'))).toBe(false);
  expect(slots.some(s => s.startMs === Date.parse('2026-11-01T07:00:00Z'))).toBe(true);
});

test('spring-forward does not invent a slot in the nonexistent wall hour', () => {
  const start = Date.parse('2026-03-08T05:00:00Z');
  const { slots } = findFreeSlots({
    ...query, nowMs: start, fromMs: start, toMs: start + 6 * 60 * minute,
    rules: [{ ...base, timeZone: 'America/New_York', slotStepMin: 60, weekly: { 0: [{ start: '00:00', end: '05:00' }] } }],
    service: { durationMin: 60 },
  });
  expect(slots.map(s => new Date(s.startMs).toISOString())).toEqual([
    '2026-03-08T05:00:00.000Z', '2026-03-08T06:00:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z',
  ]);
});
test('mixed tenant schedules and ambiguous blackout boundaries fail closed', () => {
  expect(findFreeSlots({ ...query, rules: [base, { ...base, brandId: 'other' }] }).slots).toEqual([]);
  const start = Date.parse('2026-11-01T04:00:00Z');
  const { slots } = findFreeSlots({
    ...query, nowMs: start, fromMs: start, toMs: start + 8 * 60 * minute,
    rules: [{ ...base, timeZone: 'America/New_York', weekly: { 0: [{ start: '00:30', end: '04:00' }] },
      exceptions: [{ kind: 'block', dateKey: '2026-11-01', start: '01:30', end: '02:30' }] }],
  });
  expect(slots).toEqual([]);
});
