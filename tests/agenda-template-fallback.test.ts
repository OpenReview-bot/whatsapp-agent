import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import {
  AGENDA_SERVICE_WINDOW_MS, agendaWithinServiceWindow, planAgendaDelivery,
  verifyAgendaTemplateAuthorization,
  type AgendaDeliveryOutcome, type AgendaOutboundMessage, type AgendaTemplateRegistry,
} from '../src/agenda/message-delivery';
import { OwnerAgenda, type WhatsAppReminderPort, type WhatsAppSendSnapshot } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { PublicBooking } from '../src/agenda/public-booking';
import { registerPublicBookingRoutes } from '../src/agenda/public-booking-routes';
import type { MetaTemplateRecord, MetaTemplateSyncState } from '../src/domain/meta-template-lifecycle';
import type { SendIntent } from '../src/domain/send-ledger';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';

// #461 remainder: Meta template fallback for out-of-window waitlist offers
// and booking reminders. Monday 2026-12-21 08:00 UTC, fixture schedule
// publishes Mondays 09:00-12:00 UTC.
const T0 = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const SLOT = T0 + 60 * MIN; // 09:00
const KNOWN = '201111222333@s.whatsapp.net';
const PAGE = { slug: 'consult', serviceId: 'consult', providerId: 'p1', title: 'Consultation', enabled: true };
const SARA = { name: 'Sara Nour', phone: '+201012345678', consent: true };
const SYNCED: MetaTemplateSyncState = { lastSyncAt: T0, lastSyncComplete: true, templateCount: 2 };

function templateRecord(overrides: Partial<MetaTemplateRecord> = {}): MetaTemplateRecord {
  return {
    name: 'agenda_offer', language: 'en_US', status: 'approved', providerStatus: 'APPROVED',
    bodyText: 'Hi {{1}}, a {{2}} spot opened: {{3}}', bodyVariableCount: 3,
    lastSyncedAt: T0, ...overrides,
  };
}

function registry(records: MetaTemplateRecord[], syncState: MetaTemplateSyncState | undefined = SYNCED): AgendaTemplateRegistry {
  return (name, language) => ({
    record: records.find(r => r.name === name && r.language === language),
    syncState,
  });
}

const OFFER_TEMPLATE = { name: 'agenda_offer', language: 'en_US', variables: ['name', 'service', 'link'] as const };
const REMINDER_TEMPLATE = { name: 'agenda_reminder', language: 'en_US', variables: ['name', 'start', 'link'] as const };

function harness(options: {
  transport?: 'meta-cloud' | 'baileys';
  lastInboundAtMs?: number | ((chatId: string) => number);
  records?: MetaTemplateRecord[];
  deliver?: (message: AgendaOutboundMessage) => Promise<AgendaDeliveryOutcome>;
} = {}) {
  let now = T0;
  const db = new Database(':memory:');
  const sent: AgendaOutboundMessage[] = [];
  // Booking reminders ride the unified reminder ledger (#461): a fake
  // SendLedger port records what it was asked to send.
  const reminderSends: Array<{ deliveryId: string; chatId: string; text: string; revision: number }> = [];
  const snapshots = new Map<string, WhatsAppSendSnapshot>();
  const reminderPort: WhatsAppReminderPort = {
    transportKind: 'baileys',
    submit: async (input) => {
      reminderSends.push({ deliveryId: input.deliveryId, chatId: input.chatId, text: input.text, revision: input.revision });
      const snapshot: WhatsAppSendSnapshot = {
        intentId: `intent-${reminderSends.length}`, state: 'accepted', nativeMessageId: null, route: 'text',
      };
      snapshots.set(`${input.deliveryId}#${input.revision}`, snapshot);
      return snapshot;
    },
    lookupBySource: ({ deliveryId, revision }) => snapshots.get(`${deliveryId}#${revision}`),
    lookupById: (intentId) => [...snapshots.values()].find(snapshot => snapshot.intentId === intentId),
  };
  const agenda = new OwnerAgenda(db, 'brand-a', id => id === KNOWN, () => now, {
    deliveryContext: (chatId) => ({
      transport: options.transport ?? 'meta-cloud',
      lastInboundAtMs: typeof options.lastInboundAtMs === 'function'
        ? options.lastInboundAtMs(chatId)
        : options.lastInboundAtMs ?? 0,
    }),
    templateRegistry: registry(options.records ?? [
      templateRecord(),
      templateRecord({ name: 'agenda_reminder' }),
    ]),
    deliverAgendaMessage: options.deliver ?? (async message => { sent.push(message); return { state: 'sent' }; }),
    whatsappReminder: reminderPort,
  });
  agenda.configure(AGENDA_SCHEDULE);
  const booking = new PublicBooking(db, 'brand-a', agenda, () => now);
  const app = new Hono();
  registerPublicBookingRoutes(app, booking);
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner', booking);
  const call = (route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('content-type', 'application/json');
    return app.request(route, { ...init, headers });
  };
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    call(route, { method: 'POST', body: JSON.stringify(body), headers });
  const owner = (route: string, init: RequestInit = {}) =>
    call(route, { ...init, headers: { authorization: 'fixture-owner' } });
  return {
    db, agenda, booking, sent, reminderSends, call, post, owner,
    setNow: (ms: number) => { now = ms; },
  };
}

