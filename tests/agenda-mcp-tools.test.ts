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
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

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
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(mockModel), memory),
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
    'whatsapp_get_booking_payments',
    'whatsapp_get_reminder_channels',
    'whatsapp_join_waitlist',
    'whatsapp_list_agenda_consent_aliases',
    'whatsapp_list_appointments',
    'whatsapp_list_booking_offers',
    'whatsapp_list_public_booking_pages',
    'whatsapp_list_public_waitlist',
    'whatsapp_list_reminder_deliveries',
    'whatsapp_list_reminder_optouts',
    'whatsapp_manage_booking_payment',
    'whatsapp_manage_reminder_suppression',
    'whatsapp_offer_booking_slots',
    'whatsapp_remove_public_booking_page',
    'whatsapp_remove_public_waitlist_entry',
    'whatsapp_reschedule_appointment',
    'whatsapp_revoke_agenda_consent_alias',
    'whatsapp_set_agenda_message_settings',
    'whatsapp_set_booking_payments',
    'whatsapp_set_public_waitlist_urgency',
    'whatsapp_set_reminder_channels',
    'whatsapp_test_reminder_channel',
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
  expect(agendaTools.find(t => t.name === 'whatsapp_get_reminder_channels')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_list_reminder_deliveries')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_book_appointment')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_list_agenda_consent_aliases')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_revoke_agenda_consent_alias')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_set_reminder_channels')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_get_booking_payments')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_set_booking_payments')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_manage_booking_payment')?.readOnly).toBeFalsy();
  expect(agendaTools.find(t => t.name === 'whatsapp_list_booking_offers')?.readOnly).toBe(true);
  expect(agendaTools.find(t => t.name === 'whatsapp_offer_booking_slots')?.readOnly).toBeFalsy();
});

test('booking payment tools round-trip: priced book holds payment_pending, mark_paid confirms', async () => {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW, {
    env: {
      PAY_CHECKOUT_URL: 'https://pay.example.com/checkout',
      PAY_API_SECRET: ['pay', 'api', 'secret'].join('-'),
      PAY_WEBHOOK_SECRET: ['pay', 'wh', 'secret'].join('-'),
    },
    paymentSender: async () => ({
      status: 201, headers: new Headers(),
      body: (async function* () {
        yield new TextEncoder().encode(JSON.stringify({
          checkout_url: 'https://pay.example.com/c/mcp1', provider_ref: 'prov_mcp',
        }));
      })(),
    }),
    paymentLookup: async () => ['93.184.216.34'],
  });
  agenda.configure(AGENDA_SCHEDULE);
  const client = await connect(agenda);
  try {
    const set = await call(client, 'whatsapp_set_booking_payments', {
      config: {
        checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
      },
      serviceId: 'consult', providerId: 'p1',
      payment: { amountMinor: 12_500, currency: 'EGP' },
    });
    expect(set.isError).toBe(false);
    expect(set.json?.checkoutResolvable).toBe(true);
    const badPrice = await call(client, 'whatsapp_set_booking_payments', {
      serviceId: 'consult', providerId: 'p1', payment: { amountMinor: 100, currency: 'JPY' },
    });
    expect(badPrice.isError).toBe(true);
    const booked = await call(client, 'whatsapp_book_appointment', {
      serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT,
    });
    expect(booked.isError).toBe(false);
    const payment = recordField(booked.json, 'payment');
    expect(payment.state).toBe('payment_pending');
    expect(payment.checkoutUrl).toBe('https://pay.example.com/c/mcp1');
    const appointment = recordField(booked.json, 'appointment');
    expect(appointment.status).toBe('held');
    const marked = await call(client, 'whatsapp_manage_booking_payment', {
      action: 'mark_paid', appointmentId: appointment.id,
    });
    expect(marked.isError).toBe(false);
    expect(recordField(marked.json, 'payment').state).toBe('paid_manual');
    const listed = await call(client, 'whatsapp_list_appointments', {
      fromMs: NOW, toMs: NOW + 48 * 60 * 60_000,
    });
    const rows: unknown = listed.json?.appointments;
    const firstRow = Array.isArray(rows) && isRecord(rows[0]) ? rows[0] : {};
    expect(firstRow.status).toBe('confirmed');
    const state = await call(client, 'whatsapp_get_booking_payments');
    expect(recordField(state.json, 'counts').paid_manual).toBe(1);
  } finally {
    await client.close();
  }
});

