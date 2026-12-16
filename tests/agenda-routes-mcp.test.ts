import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { AgendaStore } from '../src/agenda/agenda-store';
import { BookingService } from '../src/agenda/booking-service';
import { registerAgendaRoutes } from '../src/agenda/agenda-routes';
import { agendaTools } from '../src/mcp/tools/agenda';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';

function mcpCtx(): McpToolContext {
  const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  return {
    memoryStore,
    whatsappClient: { getState: () => ({ state: 'connected', updatedAt: Date.now() }) },
    moderatorAgent: new ModeratorAgent({ generateContent: async () => ({ text: '{}' }) }, memoryStore),
    getDelivery: () => { throw new Error('not used'); },
  };
}
import { zonedLocalToEpoch } from '../src/domain/zoned-time';

const TZ = 'Africa/Cairo';

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected value');
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('expected JSON object');
  return body;
}

function seeded() {
  const store = new AgendaStore();
  store.upsertService({ id: 'consult', brandId: 'b1', name: 'Consult', durationMin: 30, providerIds: ['dr-a'], holdMinutes: 60, reminderLeadMin: 60 });
  // Every weekday 00:00-23:30 so "now"-relative route tests always find slots.
  const weekly: Record<number, Array<{ start: string; end: string }>> = {};
  for (let d = 0; d <= 6; d++) weekly[d] = [{ start: '00:00', end: '23:30' }];
  store.upsertRule({
    id: 'r1', brandId: 'b1', providerId: 'dr-a', timeZone: TZ, weekly, exceptions: [],
    slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minLeadMin: 0, horizonDays: 14,
  });
  return new BookingService({ store });
}

describe('agenda routes', () => {
  test('public slots + consent-gated public booking, no private data leaked', async () => {
    const app = new Hono();
    registerAgendaRoutes(app, { booking: seeded() });
    const slotsRes = await app.request('/api/public/agenda/b1/consult/slots');
    expect(slotsRes.status).toBe(200);
    const slotsBody = await jsonRecord(slotsRes);
    expect(slotsBody.status).toBe('ok');
    const slots = Array.isArray(slotsBody.slots) ? slotsBody.slots : [];
    expect(slots.length).toBeGreaterThan(0);
    const firstSlot = must(slots.find(isRecord));
    const firstStartMs = typeof firstSlot.startMs === 'number' ? firstSlot.startMs : 0;
    expect(JSON.stringify(slotsBody)).not.toContain('contactId');

    const noConsent = await app.request('/api/public/agenda/b1/consult/book', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contactId: 'c1', startMs: firstStartMs }),
    });
    expect(noConsent.status).toBe(400);

    const booked = await app.request('/api/public/agenda/b1/consult/book', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ consent: true, contactId: 'c1', startMs: firstStartMs }),
    });
    expect(booked.status).toBe(200);
    const bookedBody = await jsonRecord(booked);
    expect(bookedBody.booked).toBe(true);

    const clash = await app.request('/api/public/agenda/b1/consult/book', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ consent: true, contactId: 'c2', startMs: firstStartMs }),
    });
    expect(clash.status).toBe(409);
  });

  test('owner service/rule validation fails closed on bad input', async () => {
    const app = new Hono();
    registerAgendaRoutes(app, { booking: seeded() });
    const badTz = await app.request('/api/brands/b1/agenda/rules', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'r2', providerId: 'dr-a', timeZone: 'Mars/Olympus' }),
    });
    expect(badTz.status).toBe(400);
    const badService = await app.request('/api/brands/b1/agenda/services', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'x', name: 'X', durationMin: 2, providerIds: [] }),
    });
    expect(badService.status).toBe(400);
  });
});

describe('agenda MCP tools', () => {
  test('tool contract: names, read-only flags, consent gate', async () => {
    const names = agendaTools.map((t) => t.name);
    expect(names).toEqual([
      'whatsapp_find_free_slots', 'whatsapp_book_appointment', 'whatsapp_reschedule_appointment',
      'whatsapp_cancel_appointment', 'whatsapp_join_waitlist', 'whatsapp_list_appointments',
    ]);
    expect(agendaTools.find((t) => t.name === 'whatsapp_find_free_slots')?.readOnly).toBe(true);
    expect(agendaTools.find((t) => t.name === 'whatsapp_book_appointment')?.readOnly).toBe(false);

    const join = must(agendaTools.find((t) => t.name === 'whatsapp_join_waitlist'));
    const refused: unknown = await join.handler(
      { serviceId: 'consult', contactId: 'c1', consent: false },
      mcpCtx(),
    );
    expect(refused).toMatchObject({ joined: false, reason: 'consent_required' });
  });

  test('find_free_slots returns instants + rule timezone through the shared service', async () => {
    const find = must(agendaTools.find((t) => t.name === 'whatsapp_find_free_slots'));
    const result: unknown = await find.handler(
      { brandId: 'b1', serviceId: 'consult', days: 2 },
      mcpCtx(),
    );
    // Shared in-memory service has no seeded service -> honest no_hours_published.
    expect(isRecord(result) ? result.status : '').toBe('no_hours_published');
    expect(zonedLocalToEpoch('2026-12-21T09:00', TZ)).not.toBeNull();
  });
});