async function bookOut(h: ReturnType<typeof harness>) {
  for (const startMs of [SLOT, SLOT + 60 * MIN, SLOT + 120 * MIN]) {
    const held = await h.agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs });
    if (!held.appointment) throw new Error('expected hold');
    await h.agenda.confirmVerified(held.appointment.id);
  }
}

async function join(h: ReturnType<typeof harness>, who = SARA) {
  const res = await h.post('/api/public/booking/consult/waitlist', {
    ...who, earliestMs: T0, latestMs: T0 + 4 * 60 * MIN,
  });
  return { res, body: await res.json() };
}

async function freeFirstSlot(h: ReturnType<typeof harness>) {
  const booked = h.agenda.listAppointments(T0, T0 + 4 * 60 * MIN).find(a => a.startMs === SLOT);
  if (!booked) throw new Error('expected booking');
  await h.agenda.cancelVerified(booked.id);
}

test('window boundary parity: exactly 24h is closed, invalid timestamps prove nothing', () => {
  const now = T0 + AGENDA_SERVICE_WINDOW_MS;
  expect(agendaWithinServiceWindow(T0, now)).toBe(false);
  expect(agendaWithinServiceWindow(T0, now - 1)).toBe(true);
  expect(agendaWithinServiceWindow(0, T0)).toBe(false);
  expect(agendaWithinServiceWindow(T0 + 1, T0)).toBe(false);
  expect(agendaWithinServiceWindow(Number.NaN, T0)).toBe(false);

  const settings = { offerTemplate: null };
  // Baileys has no service window: text even with no inbound ever.
  expect(planAgendaDelivery({
    transport: 'baileys', lastInboundAtMs: 0, nowMs: T0, kind: 'offer', settings, values: {},
  })).toEqual({ route: 'text' });
  // Out-of-window Meta without a template holds with a named reason.
  const held = planAgendaDelivery({
    transport: 'meta-cloud', lastInboundAtMs: 0, nowMs: T0, kind: 'offer', settings, values: {},
  });
  expect(held.route).toBe('held');
  if (held.route === 'held') expect(held.holdReason).toContain('template_not_configured');
  // Reminders never plan on this queue: the reminder delivery ledger owns them.
  const retired = planAgendaDelivery({
    transport: 'baileys', lastInboundAtMs: 0, nowMs: T0, kind: 'reminder', settings, values: {},
  });
  expect(retired.route).toBe('held');
  if (retired.route === 'held') expect(retired.holdReason).toContain('reminder_retired');
  // A template variable with no value holds, naming the variable.
  const missing = planAgendaDelivery({
    transport: 'meta-cloud', lastInboundAtMs: 0, nowMs: T0, kind: 'offer',
    settings: { ...settings, offerTemplate: { ...OFFER_TEMPLATE, variables: [...OFFER_TEMPLATE.variables] } },
    values: { name: 'Sara', service: 'Consultation' },
  });
  expect(missing.route).toBe('held');
  if (missing.route === 'held') expect(missing.holdReason).toContain('template_variable_missing');
});

