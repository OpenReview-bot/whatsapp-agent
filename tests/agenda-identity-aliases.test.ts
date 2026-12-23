import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda, type WhatsAppSendSnapshot } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { PublicBooking } from '../src/agenda/public-booking';
import { registerPublicBookingRoutes } from '../src/agenda/public-booking-routes';
import {
  ContactIdentityDirectory, IdentityEvidenceError, RecipientBindingChangedError,
} from '../src/identity/contact-directory';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';

// #461 remainder: consent-based identity aliases for never-messaged public
// visitors. Deliveries to a visitor who never messaged the business held as
// recipient_identity_unbound because the Meta send ledger binds recipients
// through the contact-identity directory, which only learns aliases from
// transport observations. A public form's explicit consent now binds the
// entered phone as a delivery identity.
const T0 = Date.parse('2026-12-21T08:00:00Z');
const MIN = 60_000;
const SLOT = T0 + 60 * MIN;
const BRAND = 'brand-a';
const JID = '201012345678@s.whatsapp.net';
const PAGE = { slug: 'consult', serviceId: 'consult', providerId: 'p1', title: 'Consultation', enabled: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function jsonRecord(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('expected a JSON object response');
  return body;
}

function directory(now: () => number = () => T0) {
  return new ContactIdentityDirectory({ now });
}

function bind(dir: ContactIdentityDirectory, overrides: Record<string, unknown> = {}) {
  return dir.bindConsentAlias({
    brandId: BRAND, phone: '+201012345678', consent: true,
    consentRef: 'agenda-booking:appt-1', consentAtMs: T0, ...overrides,
  });
}

test('binding without the consent literal is refused and creates nothing', () => {
  const dir = directory();
  for (const consent of [false, undefined, 'yes', 1, null]) {
    expect(() => bind(dir, { consent })).toThrow(IdentityEvidenceError);
  }
  expect(dir.resolve({ brandId: BRAND, jid: JID })).toBeUndefined();
  expect(() => dir.bindRecipient({ brandId: BRAND, jid: JID })).toThrow(RecipientBindingChangedError);
});

test('consent binds a never-messaged phone as a bindable delivery identity', () => {
  const dir = directory();
  const { identity, created } = bind(dir);
  expect(created).toBe(true);
  expect(identity.jid).toBe(JID);
  expect(identity.source).toBe('consent_alias');
  // A consent alias is a delivery binding, never identity proof.
  expect(identity.verified).toBe(false);
  const binding = dir.bindRecipient({ brandId: BRAND, jid: JID });
  expect(dir.revalidateRecipient(binding)).toBe(JID);
  const state = dir.consentAliasState(BRAND, JID);
  expect(state?.state).toBe('active');
  expect(state?.consentedAtMs).toBe(T0);
});

test('phone normalization parity: trunk, 00-prefix, and Arabic digits bind one identity', () => {
  const dir = directory();
  bind(dir, { phone: '0101 234 5678' });
  const again = bind(dir, { phone: '00201012345678', consentRef: 'agenda-waitlist:entry-9' });
  expect(again.created).toBe(false);
  expect(again.identity.jid).toBe(JID);
  const arabic = bind(dir, { phone: '+٢٠١٠١٢٣٤٥٦٧٨', consentRef: 'agenda-booking:appt-2' });
  expect(arabic.identity.jid).toBe(JID);
  expect(dir.listConsentAliases(BRAND)).toHaveLength(1);
});

test('an unparseable phone binds nothing', () => {
  const dir = directory();
  expect(() => bind(dir, { phone: 'call-me' })).toThrow(IdentityEvidenceError);
  expect(() => bind(dir, { phone: '+20 101 234 5678 ext 9' })).toThrow(IdentityEvidenceError);
  expect(dir.listConsentAliases(BRAND)).toHaveLength(0);
});

test('revoke stops delivery binding and fails queued revalidation', () => {
  const dir = directory();
  bind(dir);
  const queued = dir.bindRecipient({ brandId: BRAND, jid: JID });
  expect(dir.revokeConsentAlias({ brandId: BRAND, jid: JID, reason: 'owner_revoke' })).toBe(true);
  expect(() => dir.bindRecipient({ brandId: BRAND, jid: JID })).toThrow(RecipientBindingChangedError);
  expect(() => dir.revalidateRecipient(queued)).toThrow(RecipientBindingChangedError);
  expect(dir.consentAliasState(BRAND, JID)?.state).toBe('revoked');
  // Revoking twice is a no-op, not an error.
  expect(dir.revokeConsentAlias({ brandId: BRAND, jid: JID, reason: 'owner_revoke' })).toBe(false);
});

test('stale consent cannot resurrect a revoked alias; fresh consent can', () => {
  let now = T0;
  const dir = directory(() => now);
  bind(dir);
  now = T0 + 10 * MIN;
  dir.revokeConsentAlias({ brandId: BRAND, jid: JID, reason: 'opt_out' });
  // The original form submission replayed after the opt-out: refused.
  expect(() => bind(dir)).toThrow(IdentityEvidenceError);
  expect(() => dir.bindRecipient({ brandId: BRAND, jid: JID })).toThrow(RecipientBindingChangedError);
  // A genuinely new consent after the revoke rebinds.
  now = T0 + 20 * MIN;
  const rebound = bind(dir, { consentRef: 'agenda-booking:appt-3', consentAtMs: now });
  expect(rebound.created).toBe(false);
  expect(dir.consentAliasState(BRAND, JID)?.state).toBe('active');
  expect(dir.bindRecipient({ brandId: BRAND, jid: JID }).jid).toBe(JID);
});

test('binding over a transport-observed identity keeps the transport identity', () => {
  const dir = directory();
  const observed = dir.observeAlias({ brandId: BRAND, jid: JID });
  const { identity, created } = bind(dir);
  expect(created).toBe(false);
  expect(identity.source).toBe('transport_observation');
  expect(identity.contactId).toBe(observed.contactId);
});

test('the phone messaging later upgrades the consent alias in place', () => {
  const dir = directory();
  const { identity } = bind(dir);
  const observed = dir.observeAlias({ brandId: BRAND, jid: JID });
  expect(observed.source).toBe('transport_observation');
  expect(observed.contactId).toBe(identity.contactId);
  // After the upgrade a consent revoke no longer unbinds the real contact.
  dir.revokeConsentAlias({ brandId: BRAND, jid: JID, reason: 'opt_out' });
  expect(dir.bindRecipient({ brandId: BRAND, jid: JID }).jid).toBe(JID);
});

test('the audit trail records bind, conflict, and revoke without raw consent refs', () => {
  let now = T0;
  const dir = directory(() => now);
  bind(dir);
  now = T0 + MIN;
  dir.revokeConsentAlias({ brandId: BRAND, jid: JID, reason: 'erasure' });
  expect(() => bind(dir)).toThrow(IdentityEvidenceError);
  const audit = dir.consentAliasAudit(BRAND, JID);
  expect(audit.map(row => row.action)).toEqual(['bind', 'revoke', 'conflict_stale_consent']);
  for (const row of audit) expect(JSON.stringify(row)).not.toContain('appt-1');
});

function harness() {
  let now = T0;
  const db = new Database(':memory:');
  const dir = directory(() => now);
  const sent: Array<{ chatId: string }> = [];
  // Booking reminders ride the unified reminder ledger (#461); this port
  // mirrors the runtime's SendLedger, which binds through the directory.
  const snapshots = new Map<string, WhatsAppSendSnapshot>();
  const agenda = new OwnerAgenda(db, BRAND, () => false, () => now, {
    whatsappReminder: {
      transportKind: 'baileys',
      submit: async ({ deliveryId, chatId, revision }) => {
        dir.bindRecipient({ brandId: BRAND, jid: chatId });
        sent.push({ chatId });
        const snapshot: WhatsAppSendSnapshot = {
          intentId: `intent-${sent.length}`, state: 'accepted', nativeMessageId: null, route: 'text',
        };
        snapshots.set(`${deliveryId}#${revision}`, snapshot);
        return snapshot;
      },
      lookupBySource: ({ deliveryId, revision }) => snapshots.get(`${deliveryId}#${revision}`),
      lookupById: intentId => [...snapshots.values()].find(snapshot => snapshot.intentId === intentId),
    },
    deliveryContext: () => ({ transport: 'baileys', lastInboundAtMs: 0 }),
    deliverAgendaMessage: async message => {
      // Mirror the runtime: the send ledger binds through the directory.
      try {
        dir.bindRecipient({ brandId: BRAND, jid: message.chatId });
      } catch {
        return {
          state: 'held',
          holdReason: 'recipient_identity_unbound: this WhatsApp number has no verified contact identity yet',
        };
      }
      sent.push({ chatId: message.chatId });
      return { state: 'sent' };
    },
    consentAliases: {
      bind: input => { dir.bindConsentAlias({ brandId: BRAND, ...input }); },
      list: () => dir.listConsentAliases(BRAND),
      revoke: jid => dir.revokeConsentAlias({ brandId: BRAND, jid, reason: 'owner_revoke' }),
    },
  });
  agenda.configure(AGENDA_SCHEDULE);
  const booking = new PublicBooking(db, BRAND, agenda, () => now);
  booking.configurePage(PAGE);
  const app = new Hono();
  registerPublicBookingRoutes(app, booking);
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner', booking);
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(route, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    });
  const owner = (route: string, init: RequestInit = {}) =>
    app.request(route, { ...init, headers: { authorization: 'fixture-owner', 'content-type': 'application/json' } });
  return {
    dir, agenda, booking, sent, post, owner,
    advance: (ms: number) => { now += ms; },
  };
}