test('deposit tools round-trip: deposit mark confirms, balance mark settles, partial refund tracks', async () => {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW, {
    env: {
      PAY_CHECKOUT_URL: 'https://pay.example.com/checkout',
      PAY_API_SECRET: ['mcp', 'api'].join('-'),
      PAY_WEBHOOK_SECRET: ['mcp', 'wh'].join('-'),
    },
    paymentSender: async (req: { body?: string | Uint8Array }) => ({
      status: 201, headers: new Headers(),
      body: (async function* () {
        yield new TextEncoder().encode(JSON.stringify({
          checkout_url: `https://pay.example.com/c/${(typeof req.body === 'string' ? req.body : req.body ? new TextDecoder().decode(req.body) : '').includes('"leg":"balance"') ? 'bal' : 'dep'}`,
          provider_ref: 'prov_mcp',
        }));
      })(),
    }),
    paymentLookup: async () => ['93.184.216.34'],
  });
  agenda.configure(AGENDA_SCHEDULE);
  const client = await connect(agenda);
  try {
    const set = await call(client, 'whatsapp_set_booking_payments', {
      config: {
        checkoutEndpointEnv: 'PAY_CHECKOUT_URL', apiSecretEnv: 'PAY_API_SECRET', webhookSecretEnv: 'PAY_WEBHOOK_SECRET',
      },
      serviceId: 'consult', providerId: 'p1',
      payment: { amountMinor: 20_000, currency: 'EGP', deposit: { kind: 'percent', percent: 25 } },
    });
    expect(set.isError).toBe(false);
    const badDeposit = await call(client, 'whatsapp_set_booking_payments', {
      serviceId: 'consult', providerId: 'p1',
      payment: { amountMinor: 20_000, currency: 'EGP', deposit: { kind: 'percent', percent: 100 } },
    });
    expect(badDeposit.isError).toBe(true);
    const booked = await call(client, 'whatsapp_book_appointment', {
      serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT,
    });
    const payment = recordField(booked.json, 'payment');
    expect(payment.state).toBe('payment_pending');
    expect(payment.depositMinor).toBe(5_000);
    expect(payment.balanceMinor).toBe(15_000);
    expect(payment.checkoutUrl).toBe('https://pay.example.com/c/dep');
    const appointment = recordField(booked.json, 'appointment');
    const depositMarked = await call(client, 'whatsapp_manage_booking_payment', {
      action: 'mark_paid', appointmentId: appointment.id,
    });
    expect(recordField(depositMarked.json, 'payment').state).toBe('balance_pending');
    expect(recordField(depositMarked.json, 'payment').balanceCheckoutUrl).toBe('https://pay.example.com/c/bal');
    const balanceMarked = await call(client, 'whatsapp_manage_booking_payment', {
      action: 'mark_paid', appointmentId: appointment.id,
    });
    expect(recordField(balanceMarked.json, 'payment').state).toBe('paid_manual');
    const refundReq = await call(client, 'whatsapp_manage_booking_payment', {
      action: 'request_refund', appointmentId: appointment.id,
    });
    expect(recordField(refundReq.json, 'payment').state).toBe('refund_pending');
    const partial = await call(client, 'whatsapp_manage_booking_payment', {
      action: 'complete_refund', appointmentId: appointment.id, amountMinor: 5_000,
    });
    expect(recordField(partial.json, 'payment').state).toBe('partially_refunded');
    expect(recordField(partial.json, 'payment').refundedMinor).toBe(5_000);
    const over = await call(client, 'whatsapp_manage_booking_payment', {
      action: 'complete_refund', appointmentId: appointment.id, amountMinor: 99_999,
    });
    expect(over.isError).toBe(true);
    const state = await call(client, 'whatsapp_get_booking_payments');
    expect(recordField(state.json, 'counts').partially_refunded).toBe(1);
  } finally {
    await client.close();
  }
});

