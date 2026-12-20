import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/domain/sqlite-values';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { agendaTools } from '../src/mcp/tools/agenda';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';

const NOW = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const KNOWN = '201111222333@s.whatsapp.net';
const SLOT = NOW + 60 * MIN;

async function connect(agenda?: OwnerAgenda) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const mockModel = { generateContent: async () => ({ text: JSON.stringify({ reply: 'ok', confidence: 0.9, intent: 'greeting' }) }) };
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(mockModel, memory),
    ownerAgenda: agenda,
  });
  const client = new Client({ name: 'agenda-mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}):
  Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }> {
  let res;
  try {
    res = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  } catch (err) {
    // Extended-tool handler throws surface as protocol errors, like requireService elsewhere.
    return { isError: true, text: err instanceof Error ? err.message : String(err), json: null };
  }
  const item = res.content[0];
  const text = item?.type === 'text' ? item.text : '';
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    json = isRecord(parsed) ? parsed : null;
  } catch {
    json = null;
  }
  return { isError: res.isError === true, text, json };
}

function recordField(json: Record<string, unknown> | null, field: string): Record<string, unknown> {
  const value = json?.[field];
  if (!isRecord(value)) throw new Error(`expected object field ${field}`);
  return value;
}

function agendaFixture(): OwnerAgenda {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW);
  agenda.configure(AGENDA_SCHEDULE);
  return agenda;
}

test('agenda MCP surface exposes booking tools with read/write split', () => {
  expect(agendaTools.map(t => t.name).toSorted()).toEqual([
    'whatsapp_book_appointment',
    'whatsapp_cancel_appointment',
    'whatsapp_configure_public_booking_page',
    'whatsapp_find_free_slots',
    'whatsapp_get_agenda_message_settings',
    'whatsapp_join_waitlist',
    'whatsapp_list_agenda_consent_aliases',
    'whatsapp_list_appointments',
    'whatsapp_list_booking_offers',
    'whatsapp_list_public_booking_pages',
    'whatsapp_list_public_waitlist',
    'whatsapp_offer_booking_slots',
    'whatsapp_remove_public_booking_page',
    'whatsapp_remove_public_waitlist_entry',
    'whatsapp_reschedule_appointment',
    'whatsapp_revoke_agenda_consent_alias',
    'whatsapp_set_agenda_message_settings',
    'whatsapp_set_public_waitlist_urgency',
  ]);
  expect(agendaTools.find(t => t.name === 'whatsapp_get_agenda_message_settings')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_set_agenda_message_settings')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_find_free_slots')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_list_public_booking_pages')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_list_public_waitlist')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_remove_public_waitlist_entry')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_set_public_waitlist_urgency')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_configure_public_booking_page')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_list_appointments')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_book_appointment')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_list_agenda_consent_aliases')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_revoke_agenda_consent_alias')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_list_booking_offers')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_offer_booking_slots')?.readOnly).toBeFalsy();
});