test('settings save validates against the synced registry and refuses unusable templates', () => {
  const pending = harness({ records: [templateRecord({ status: 'pending', providerStatus: 'PENDING' })] });
  const refused = pending.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  expect(refused.saved).toBe(false);
  if (!refused.saved) expect(refused.errors.join(' ')).toContain('pending review');

  const missing = harness({ records: [] });
  const missingResult = missing.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  expect(missingResult.saved).toBe(false);
  if (!missingResult.saved) expect(missingResult.errors.join(' ')).toContain('not found in the synced template list');

  const mismatch = harness({ records: [templateRecord({ bodyVariableCount: 2 })] });
  const mismatchResult = mismatch.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  expect(mismatchResult.saved).toBe(false);
  if (!mismatchResult.saved) expect(mismatchResult.errors.join(' ')).toContain('requires 2 variable');

  const headerMedia = harness({ records: [templateRecord({ headerFormat: 'IMAGE' })] });
  const headerResult = headerMedia.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  expect(headerResult.saved).toBe(false);
  if (!headerResult.saved) expect(headerResult.errors.join(' ')).toContain('header');

  const ok = harness();
  expect(ok.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE })).toEqual({ saved: true });
  expect(ok.agenda.messageSettings()).toEqual({ offerTemplate: { ...OFFER_TEMPLATE, variables: [...OFFER_TEMPLATE.variables] } });
  // Reminder keys from before the ledger unification are accepted and dropped.
  expect(ok.agenda.setMessageSettings({
    offerTemplate: OFFER_TEMPLATE, reminderTemplate: REMINDER_TEMPLATE, remindersEnabled: true, reminderLeadMinutes: 120,
  })).toEqual({ saved: true });
  expect(ok.agenda.messageSettings()).toEqual({ offerTemplate: { ...OFFER_TEMPLATE, variables: [...OFFER_TEMPLATE.variables] } });
  // Malformed shapes refuse without touching saved settings.
  expect(ok.agenda.setMessageSettings({ offerTemplate: { name: 'Bad Name', language: 'en_US', variables: [] } }).saved).toBe(false);
  expect(ok.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE, unknownKey: true }).saved).toBe(false);
  expect(ok.agenda.messageSettings()).toEqual({ offerTemplate: { ...OFFER_TEMPLATE, variables: [...OFFER_TEMPLATE.variables] } });
});

test('out-of-window public offer rides the approved template with the claim link', async () => {
  const h = harness({ lastInboundAtMs: 0 });
  h.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  h.booking.configurePage(PAGE);
  await bookOut(h);
  const sara = await join(h);
  await freeFirstSlot(h);

  expect(h.sent).toHaveLength(1);
  const message = h.sent[0];
  if (!message) throw new Error('expected template delivery');
  expect(message.route).toBe('template');
  expect(message.template?.name).toBe('agenda_offer');
  expect(message.template?.parameters[0]).toBe('Sara Nour');
  expect(message.template?.parameters[1]).toBe('Consultation');
  expect(message.template?.parameters[2]).toBe(`/book/waitlist/${sara.body.token}`);
  expect(message.sourceId).toMatch(/^agenda-offer:/);
  const entry = h.booking.ownerWaitlist()[0];
  expect(entry?.deliveryState).toBe('sent');
  expect(entry?.deliveryRoute).toBe('template');
});

test('in-window and Baileys offers keep the free-form text path', async () => {
  const inWindow = harness({ lastInboundAtMs: T0 - 60 * MIN });
  inWindow.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  inWindow.booking.configurePage(PAGE);
  await bookOut(inWindow);
  await join(inWindow);
  await freeFirstSlot(inWindow);
  expect(inWindow.sent[0]?.route).toBe('text');
  expect(inWindow.sent[0]?.text).toContain('/book/waitlist/');

  const baileys = harness({ transport: 'baileys', lastInboundAtMs: 0 });
  baileys.booking.configurePage(PAGE);
  await bookOut(baileys);
  await join(baileys);
  await freeFirstSlot(baileys);
  expect(baileys.sent[0]?.route).toBe('text');
});