test('a public booking binds the visitor phone so the reminder can send', async () => {
  const h = harness();
  const holdRes = await h.post('/api/public/booking/consult/hold', {
    startMs: SLOT, name: 'Sara Nour', phone: '01012345678', consent: true,
  });
  expect(holdRes.status).toBe(201);
  const held = await jsonRecord(holdRes);
  if (typeof held.token !== 'string') throw new Error('expected hold token');
  expect(h.dir.consentAliasState(BRAND, JID)?.state).toBe('active');
  const confirmRes = await h.post('/api/public/booking/confirm', { token: held.token });
  expect(confirmRes.status).toBe(200);
  // Reminder lead is 24h by default; this slot is 1h out, so it is due now.
  await h.agenda.tick();
  expect(h.sent.map(s => s.chatId)).toContain(JID);
});

test('a held unbound delivery releases once consent binds the identity', async () => {
  const h = harness();
  // Book with an email only: no phone, no alias, reminder cannot bind.
  const holdRes = await h.post('/api/public/booking/consult/hold', {
    startMs: SLOT, name: 'Sara Nour', phone: '+201012345678', consent: true,
  });
  expect(holdRes.status).toBe(201);
  const held = await jsonRecord(holdRes);
  if (typeof held.token !== 'string') throw new Error('expected hold token');
  await h.post('/api/public/booking/confirm', { token: held.token });
  // Revoke before the tick: the reminder holds unbound.
  h.dir.revokeConsentAlias({ brandId: BRAND, jid: JID, reason: 'owner_revoke' });
  await h.agenda.tick();
  expect(h.sent).toHaveLength(0);
  // Fresh consent (a new waitlist join) rebinds; the held row releases.
  h.advance(5 * MIN);
  const joinRes = await h.post('/api/public/booking/consult/waitlist', {
    name: 'Sara Nour', phone: '+201012345678', consent: true,
    earliestMs: SLOT, latestMs: SLOT + 2 * 60 * MIN,
  });
  expect(joinRes.status).toBe(201);
  await h.agenda.tick();
  expect(h.sent.map(s => s.chatId)).toContain(JID);
});

test('owner surfaces list and revoke consent aliases, superseding pending deliveries', async () => {
  const h = harness();
  const held = await jsonRecord(await h.post('/api/public/booking/consult/hold', {
    startMs: SLOT, name: 'Sara Nour', phone: '+201012345678', consent: true,
  }));
  if (typeof held.token !== 'string') throw new Error('expected hold token');
  await h.post('/api/public/booking/confirm', { token: held.token });
  const listed = await jsonRecord(await h.owner('/api/agenda/consent-aliases'));
  expect(listed.aliases).toEqual([{ jid: JID, state: 'active', consentedAtMs: T0, revokedAtMs: null }]);
  const revoked = await jsonRecord(await h.owner('/api/agenda/consent-aliases/revoke', {
    method: 'POST', body: JSON.stringify({ jid: JID }),
  }));
  expect(revoked.revoked).toBe(true);
  await h.agenda.tick();
  expect(h.sent).toHaveLength(0);
  const status = await jsonRecord(await h.owner('/api/agenda/status'));
  if (!isRecord(status.counts)) throw new Error('expected status counts');
  expect(status.counts.consentAliasesActive).toBe(0);
  expect(status.counts.consentAliasesRevoked).toBe(1);
});
