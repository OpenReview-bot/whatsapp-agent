import { expect, test } from 'bun:test';
import { createFableWhatsAppAgent } from '../src/index';
import { closeTestRuntime } from './helpers/close-test-runtime';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';

const now = Date.parse('2026-12-21T08:00:00Z');
const mins = 60_000;
const known = '201111222333@s.whatsapp.net';
const schedule = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 1: [{ start: '09:00', end: '11:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 10, minLeadMin: 0, horizonDays: 1,
};

test('owner agenda requires verified ownership, pins brand and keeps public routes absent', async () => {
  using db = new Database(':memory:');
  const app = new Hono();
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === known, () => now);
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner');
  const post = (route: string, body: unknown, auth = true, method = 'POST') =>
    app.request(route, { method, body: JSON.stringify(body), headers: {
      'content-type': 'application/json', ...(auth ? { authorization: 'fixture-owner' } : {}),
    } });
  expect((await post('/api/agenda/schedule', schedule, false, 'PUT')).status).toBe(403);
  expect((await post('/api/agenda/schedule', { ...schedule, brandId: 'foreign' }, true, 'PUT')).status).toBe(400);
  expect((await post('/api/agenda/schedule', schedule, true, 'PUT')).status).toBe(200);
  const hold = { serviceId: 'consult', providerId: 'p1', contactId: known, startMs: now + 60 * mins };
  expect((await post('/api/agenda/hold', { ...hold, contactId: 'unknown@s.whatsapp.net' })).status).toBe(409);
  expect((await post('/api/agenda/hold', { ...hold, startMs: hold.startMs + mins })).status).toBe(409);
  expect((await post('/api/public/agenda/owner-brand/consult/book', hold)).status).toBe(404);
  const response = await post('/api/agenda/hold', hold);
  expect(response.status).toBe(201);
  const { appointment } = await response.json();
  expect(appointment.brandId).toBe('owner-brand');
  expect((await post('/api/agenda/hold', { ...hold, startMs: hold.startMs + 30 * mins })).status).toBe(409);
  expect((await post('/api/agenda/appointments/' + appointment.id + '/confirm', {}, false)).status).toBe(403);
  const foreign = new OwnerAgenda(db, 'other-brand', () => true, () => now);
  expect(foreign.confirm(appointment.id)).toBeUndefined();
  expect((await post('/api/agenda/appointments/' + appointment.id + '/confirm', {})).status).toBe(200);
  const slots = await post('/api/agenda/slots', { serviceId: 'consult', providerId: 'p1', fromMs: now, toMs: now + 3 * 60 * mins });
  expect(slots.status).toBe(200);
  expect((await slots.json()).slots).not.toContainEqual(expect.objectContaining({ startMs: hold.startMs + 30 * mins }));
});

test('a hold cannot be confirmed when its verified availability was withdrawn', () => {
  using db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', chatId => chatId === known, () => now);
  expect(agenda.configure(schedule)).toBe(true);
  const appointment = agenda.hold({ serviceId: 'consult', providerId: 'p1', contactId: known, startMs: now + 60 * mins });
  if (!appointment) throw new Error('expected initial hold');
  expect(agenda.configure({ ...schedule, weekly: {} })).toBe(true);
  expect(agenda.confirm(appointment.id)).toBeUndefined();
  expect(agenda.cancel(appointment.id)?.status).toBe('cancelled');
});

test('the real runtime mounts local agenda only with explicit enablement, owner auth and brand', async () => {
  const owner = ['fixture', 'agenda', 'dashboard', 'owner', 'only'].join('-');
  const enabled = await createFableWhatsAppAgent({
    dataDir: ':memory:', autoConnect: false, dashboardToken: owner, capabilityAutopilotBrandId: 'brand-a',
    ownerAgendaEnabled: true, transport: 'meta-cloud', metaCloud: { config: {
      graphVersion: 'v24.0', phoneNumberId: '11111111', businessAccountId: '22222222',
      accessToken: ['fixture', 'meta', 'token'].join('-'), appSecret: ['fixture', 'meta', 'secret'].join('-'),
      webhookVerifyToken: ['fixture', 'meta', 'verify'].join('-')
    } }
  });
  const disabled = await createFableWhatsAppAgent({
    dataDir: ':memory:', autoConnect: false, dashboardToken: owner, capabilityAutopilotBrandId: 'brand-a',
    ownerAgendaEnabled: false, transport: 'meta-cloud', metaCloud: { config: {
      graphVersion: 'v24.0', phoneNumberId: '11111111', businessAccountId: '22222222',
      accessToken: ['fixture', 'meta', 'token'].join('-'), appSecret: ['fixture', 'meta', 'secret'].join('-'),
      webhookVerifyToken: ['fixture', 'meta', 'verify'].join('-')
    } }
  });
  const req = {
    method: 'PUT', body: JSON.stringify(schedule),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${owner}` },
  };
  try {
    expect((await disabled.app.request('/api/agenda/schedule', req)).status).toBe(404);
    expect((await enabled.app.request('/api/agenda/schedule', { ...req, headers: {} })).status).toBe(401);
    expect((await enabled.app.request('/api/agenda/schedule', req)).status).toBe(200);
  } finally {
    await closeTestRuntime(enabled);
    await closeTestRuntime(disabled);
  }
});