test('out-of-window offer without a template holds visibly, then sends once configured', async () => {
  const h = harness({ lastInboundAtMs: 0 });
  h.booking.configurePage(PAGE);
  await bookOut(h);
  await join(h);
  await freeFirstSlot(h);

  expect(h.sent).toHaveLength(0);
  const held = h.booking.ownerWaitlist()[0];
  expect(held?.deliveryState).toBe('held');
  expect(held?.holdReason).toContain('template_not_configured');
  // The offer itself stays live while delivery holds.
  expect(held?.status).toBe('offered');

  h.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  await h.agenda.tick();
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.route).toBe('template');
  expect(h.booking.ownerWaitlist()[0]?.deliveryState).toBe('sent');
});

test('dispatch-blocked template holds without burning attempts and retries on tick', async () => {
  let blocked = true;
  const h = harness({
    lastInboundAtMs: 0,
    deliver: async () => blocked
      ? { state: 'held', holdReason: 'dispatch_blocked: Meta template "agenda_offer" is paused by Meta' }
      : { state: 'sent' },
  });
  h.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  h.booking.configurePage(PAGE);
  await bookOut(h);
  await join(h);
  await freeFirstSlot(h);
  expect(h.booking.ownerWaitlist()[0]?.deliveryState).toBe('held');
  expect(h.booking.ownerWaitlist()[0]?.holdReason).toContain('paused by Meta');

  await h.agenda.tick();
  expect(h.booking.ownerWaitlist()[0]?.deliveryState).toBe('held');
  blocked = false;
  await h.agenda.tick();
  expect(h.booking.ownerWaitlist()[0]?.deliveryState).toBe('sent');
});

test('a confirmed booking queues no reminder on the offer queue; the reminder ledger sends it once', async () => {
  const h = harness({ lastInboundAtMs: T0 - 30 * MIN });
  const held = await h.agenda.holdVerified({ serviceId: 'consult', providerId: 'p1', contactId: KNOWN, startMs: SLOT });
  if (!held.appointment) throw new Error('expected hold');
  await h.agenda.confirmVerified(held.appointment.id);
  expect(h.agenda.outboundForAppointment(held.appointment.id)).toHaveLength(0);

  // The default 1440-minute WhatsApp lead is already due for a slot an hour out.
  await h.agenda.tick();
  expect(h.reminderSends).toHaveLength(1);
  expect(h.reminderSends[0]?.chatId).toBe(KNOWN);
  expect(h.sent.some(message => (message.kind as string) === 'reminder')).toBe(false);
  // Never twice: the next tick reconciles the same intent.
  await h.agenda.tick();
  expect(h.reminderSends).toHaveLength(1);
});

test('a public booking reminder goes through the reminder ledger to the visitor\'s consented phone', async () => {
  const h = harness({ lastInboundAtMs: 0 });
  h.booking.configurePage(PAGE);
  const hold = await h.post('/api/public/booking/consult/hold', { ...SARA, startMs: SLOT });
  expect(hold.status).toBe(201);
  const holdBody = await hold.json();
  const confirm = await h.post('/api/public/booking/confirm', { token: holdBody.token });
  expect(confirm.status).toBe(200);

  await h.agenda.tick();
  expect(h.reminderSends).toHaveLength(1);
  expect(h.reminderSends[0]?.chatId).toBe('201012345678@s.whatsapp.net');
  expect(h.sent.some(message => (message.kind as string) === 'reminder')).toBe(false);
});

test('internal waitlist offer notifies the contact and holds out-of-window without a template', async () => {
  const h = harness({ lastInboundAtMs: 0 });
  await bookOut(h);
  const entry = h.agenda.joinWaitlist({
    serviceId: 'consult', providerId: 'p1', contactId: KNOWN,
    earliestMs: T0, latestMs: T0 + 4 * 60 * MIN, urgency: 0, consent: true,
  });
  if (!entry) throw new Error('expected waitlist entry');
  await freeFirstSlot(h);
  const row = h.agenda.outboundForEntry(entry.id);
  expect(row?.state).toBe('held');
  expect(row?.holdReason).toContain('template_not_configured');
  expect(h.sent).toHaveLength(0);

  // Window reopens (contact writes): the held offer sends as text.
  const h2 = harness({ lastInboundAtMs: T0 - 5 * MIN });
  await bookOut(h2);
  const entry2 = h2.agenda.joinWaitlist({
    serviceId: 'consult', providerId: 'p1', contactId: KNOWN,
    earliestMs: T0, latestMs: T0 + 4 * 60 * MIN, urgency: 0, consent: true,
  });
  if (!entry2) throw new Error('expected waitlist entry');
  await freeFirstSlot(h2);
  expect(h2.sent[0]?.kind).toBe('offer');
  expect(h2.sent[0]?.route).toBe('text');
  expect(h2.agenda.outboundForEntry(entry2.id)?.state).toBe('sent');
});

