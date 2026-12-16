import type { Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { isValidTimeZone } from '../domain/zoned-time';
import type { BookingService } from './booking-service';
import { buildSlotOffer } from './slot-offers';

/**
 * Agenda HTTP surface. Owner routes live under /api/brands/:brandId/agenda
 * (behind the dashboard auth gate like sales/CRM). The public booking routes
 * expose only verified slots and require explicit consent; they never list
 * other customers' appointments (funnel-page isolation, FL-045).
 */

const validBrand = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function registerAgendaRoutes(app: Hono, deps: { booking: BookingService }): void {
  const { booking } = deps;
  const store = booking.agendaStore;

  app.get('/api/brands/:brandId/agenda/services', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    return c.json({ services: store.listServices(brandId), rules: store.listRules(brandId) });
  });

  app.put('/api/brands/:brandId/agenda/services', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.name !== 'string' || !raw.name.trim()) {
      return c.json({ error: 'Service id and name are required' }, 400);
    }
    const durationMin = num(raw.durationMin);
    if (!durationMin || durationMin < 5 || durationMin > 8 * 60) return c.json({ error: 'durationMin must be 5..480' }, 400);
    const providerIds = Array.isArray(raw.providerIds)
      ? raw.providerIds.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 32)
      : [];
    if (providerIds.length === 0) return c.json({ error: 'At least one providerId is required' }, 400);
    const service = store.upsertService({
      id: raw.id.trim().slice(0, 64), brandId, name: raw.name.trim().slice(0, 120),
      durationMin: Math.floor(durationMin), providerIds,
      holdMinutes: Math.min(7 * 24 * 60, Math.max(1, Math.floor(num(raw.holdMinutes) ?? 24 * 60))),
      offerMinutes: Math.min(24 * 60, Math.max(1, Math.floor(num(raw.offerMinutes) ?? 60))),
      reminderLeadMin: Math.min(7 * 24 * 60, Math.max(0, Math.floor(num(raw.reminderLeadMin) ?? 60))),
      bookedStage: typeof raw.bookedStage === 'string' ? raw.bookedStage.slice(0, 64) : undefined,
    });
    return c.json({ service });
  });

  app.put('/api/brands/:brandId/agenda/rules', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.providerId !== 'string' || typeof raw.timeZone !== 'string') {
      return c.json({ error: 'Rule id, providerId and timeZone are required' }, 400);
    }
    if (!isValidTimeZone(raw.timeZone)) return c.json({ error: 'Invalid timeZone' }, 400);
    const weekly: Record<number, Array<{ start: string; end: string }>> = {};
    if (isRecord(raw.weekly)) {
      for (const [day, windows] of Object.entries(raw.weekly)) {
        const weekday = Number(day);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || !Array.isArray(windows)) continue;
        weekly[weekday] = windows
          .filter((w): w is Record<string, unknown> => isRecord(w) && typeof w.start === 'string' && typeof w.end === 'string')
          .map((w) => ({ start: String(w.start), end: String(w.end) }))
          .slice(0, 8);
      }
    }
    const exceptions = Array.isArray(raw.exceptions)
      ? raw.exceptions
        .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e.dateKey === 'string' && (e.kind === 'block' || e.kind === 'extra'))
        .map((e) => ({
          dateKey: String(e.dateKey), kind: e.kind === 'extra' ? 'extra' as const : 'block' as const,
          start: typeof e.start === 'string' ? e.start : undefined,
          end: typeof e.end === 'string' ? e.end : undefined,
        }))
        .slice(0, 366)
      : [];
    const rule = store.upsertRule({
      id: raw.id.slice(0, 64), brandId, providerId: raw.providerId.slice(0, 64), timeZone: raw.timeZone,
      weekly, exceptions,
      slotStepMin: Math.min(240, Math.max(5, Math.floor(num(raw.slotStepMin) ?? 30))),
      bufferBeforeMin: Math.min(240, Math.max(0, Math.floor(num(raw.bufferBeforeMin) ?? 0))),
      bufferAfterMin: Math.min(240, Math.max(0, Math.floor(num(raw.bufferAfterMin) ?? 0))),
      minLeadMin: Math.min(7 * 24 * 60, Math.max(0, Math.floor(num(raw.minLeadMin) ?? 0))),
      horizonDays: Math.min(62, Math.max(0, Math.floor(num(raw.horizonDays) ?? 14))),
    });
    return c.json({ rule });
  });

  app.get('/api/brands/:brandId/agenda/slots', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const serviceId = c.req.query('serviceId') ?? '';
    const nowMs = Date.now();
    const fromMs = Number(c.req.query('fromMs') ?? nowMs);
    const days = Math.min(31, Math.max(1, Number(c.req.query('days') ?? 7) || 7));
    const result = await booking.findFreeSlots({
      brandId, serviceId, fromMs, toMs: fromMs + days * 86_400_000, nowMs,
      providerId: c.req.query('providerId') ?? undefined,
    });
    return c.json(result);
  });

  app.get('/api/brands/:brandId/agenda/appointments', (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const fromMs = Number(c.req.query('fromMs') ?? Date.now());
    const days = Math.min(62, Math.max(1, Number(c.req.query('days') ?? 7) || 7));
    return c.json({
      appointments: store.listAppointments(brandId, { fromMs, toMs: fromMs + days * 86_400_000 }),
      waitlist: store.listWaitlist(brandId),
    });
  });

  app.post('/api/brands/:brandId/agenda/book', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw) || typeof raw.serviceId !== 'string' || typeof raw.contactId !== 'string' || num(raw.startMs) === undefined) {
      return c.json({ error: 'serviceId, contactId and startMs are required' }, 400);
    }
    const nowMs = Date.now();
    const startMs = num(raw.startMs) ?? 0;
    const result = await booking.book({
      brandId, serviceId: raw.serviceId, contactId: raw.contactId, startMs,
      nowMs, source: 'owner',
    });
    if (!result.ok) return c.json({ booked: false, reason: result.reason }, 409);
    const appointment = raw.confirm === true ? booking.confirm(result.appointment.id, nowMs) ?? result.appointment : result.appointment;
    return c.json({ booked: true, appointment });
  });

  app.post('/api/brands/:brandId/agenda/appointments/:id/confirm', (c) => {
    const confirmed = booking.confirm(c.req.param('id'), Date.now());
    return confirmed ? c.json({ appointment: confirmed }) : c.json({ error: 'Not confirmable' }, 409);
  });

  app.post('/api/brands/:brandId/agenda/appointments/:id/cancel', (c) => {
    const result = booking.cancel(c.req.param('id'), Date.now());
    return result ? c.json({ appointment: result.appointment, waitlistOffer: result.offer ?? null }) : c.json({ error: 'Not cancellable' }, 409);
  });

  app.post('/api/brands/:brandId/agenda/appointments/:id/reschedule', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const startMs = isRecord(raw) ? num(raw.startMs) : undefined;
    if (startMs === undefined) return c.json({ error: 'startMs is required' }, 400);
    const result = await booking.reschedule(c.req.param('id'), startMs, Date.now());
    return result.ok ? c.json({ appointment: result.appointment }) : c.json({ rescheduled: false, reason: result.reason }, 409);
  });

  app.post('/api/brands/:brandId/agenda/appointments/:id/attendance', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const outcome = isRecord(raw) ? raw.outcome : undefined;
    if (outcome !== 'attended' && outcome !== 'no_show') return c.json({ error: 'outcome must be attended or no_show' }, 400);
    const updated = booking.markAttendance(c.req.param('id'), outcome, Date.now());
    return updated ? c.json({ appointment: updated }) : c.json({ error: 'Not markable' }, 409);
  });

  app.post('/api/brands/:brandId/agenda/tick', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const nowMs = (isRecord(raw) ? num(raw.nowMs) : undefined) ?? Date.now();
    return c.json({ actions: booking.tick(nowMs) });
  });

  // Public booking surface: verified slots only, consent-gated, no other
  // customers' data. Rate limiting belongs to the edge, as with /lp pages.
  app.get('/api/public/agenda/:brandId/:serviceId/slots', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const nowMs = Date.now();
    const result = await booking.findFreeSlots({
      brandId, serviceId: c.req.param('serviceId'),
      fromMs: nowMs, toMs: nowMs + 14 * 86_400_000, nowMs,
    });
    const service = store.getService(brandId, c.req.param('serviceId'));
    const offer = result.status === 'ok' && result.timeZone && service
      ? buildSlotOffer({ slots: result.slots, timeZone: result.timeZone, serviceName: service.name })
      : undefined;
    return c.json({ status: result.status, timeZone: result.timeZone, slots: result.slots.slice(0, 50), offer });
  });

  app.post('/api/public/agenda/:brandId/:serviceId/book', async (c) => {
    const brandId = c.req.param('brandId');
    if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!isRecord(raw) || raw.consent !== true || typeof raw.contactId !== 'string' || num(raw.startMs) === undefined) {
      return c.json({ error: 'consent, contactId and startMs are required' }, 400);
    }
    const result = await booking.book({
      brandId, serviceId: c.req.param('serviceId'), contactId: raw.contactId.slice(0, 64),
      startMs: num(raw.startMs) ?? 0, nowMs: Date.now(), source: 'public',
    });
    return result.ok
      ? c.json({ booked: true, appointmentId: result.appointment.id, holdExpiresAtMs: result.appointment.holdExpiresAtMs })
      : c.json({ booked: false, reason: result.reason }, 409);
  });
}