test('find_free_slots and book_appointment run check+hold+confirm in one call', async () => {
  const client = await connect(agendaFixture());
  try {
    const found = await call(client, 'whatsapp_find_free_slots',
      { serviceId: 'consult', providerId: 'p1', fromMs: NOW, toMs: NOW + 4 * 60 * MIN });
    expect(found.isError).toBe(false);
    const slots = found.json?.slots;
    if (!Array.isArray(slots)) throw new Error('expected slots array');
    expect(slots.some(s => isRecord(s) && s.startMs === SLOT)).toBe(true);

    const booked = await call(client, 'whatsapp_book_appointment',
      { serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
    expect(booked.isError).toBe(false);
    const appointment = recordField(booked.json, 'appointment');
    expect(appointment.status).toBe('confirmed');
    const appointmentId = appointment.id;
    if (typeof appointmentId !== 'string') throw new Error('expected appointment id');

    const listed = await call(client, 'whatsapp_list_appointments', { fromMs: NOW, toMs: NOW + 4 * 60 * MIN });
    const appointments = listed.json?.appointments;
    if (!Array.isArray(appointments)) throw new Error('expected appointments array');
    expect(appointments.some(a => isRecord(a) && a.id === appointmentId)).toBe(true);

    const moved = await call(client, 'whatsapp_reschedule_appointment', { appointmentId, startMs: SLOT + 90 * MIN });
    expect(recordField(moved.json, 'appointment').startMs).toBe(SLOT + 90 * MIN);

    const cancelled = await call(client, 'whatsapp_cancel_appointment', { appointmentId });
    expect(recordField(cancelled.json, 'appointment').status).toBe('cancelled');
  } finally {
    await client.close();
  }
});

test('join_waitlist enforces consent and booking an unknown contact fails closed', async () => {
  const client = await connect(agendaFixture());
  try {
    const refused = await call(client, 'whatsapp_join_waitlist',
      { serviceId: 'consult', providerId: 'p1', contactId: KNOWN, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, consent: false });
    expect(refused.isError).toBe(true);

    const joined = await call(client, 'whatsapp_join_waitlist',
      { serviceId: 'consult', providerId: 'p1', contactId: KNOWN, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN, consent: true });
    expect(joined.isError).toBe(false);
    // Slots are free in this fixture, so the join is promoted to an offer at once.
    expect(recordField(joined.json, 'entry').status).toBe('offered');

    const unknown = await call(client, 'whatsapp_book_appointment',
      { serviceId: 'consult', providerId: 'p1', contactId: '209999999999@s.whatsapp.net', startMs: SLOT });
    expect(unknown.isError).toBe(true);
  } finally {
    await client.close();
  }
});

test('tools fail closed when the agenda is not configured in the runtime', async () => {
  const client = await connect(undefined);
  try {
    const result = await call(client, 'whatsapp_find_free_slots',
      { serviceId: 'consult', providerId: 'p1', fromMs: NOW, toMs: NOW + 60 * MIN });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('not configured');
  } finally {
    await client.close();
  }
});

test('public booking page tools configure, list and remove with the same guards as REST', async () => {
  const client = await connect(agendaFixture());
  try {
    const refused = await call(client, 'whatsapp_configure_public_booking_page',
      { slug: 'api', serviceId: 'consult', providerId: 'p1', title: 'Consult', enabled: true });
    expect(refused.isError).toBe(true);
    const saved = await call(client, 'whatsapp_configure_public_booking_page',
      { slug: 'consult', serviceId: 'consult', providerId: 'p1', title: 'Consult', enabled: false });
    expect(saved.isError).toBe(false);
    expect(saved.json).toMatchObject({ saved: true, path: '/book/consult' });
    const listed = await call(client, 'whatsapp_list_public_booking_pages');
    expect(listed.isError).toBe(false);
    const pages = listed.json?.pages;
    if (!Array.isArray(pages)) throw new Error('expected pages array');
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ slug: 'consult', enabled: false, path: '/book/consult' });
    const removed = await call(client, 'whatsapp_remove_public_booking_page', { slug: 'consult' });
    expect(removed.isError).toBe(false);
    expect((await call(client, 'whatsapp_remove_public_booking_page', { slug: 'consult' })).isError).toBe(true);
  } finally {
    await client.close();
  }
});