test('template verifier re-checks config, lifecycle, consent, and relevance at dispatch', async () => {
  const h = harness({ lastInboundAtMs: 0 });
  h.agenda.setMessageSettings({ offerTemplate: OFFER_TEMPLATE });
  h.booking.configurePage(PAGE);
  await bookOut(h);
  await join(h);
  await freeFirstSlot(h);
  const message = h.sent[0];
  if (!message) throw new Error('expected offer message');

  const intent: SendIntent = {
    id: 'intent-fixture', payloadHash: 'fixture', state: 'attempting',
    attemptCount: 1, nextAttemptAt: T0, createdAt: T0, updatedAt: T0,
    sourceKind: 'autopilot', sourceId: message.sourceId, sourceRevision: 1,
    actionKind: 'template', chatId: message.chatId, text: '',
    policyRevision: 1, expiresAt: message.expiresAtMs,
    template: { name: 'agenda_offer', languageCode: 'en_US' },
    templateEligibility: {
      consentRef: message.consentRef, optedInAtMs: message.optedInAtMs,
      sourceWorkflowId: 'agenda-booking', relevanceVerifiedAtMs: T0,
      quietHours: { from: 0, to: 0, timeZone: 'UTC' },
    },
  };
  const lookups = {
    settings: () => h.agenda.messageSettings(),
    registry: registry([templateRecord()]),
    evidence: (candidate: SendIntent, atMs: number) => h.agenda.templateEvidence(candidate.sourceId, atMs),
  };
  const proof = verifyAgendaTemplateAuthorization(intent, T0, lookups);
  expect(proof.approvedTemplate).toEqual({ name: 'agenda_offer', languageCode: 'en_US' });
  expect(proof.consentRef).toBe(message.consentRef);

  // Paused at Meta since the intent was created: dispatch fails closed.
  expect(() => verifyAgendaTemplateAuthorization(intent, T0, {
    ...lookups,
    registry: registry([templateRecord({ status: 'paused', providerStatus: 'PAUSED' })]),
  })).toThrow('paused by Meta');
  // No synced approval record: agenda sends fail closed.
  expect(() => verifyAgendaTemplateAuthorization(intent, T0, {
    ...lookups, registry: () => ({ record: undefined, syncState: undefined }),
  })).toThrow('no synced approval record');
  // Consent mismatch: the intent's claims prove nothing.
  const eligibility = intent.templateEligibility;
  if (!eligibility) throw new Error('expected template eligibility');
  expect(() => verifyAgendaTemplateAuthorization({
    ...intent,
    templateEligibility: { ...eligibility, optedInAtMs: T0 - 1 },
  }, T0, lookups)).toThrow('evidence changed');
  // Offer lapsed: relevance is gone.
  expect(() => verifyAgendaTemplateAuthorization(intent, message.expiresAtMs + 1, lookups))
    .toThrow('evidence changed');
});

test('REST message-settings round-trip refuses unapproved templates with reasons', async () => {
  const h = harness({ records: [templateRecord({ status: 'rejected', providerStatus: 'REJECTED', rejectedReason: 'spam' })] });
  const refused = await h.owner('/api/agenda/message-settings', {
    method: 'PUT', body: JSON.stringify({ offerTemplate: OFFER_TEMPLATE }),
  });
  expect(refused.status).toBe(400);
  expect(JSON.stringify(await refused.json())).toContain('rejected by Meta');

  const saved = await h.owner('/api/agenda/message-settings', {
    method: 'PUT', body: JSON.stringify({ offerTemplate: null, remindersEnabled: false, reminderLeadMinutes: 60 }),
  });
  expect(saved.status).toBe(200);
  const read = await (await h.owner('/api/agenda/message-settings')).json();
  expect(read.settings).toEqual({ offerTemplate: null });
  // Owner gate applies.
  expect((await h.call('/api/agenda/message-settings')).status).toBe(403);
});
