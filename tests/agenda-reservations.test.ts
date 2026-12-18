import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { testDataDir } from './helpers/test-data-dir';
import { AgendaReservations } from '../src/agenda/reservations';

const now = Date.parse('2026-12-21T08:00:00Z');
const unit = 60_000;
const primary = { id: 'appt-1', brandId: 'brand-a', providerId: 'p1', serviceId: 'consult', contactId: 'c1',
  startMs: now + 60 * unit, endMs: now + 90 * unit, bufferBeforeMin: 0, bufferAfterMin: 10, holdExpiresAtMs: now + 15 * unit };

test('separate database connections serialize holds, retain padding and expire at the exact deadline', () => {
  const path = join(testDataDir('agenda-reservations'), 'agenda.db');
  using left = new Database(path);
  using right = new Database(path);
  const a = new AgendaReservations(left);
  const b = new AgendaReservations(right);
  expect(a.reserve(primary, now)?.status).toBe('held');
  const next = { ...primary, id: 'appt-2', startMs: primary.endMs, endMs: primary.endMs + 30 * unit };
  expect(b.reserve(next, now)).toBeUndefined();
  expect(b.busy('brand-a', 'p1', now)).toEqual([{ providerId: 'p1', startMs: primary.startMs, endMs: primary.endMs + 10 * unit }]);
  expect(b.confirm('brand-a', primary.id, primary.holdExpiresAtMs)).toBeUndefined();
  expect(b.reserve({ ...next, holdExpiresAtMs: primary.holdExpiresAtMs + unit }, primary.holdExpiresAtMs)?.status).toBe('held');
  expect(a.get('brand-a', primary.id)?.status).toBe('expired');
});
test('known ids do not cross scope, confirmation remains blocking after the hold timeout', () => {
  using db = new Database(':memory:');
  const s = new AgendaReservations(db);
  expect(s.reserve(primary, now)).toBeDefined();
  expect(s.get('brand-b', primary.id)).toBeUndefined();
  expect(s.cancel('brand-b', primary.id, now)).toBeUndefined();
  expect(s.confirm('brand-a', primary.id, now)?.status).toBe('confirmed');
  expect(s.reserve({ ...primary, id: 'appt-2', holdExpiresAtMs: now + 50 * unit }, now + 20 * unit)).toBeUndefined();
  expect(s.reserve({ ...primary, brandId: 'brand-b' }, now)).toBeDefined();
});
test('moves preserve duration, reject conflicts and leave the original slot intact', () => {
  using db = new Database(':memory:');
  const s = new AgendaReservations(db);
  expect(s.reserve(primary, now)).toBeDefined();
  const later = { ...primary, id: 'appt-2', startMs: now + 120 * unit, endMs: now + 150 * unit };
  expect(s.reserve(later, now)).toBeDefined();
  expect(s.move('brand-a', primary.id, later.startMs, now)).toBeUndefined();
  expect(s.get('brand-a', primary.id)?.startMs).toBe(primary.startMs);
  expect(s.move('brand-b', primary.id, now + 180 * unit, now)).toBeUndefined();
  expect(s.move('brand-a', primary.id, now + 180 * unit, now)).toMatchObject({
    startMs: now + 180 * unit, endMs: now + 210 * unit, holdExpiresAtMs: primary.holdExpiresAtMs,
  });
});
test('malformed and already expired hold inputs do not create rows', () => {
  using db = new Database(':memory:');
  const s = new AgendaReservations(db);
  expect(s.reserve({ ...primary, holdExpiresAtMs: now }, now)).toBeUndefined();
  expect(s.reserve({ ...primary, endMs: primary.startMs }, now)).toBeUndefined();
  expect(s.reserve({ ...primary, providerId: '' }, now)).toBeUndefined();
  expect(s.get(primary.brandId, primary.id)).toBeUndefined();
});