test('reminder channel tools round-trip config, contacts, and suppressions', async () => {
  const client = await connect(agendaFixture());
  try {
    const before = await call(client, 'whatsapp_get_reminder_channels');
    expect(before.isError).toBe(false);
    expect(before.json?.emailConfigured).toBe(false);
    const set = await call(client, 'whatsapp_set_reminder_channels', {
      serviceId: 'consult', providerId: 'p1',
      reminderChannels: { leadMinutes: [1440, 60], email: true, sms: true },
      transports: {
        smtp: { hostEnv: 'WA_REM_SMTP_HOST', secure: 'starttls', fromEnv: 'WA_REM_SMTP_FROM' },
        smsWebhook: { urlEnv: 'WA_REM_SMS_URL', secretEnv: 'WA_REM_SMS_SECRET' },
      },
    });
    expect(set.isError).toBe(false);
    const badSecret = await call(client, 'whatsapp_set_reminder_channels', {
      transports: { smtp: { hostEnv: 'not-an-env-name', secure: 'tls', fromEnv: 'WA_REM_SMTP_FROM' }, smsWebhook: null },
    });
    expect(badSecret.isError).toBe(true);
    const contact = await call(client, 'whatsapp_manage_reminder_suppression', {
      action: 'set_contact', contactId: KNOWN, email: 'person@example.test', locale: 'ar',
    });
    expect(contact.isError).toBe(false);
    const suppressed = await call(client, 'whatsapp_manage_reminder_suppression', {
      action: 'suppress', channel: 'email', address: 'Person@Example.test', reason: 'unsubscribe',
    });
    expect(suppressed.isError).toBe(false);
    const deliveries = await call(client, 'whatsapp_list_reminder_deliveries', { limit: 10 });
    expect(deliveries.isError).toBe(false);
    expect(deliveries.json?.deliveries).toEqual([]);
    // The owner suppression above is in the opt-out audit trail with its source.
    const optouts = await call(client, 'whatsapp_list_reminder_optouts', { limit: 10 });
    expect(optouts.isError).toBe(false);
    const events = optouts.json?.events;
    if (!Array.isArray(events)) throw new Error('expected events array');
    expect(events).toHaveLength(1);
    expect(isRecord(events[0]) && events[0].action).toBe('suppressed');
    expect(isRecord(events[0]) && events[0].source).toBe('owner');
    const suppressions = optouts.json?.suppressions;
    if (!Array.isArray(suppressions)) throw new Error('expected suppressions array');
    expect(isRecord(suppressions[0]) && suppressions[0].source).toBe('owner');
  } finally {
    await client.close();
  }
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
    expect(recordField(initial.json, 'settings')).toEqual({ offerTemplate: null });
    const offerTemplate = { name: 'agenda_offer', language: 'ar', variables: ['name', 'service', 'link'] };
    const saved = await call(client, 'whatsapp_set_agenda_message_settings', { offerTemplate });
    expect(saved.isError).toBe(false);
    expect(recordField(saved.json, 'settings')).toEqual({ offerTemplate });
    const invalid = await call(client, 'whatsapp_set_agenda_message_settings', {
      offerTemplate: { name: 'Bad Name', language: 'ar', variables: [] },
    });
    expect(invalid.isError).toBe(true);
    const after = await call(client, 'whatsapp_get_agenda_message_settings');
    expect(recordField(after.json, 'settings')).toEqual({ offerTemplate });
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