test('public waitlist tools list, reprioritize and remove owner-side entries', async () => {
  const agenda = agendaFixture();
  const booking = agenda.publicBooking();
  booking.configurePage({ slug: 'consult', serviceId: 'consult', providerId: 'p1', title: 'Consult', enabled: true });
  for (const startMs of [SLOT, SLOT + 60 * MIN, SLOT + 120 * MIN]) {
    const held = await agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs });
    await agenda.confirmVerified(held.appointment?.id ?? '');
  }
  const joined = await booking.joinWaitlist('consult', {
    name: 'Sara Nour', phone: '+201012345678', consent: true, earliestMs: NOW, latestMs: NOW + 4 * 60 * MIN,
  }, 'mcp-test-peer');
  expect(joined.ok).toBe(true);
  const client = await connect(agenda);
  try {
    const listed = await call(client, 'whatsapp_list_public_waitlist');
    expect(listed.isError).toBe(false);
    const entries = listed.json?.entries;
    if (!Array.isArray(entries)) throw new Error('expected entries array');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'Sara Nour', status: 'waiting', urgency: 0 });
    const entryId = entries[0].entryId;
    expect((await call(client, 'whatsapp_set_public_waitlist_urgency', { entryId, urgency: 9 })).isError).toBe(true);
    expect((await call(client, 'whatsapp_set_public_waitlist_urgency', { entryId, urgency: 2 })).isError).toBe(false);
    expect((await call(client, 'whatsapp_remove_public_waitlist_entry', { entryId })).isError).toBe(false);
    expect((await call(client, 'whatsapp_remove_public_waitlist_entry', { entryId })).isError).toBe(true);
    const after = await call(client, 'whatsapp_list_public_waitlist');
    const afterEntries = after.json?.entries;
    if (!Array.isArray(afterEntries)) throw new Error('expected entries array');
    expect(afterEntries[0]).toMatchObject({ status: 'left', urgency: 2 });
  } finally {
    await client.close();
  }
});

test('agenda message settings round-trip through MCP with registry validation', async () => {
  const client = await connect(agendaFixture());
  try {
    const initial = await call(client, 'whatsapp_get_agenda_message_settings');
    expect(initial.isError).toBe(false);
    expect(recordField(initial.json, 'settings')).toMatchObject({
      offerTemplate: null, reminderTemplate: null, remindersEnabled: true, reminderLeadMinutes: 1440,
    });
    const saved = await call(client, 'whatsapp_set_agenda_message_settings', {
      offerTemplate: { name: 'agenda_offer', language: 'ar', variables: ['name', 'service', 'link'] },
      reminderLeadMinutes: 120,
    });
    expect(saved.isError).toBe(false);
    expect(recordField(saved.json, 'settings')).toMatchObject({ reminderLeadMinutes: 120 });
    const invalid = await call(client, 'whatsapp_set_agenda_message_settings', {
      offerTemplate: { name: 'Bad Name', language: 'ar', variables: [] },
    });
    expect(invalid.isError).toBe(true);
    const after = await call(client, 'whatsapp_get_agenda_message_settings');
    expect(recordField(after.json, 'settings')).toMatchObject({ reminderLeadMinutes: 120 });
  } finally {
    await client.close();
  }
});

test('consent aliases list and revoke through MCP (#461)', async () => {
  const db = new Database(':memory:');
  const aliases = new Map<string, { jid: string; state: 'active' | 'revoked'; consentedAtMs: number; revokedAtMs: number | null }>();
  aliases.set(KNOWN, { jid: KNOWN, state: 'active', consentedAtMs: NOW, revokedAtMs: null });
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW, {
    consentAliases: {
      bind: () => undefined,
      list: () => [...aliases.values()],
      revoke: jid => {
        const row = aliases.get(jid);
        if (!row || row.state !== 'active') return false;
        aliases.set(jid, { ...row, state: 'revoked', revokedAtMs: NOW });
        return true;
      },
    },
  });
  agenda.configure(AGENDA_SCHEDULE);
  const client = await connect(agenda);
  try {
    const listed = await call(client, 'whatsapp_list_agenda_consent_aliases');
    expect(listed.isError).toBe(false);
    expect(listed.json?.aliases).toEqual([{ jid: KNOWN, state: 'active', consentedAtMs: NOW, revokedAtMs: null }]);
    const bad = await call(client, 'whatsapp_revoke_agenda_consent_alias', { jid: 'not-a-jid' });
    expect(bad.isError).toBe(true);
    const revoked = await call(client, 'whatsapp_revoke_agenda_consent_alias', { jid: KNOWN });
    expect(revoked.isError).toBe(false);
    expect(revoked.json?.revoked).toBe(true);
    const after = await call(client, 'whatsapp_list_agenda_consent_aliases');
    expect(after.json?.aliases).toEqual([{ jid: KNOWN, state: 'revoked', consentedAtMs: NOW, revokedAtMs: NOW }]);
  } finally {
    await client.close();
  }
});
