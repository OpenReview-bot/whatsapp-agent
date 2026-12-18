import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isRecord } from '../domain/sqlite-values';
import { isValidTimeZone } from '../domain/zoned-time';
import { runMigrations } from '../persistence/sqlite/migrations';
import { AgendaReservations } from './reservations';
import { findFreeSlots, type AvailabilityRule, type AvailabilityException, type DayWindow } from './slot-engine';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const DIRECT_CHAT = /^\d{5,20}@s\.whatsapp\.net$/;
const EMPTY = { status: 'no_hours_published', slots: [] };
type ScheduleInput = Omit<AvailabilityRule, 'id' | 'brandId'> & { serviceId: string; durationMin: number };

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,80}$/.test(value);
}

function int(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function window(value: unknown): value is DayWindow {
  return isRecord(value) && keys(value, ['start', 'end']) && typeof value.start === 'string' &&
    typeof value.end === 'string' && CLOCK.test(value.start) && CLOCK.test(value.end) && value.start < value.end;
}

function exception(value: unknown): value is AvailabilityException {
  if (!isRecord(value) || !keys(value, ['dateKey', 'kind', 'start', 'end']) ||
      typeof value.dateKey !== 'string' || !DATE_KEY.test(value.dateKey)) return false;
  if (value.kind === 'block' && value.start === undefined && value.end === undefined) return true;
  return (value.kind === 'block' || value.kind === 'extra') &&
    window({ start: value.start, end: value.end });
}

function weekly(value: unknown): value is Record<number, DayWindow[]> {
  return isRecord(value) && Object.entries(value).every(([d, windows]) =>
    /^[0-6]$/.test(d) && Array.isArray(windows) && windows.length <= 10 && windows.every(window));
}

function schedule(value: unknown): ScheduleInput | null {
  if (!isRecord(value) || !keys(value, ['serviceId', 'providerId', 'durationMin', 'timeZone', 'weekly', 'exceptions',
    'slotStepMin', 'bufferBeforeMin', 'bufferAfterMin', 'minLeadMin', 'horizonDays'])) return null;
  const { serviceId, providerId, durationMin, timeZone, slotStepMin, bufferBeforeMin,
    bufferAfterMin, minLeadMin, horizonDays, weekly: week, exceptions } = value;
  if (!id(serviceId) || !id(providerId) || !int(durationMin, 5, 480) ||
      typeof timeZone !== 'string' || timeZone.length > 64 || !isValidTimeZone(timeZone) || !weekly(week) ||
      !Array.isArray(exceptions) || exceptions.length > 100 || !exceptions.every(exception) ||
      !int(slotStepMin, 5, 240) || !int(bufferBeforeMin, 0, 240) || !int(bufferAfterMin, 0, 240) ||
      !int(minLeadMin, 0, 10_080) || !int(horizonDays, 0, 62)) return null;
  return { serviceId, providerId, durationMin, timeZone, weekly: week, exceptions, slotStepMin,
    bufferBeforeMin, bufferAfterMin, minLeadMin, horizonDays };
}

/** Owner-facing local agenda; no external calendar, public booking, or staff notification. */
export class OwnerAgenda {
  private readonly reservations: AgendaReservations;

  constructor(
    private readonly db: Database, private readonly brandId: string,
    private readonly isKnownContact: (chatId: string) => boolean, private readonly now: () => number = Date.now
  ) {
    if (!id(brandId)) throw new Error('Agenda requires a configured brand');
    this.reservations = new AgendaReservations(db);
    runMigrations(db, 'agenda.owner_schedules', [{
      version: 1, name: 'owner_schedules', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_owner_schedules (
          brand_id TEXT NOT NULL, service_id TEXT NOT NULL, provider_id TEXT NOT NULL, config TEXT NOT NULL,
          PRIMARY KEY (brand_id,service_id,provider_id)
        ) STRICT;
      `),
    }]);
  }

  configure(value: unknown): boolean {
    const config = schedule(value);
    if (!config) return false;
    this.db.run(`
      INSERT INTO agenda_owner_schedules (brand_id,service_id,provider_id,config) VALUES (?,?,?,?)
      ON CONFLICT(brand_id,service_id,provider_id) DO UPDATE SET config=excluded.config
    `, [this.brandId, config.serviceId, config.providerId, JSON.stringify(config)]);
    return true;
  }

  private readSchedule(serviceId: string, providerId: string): ScheduleInput | null {
    const row = this.db.query<{ config: string }, [string, string, string]>(
      'SELECT config FROM agenda_owner_schedules WHERE brand_id=? AND service_id=? AND provider_id=?'
    ).get(this.brandId, serviceId, providerId);
    if (!row) return null;
    try {
      const parsed = schedule(JSON.parse(row.config));
      return parsed?.serviceId === serviceId && parsed.providerId === providerId ? parsed : null;
    } catch {
      return null;
    }
  }

  private slotsFor(config: ScheduleInput, fromMs: number, toMs: number, nowMs: number, excludeId?: string) {
    return findFreeSlots({
      rules: [{ ...config, brandId: this.brandId, id: config.providerId }], service: config,
      busy: this.reservations.busy(this.brandId, config.providerId, nowMs, fromMs - DAY, toMs + DAY, excludeId),
      fromMs, toMs, nowMs,
    });
  }

  slots(serviceId: string, providerId: string, fromMs: number, toMs: number) {
    const config = this.readSchedule(serviceId, providerId);
    if (!config || toMs <= fromMs || toMs - fromMs > 7 * DAY) return EMPTY;
    return this.slotsFor(config, fromMs, toMs, this.now());
  }

  hold(input: { serviceId: string; providerId: string; contactId: string; startMs: number }) {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return undefined;
    let accepted: ReturnType<AgendaReservations['reserve']>;
    this.db.transaction(() => {
      const now = this.now();
      const config = this.readSchedule(input.serviceId, input.providerId);
      if (!config) return;
      const endMs = input.startMs + config.durationMin * MIN;
      const { slots } = this.slotsFor(config, input.startMs, endMs, now);
      if (!slots.some(s => s.startMs === input.startMs)) return;
      accepted = this.reservations.reserve({
        ...input, id: randomUUID(), brandId: this.brandId, endMs,
        bufferBeforeMin: config.bufferBeforeMin, bufferAfterMin: config.bufferAfterMin,
        holdExpiresAtMs: Math.min(input.startMs, now + 15 * MIN),
      }, now);
    }).immediate();
    return accepted;
  }

  confirm(appointmentId: string) {
    let accepted: ReturnType<AgendaReservations['confirm']>;
    this.db.transaction(() => {
      const now = this.now();
      const current = this.reservations.get(this.brandId, appointmentId);
      if (!current || current.status !== 'held' || current.holdExpiresAtMs <= now ||
          !this.isKnownContact(current.contactId)) return;
      const config = this.readSchedule(current.serviceId, current.providerId);
      if (!config || current.endMs - current.startMs !== config.durationMin * MIN ||
          current.bufferBeforeMin !== config.bufferBeforeMin || current.bufferAfterMin !== config.bufferAfterMin) return;
      const { slots } = this.slotsFor(config, current.startMs, current.endMs, now, current.id);
      if (!slots.some(slot => slot.startMs === current.startMs)) return;
      accepted = this.reservations.confirm(this.brandId, current.id, now);
    }).immediate();
    return accepted;
  }

  cancel(appointmentId: string) {
    return this.reservations.cancel(this.brandId, appointmentId, this.now());
  }
}

export function registerOwnerAgendaRoutes(app: Hono, agenda: OwnerAgenda, isOwner: (c: Context) => boolean): void {
  app.use('/api/agenda/*', async (c, next) => {
    if (!isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    c.header('Cache-Control', 'no-store');
    await next();
    return undefined;
  });
  app.use('/api/agenda/*', bodyLimit({ maxSize: 24_000 }));
  app.put('/api/agenda/schedule', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return agenda.configure(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid agenda schedule' }, 400);
  });
  app.post('/api/agenda/slots', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'fromMs', 'toMs']) ||
        !id(body.serviceId) || !id(body.providerId) || !int(body.fromMs, DAY, Date.UTC(9998, 0, 1)) ||
        !int(body.toMs, DAY, Date.UTC(9998, 0, 1))) return c.json({ error: 'Invalid slot search' }, 400);
    return c.json(agenda.slots(body.serviceId, body.providerId, body.fromMs, body.toMs));
  });
  app.post('/api/agenda/hold', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'contactId', 'startMs']) ||
        !id(body.serviceId) || !id(body.providerId) || typeof body.contactId !== 'string' ||
        !int(body.startMs, DAY, Date.UTC(9998, 0, 1))) return c.json({ error: 'Invalid reservation request' }, 400);
    const appointment = agenda.hold({
      serviceId: body.serviceId, providerId: body.providerId, contactId: body.contactId, startMs: body.startMs
    });
    return appointment ? c.json({ appointment }, 201) : c.json({ error: 'Appointment unavailable' }, 409);
  });
  app.post('/api/agenda/appointments/:id/confirm', (c) => {
    const appointment = agenda.confirm(c.req.param('id'));
    return appointment ? c.json({ appointment }) : c.json({ error: 'Appointment unavailable' }, 409);
  });
  app.post('/api/agenda/appointments/:id/cancel', (c) => {
    const appointment = agenda.cancel(c.req.param('id'));
    return appointment ? c.json({ appointment }) : c.json({ error: 'Appointment unavailable' }, 409);
  });
}
