import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { isRecord } from '../src/domain/sqlite-values';
import {
  parseReminderChannels, parseReminderTransports, renderReminderText,
  normalizeEmail, normalizePhone, sendSmtpMail, sendSmsWebhook,
  type SmtpSocket,
} from '../src/agenda/reminder-channels';

const now = Date.parse('2026-12-21T08:00:00Z'); // Monday
const mins = 60_000;
const known = '201111222333@s.whatsapp.net';
const baseSchedule = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 0: [{ start: '08:00', end: '20:00' }], 1: [{ start: '08:00', end: '20:00' }],
    2: [{ start: '08:00', end: '20:00' }], 3: [{ start: '08:00', end: '20:00' }],
    4: [{ start: '08:00', end: '20:00' }], 5: [{ start: '08:00', end: '20:00' }],
    6: [{ start: '08:00', end: '20:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 10, minLeadMin: 0, horizonDays: 7,
};
const channels = { leadMinutes: [60, 1440], email: true, sms: true, whatsapp: false };
const transports = {
  smtp: { hostEnv: 'WA_REM_SMTP_HOST', portEnv: 'WA_REM_SMTP_PORT', secure: 'starttls',
    userEnv: 'WA_REM_SMTP_USER', passEnv: 'WA_REM_SMTP_PASS', fromEnv: 'WA_REM_SMTP_FROM' },
  smsWebhook: { urlEnv: 'WA_REM_SMS_URL', secretEnv: 'WA_REM_SMS_SECRET' },
};
const env = {
  WA_REM_SMTP_HOST: 'smtp.example.test', WA_REM_SMTP_PORT: '587',
  WA_REM_SMTP_USER: 'mailer', WA_REM_SMTP_PASS: ['fixture', 'smtp', 'pass'].join('-'),
  WA_REM_SMTP_FROM: 'reminders@example.test',
  WA_REM_SMS_URL: 'https://sms.example.test/hook', WA_REM_SMS_SECRET: ['fixture', 'sms', 'secret'].join('-'),
};

// --- config parsing -------------------------------------------------------

test('reminder channel config: absent is WhatsApp-only, valid parses, bad shapes refuse whole', () => {
  expect(parseReminderChannels(undefined)).toEqual({ ok: true, value: null });
  expect(parseReminderChannels(null)).toEqual({ ok: true, value: null });
  expect(parseReminderChannels(channels)).toEqual({ ok: true, value: { leadMinutes: [1440, 60], email: true, sms: true, whatsapp: false } });
  expect(parseReminderChannels({ leadMinutes: [60], email: false, sms: false }).ok).toBe(true);
  expect(parseReminderChannels({ leadMinutes: [], email: true, sms: false }).ok).toBe(false); // channel on, no lead
  expect(parseReminderChannels({ leadMinutes: [60, 60], email: true, sms: false }).ok).toBe(false); // duplicate lead
  expect(parseReminderChannels({ leadMinutes: [4], email: true, sms: false }).ok).toBe(false); // lead too small
  expect(parseReminderChannels({ leadMinutes: [10081], email: true, sms: false }).ok).toBe(false); // lead too large
  expect(parseReminderChannels({ leadMinutes: [60, 120, 180, 240], email: true, sms: false }).ok).toBe(false); // >3 leads
  expect(parseReminderChannels({ leadMinutes: [60], email: 'yes', sms: false }).ok).toBe(false);
  expect(parseReminderChannels({ leadMinutes: [60], email: true, sms: false, telegram: true }).ok).toBe(false); // unknown key
  expect(parseReminderChannels({ leadMinutes: [60.5], email: true, sms: false }).ok).toBe(false);
});

test('transport config stores env names only and refuses secret-shaped values', () => {
  expect(parseReminderTransports(transports).ok).toBe(true);
  expect(parseReminderTransports({ smtp: null, smsWebhook: null })).toEqual({ ok: true, value: { smtp: null, smsWebhook: null, optout: null, whatsappTemplate: null, whatsappTestNumber: null } });
  expect(parseReminderTransports({ smtp: { ...transports.smtp, passEnv: 'hunter2!' }, smsWebhook: null }).ok).toBe(false);
  expect(parseReminderTransports({ smtp: { ...transports.smtp, secure: 'ssl' }, smsWebhook: null }).ok).toBe(false);
  expect(parseReminderTransports({ smtp: { hostEnv: 'WA_REM_SMTP_HOST', secure: 'tls', fromEnv: 'WA_REM_SMTP_FROM' }, smsWebhook: null }).ok).toBe(true);
  expect(parseReminderTransports({ smtp: { hostEnv: 'WA_REM_SMTP_HOST', secure: 'tls' }, smsWebhook: null }).ok).toBe(false); // fromEnv required
  expect(parseReminderTransports({ smtp: null, smsWebhook: { urlEnv: 'WA_REM_SMS_URL' } }).ok).toBe(false); // secret required
  expect(parseReminderTransports({ smtp: null, smsWebhook: null, extra: 1 }).ok).toBe(false);
});

// --- addresses + templates --------------------------------------------------

test('address normalization is strict and linear', () => {
  expect(normalizeEmail('  Person@Example.TEST ')).toBe('person@example.test');
  expect(normalizeEmail('not-an-email')).toBeNull();
  expect(normalizeEmail('a@b')).toBeNull();
  expect(normalizeEmail('a b@example.test')).toBeNull();
  expect(normalizeEmail('a@example')).toBeNull();
  expect(normalizeEmail(`${'a'.repeat(65)}@example.test`)).toBeNull();
  expect(normalizePhone('201111222333@s.whatsapp.net')).toBe('201111222333');
  expect(normalizePhone('+20 111-122-2333')).toBe('201111222333');
  expect(normalizePhone('123')).toBeNull();
  expect(normalizePhone('abcdefghij')).toBeNull();
});

test('reminder text renders localized variables and the meeting line', () => {
  const input = {
    serviceId: 'consult', startMs: Date.parse('2026-12-22T10:30:00Z'), timeZone: 'Africa/Cairo',
    meetingUrl: 'https://meet.example.test/abc', nowMs: now,
  };
  const en = renderReminderText({ ...input, locale: 'en' });
  expect(en.subject).toContain('consult');
  expect(en.text).toContain('2026-12-22');
  expect(en.text).toContain('12:30'); // Cairo is UTC+2
  expect(en.text).toContain('https://meet.example.test/abc');
  const ar = renderReminderText({ ...input, locale: 'ar' });
  expect(ar.text).toContain('2026-12-22');
  expect(ar.text).toContain('رابط الاجتماع');
  const noMeeting = renderReminderText({ ...input, locale: 'en', meetingUrl: null });
  expect(noMeeting.text).not.toContain('meet.example.test');
});

// --- SMTP transport -----------------------------------------------------------

class FakeSmtp implements SmtpSocket {
  sent: string[] = [];
  upgraded = false;
  private queue: string[];
  constructor(replies: string[]) { this.queue = [...replies]; }
  async write(data: string): Promise<void> { this.sent.push(data); }
  async readLine(): Promise<string> {
    const next = this.queue.shift();
    if (next === undefined) throw new Error('connection closed');
    return next;
  }
  async upgradeTls(): Promise<void> { this.upgraded = true; }
  close(): void { /* noop */ }
}

const smtpConfig = {
  host: 'smtp.example.test', port: 587, secure: 'starttls' as const,
  user: 'mailer', pass: 'fixture-pass', from: 'reminders@example.test',
};

test('smtp transport completes a STARTTLS + AUTH PLAIN dialogue with dot-stuffing', async () => {
  const fake = new FakeSmtp([
    '220 mail.example.test ESMTP',
    '250-mail.example.test', '250-STARTTLS', '250 AUTH PLAIN LOGIN',
    '220 2.0.0 Ready',
    '250-mail.example.test', '250 AUTH PLAIN LOGIN',
    '235 2.7.0 Authentication successful',
    '250 2.1.0 Ok', '250 2.1.5 Ok', '354 End data with <CR><LF>.<CR><LF>',
    '250 2.0.0 Ok queued', '221 Bye',
  ]);
  const result = await sendSmtpMail(smtpConfig,
    { to: 'person@example.test', subject: 'Reminder', text: 'Line one\n.starts with dot' },
    async () => fake);
  expect(result).toEqual({ ok: true, code: 'sent' });
  expect(fake.upgraded).toBe(true);
  const wire = fake.sent.join('');
  expect(wire).toContain('EHLO ');
  expect(wire).toContain('STARTTLS');
  expect(wire).toContain('AUTH PLAIN ');
  expect(wire).toContain('MAIL FROM:<reminders@example.test>');
  expect(wire).toContain('RCPT TO:<person@example.test>');
  expect(wire).toContain('\r\n..starts with dot\r\n');
  expect(wire).not.toContain('fixture-pass'); // credentials only base64 on the wire
});

test('smtp transport fails closed: missing STARTTLS, auth refusal, recipient refusal', async () => {
  const noTls = new FakeSmtp(['220 hi', '250 AUTH PLAIN']);
  expect(await sendSmtpMail(smtpConfig, { to: 'p@example.test', subject: 's', text: 't' }, async () => noTls))
    .toEqual({ ok: false, permanent: true, code: 'tls_unavailable' });
  const badAuth = new FakeSmtp([
    '220 hi', '250-STARTTLS', '250 AUTH PLAIN', '220 go', '250 AUTH PLAIN', '535 5.7.8 Bad credentials',
  ]);
  expect(await sendSmtpMail(smtpConfig, { to: 'p@example.test', subject: 's', text: 't' }, async () => badAuth))
    .toEqual({ ok: false, permanent: true, code: 'auth_failed' });
  const badRcpt = new FakeSmtp([
    '220 hi', '250-STARTTLS', '250 AUTH PLAIN', '220 go', '250 AUTH PLAIN', '235 ok',
    '250 ok', '550 5.1.1 No such user',
  ]);
  expect(await sendSmtpMail(smtpConfig, { to: 'p@example.test', subject: 's', text: 't' }, async () => badRcpt))
    .toEqual({ ok: false, permanent: true, code: 'recipient_refused' });
  const dead = new FakeSmtp([]);
  const transient = await sendSmtpMail(smtpConfig, { to: 'p@example.test', subject: 's', text: 't' }, async () => dead);
  expect(transient.ok).toBe(false);
  if (!transient.ok) expect(transient.permanent).toBe(false);
});

// --- SMS webhook transport ----------------------------------------------------

test('sms webhook signs the payload and classifies failures honestly', async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const ok = await sendSmsWebhook(
    { url: 'https://sms.example.test/hook', secret: 'fixture-secret' },
    { to: '201111222333', text: 'Reminder', reservationId: 'r1', locale: 'en', leadMinutes: 60 },
    { senderImpl: async (req) => {
      seen.push({ url: req.url, headers: req.headers, body: String(req.body) });
      return { status: 202, headers: new Headers(), body: null };
    }, lookupImpl: async () => ['93.184.216.34'], nowMs: now });
  expect(ok).toEqual({ ok: true, code: 'sent' });
  expect(seen[0]?.headers['X-WA-Signature-256']).toMatch(/^sha256=[0-9a-f]{64}$/);
  expect(JSON.parse(seen[0]?.body ?? '{}').data.to).toBe('201111222333');

  const blocked = await sendSmsWebhook(
    { url: 'https://sms.example.test/hook', secret: 'fixture-secret' },
    { to: '201111222333', text: 'Reminder', reservationId: 'r1', locale: 'en', leadMinutes: 60 },
    { senderImpl: async () => { throw new Error('should not be called'); },
      lookupImpl: async () => ['10.0.0.5'], nowMs: now });
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) { expect(blocked.permanent).toBe(true); expect(blocked.code).toBe('ssrf_blocked'); }

  const five = await sendSmsWebhook(
    { url: 'https://sms.example.test/hook', secret: 'fixture-secret' },
    { to: '201111222333', text: 'Reminder', reservationId: 'r1', locale: 'en', leadMinutes: 60 },
    { senderImpl: async () => ({ status: 503, headers: new Headers(), body: null }),
      lookupImpl: async () => ['93.184.216.34'], nowMs: now });
  expect(five.ok).toBe(false);
  if (!five.ok) expect(five.permanent).toBe(false);
});

// --- dispatch integration -------------------------------------------------------

interface Harness {
  agenda: OwnerAgenda;
  smtpCalls: Array<{ to: string; subject: string; text: string }>;
  smsCalls: Array<{ to: string; text: string }>;
  setNow: (ms: number) => void;
  book: () => Promise<string>;
}

function harness(opts: { optedOut?: boolean; smtpOk?: boolean; configureTransports?: boolean } = {}): Harness {
  const db = new Database(':memory:');
  let clock = now;
  const smtpCalls: Harness['smtpCalls'] = [];
  const smsCalls: Harness['smsCalls'] = [];
  let smtpAttempts = 0;
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === known, () => clock, {
    env,
    smtpSocketFactory: async () => {
      smtpAttempts++;
      const succeed = opts.smtpOk !== false || smtpAttempts > 1;
      return new FakeSmtp(succeed
        ? ['220 hi', '250-STARTTLS', '250 AUTH PLAIN', '220 go', '250 AUTH PLAIN', '235 ok',
          '250 ok', '250 ok', '354 go', '250 queued', '221 bye']
        : []);
    },
    smsSender: async (req) => {
      const parsed: unknown = JSON.parse(String(req.body));
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : {};
      smsCalls.push({
        to: typeof data.to === 'string' ? data.to : '',
        text: typeof data.text === 'string' ? data.text : '',
      });
      return { status: 200, headers: new Headers(), body: null };
    },
    smsLookup: async () => ['93.184.216.34'],
    isContactOptedOut: () => opts.optedOut === true,
    contactLocale: () => 'en',
  });
  expect(agenda.configure({ ...baseSchedule, reminderChannels: channels })).toBe(true);
  if (opts.configureTransports !== false) expect(agenda.configureReminderTransports(transports)).toBe(true);
  expect(agenda.setReminderContact(known, { email: 'Person@Example.test', smsPhone: null, locale: null })).toBe(true);
  return {
    agenda, smtpCalls, smsCalls,
    setNow: (ms) => { clock = ms; },
    book: async () => {
      const held = await agenda.holdVerified({
        serviceId: 'consult', providerId: 'p1', contactId: known, startMs: now + 26 * 60 * mins,
      });
      if (!held.appointment) throw new Error('hold failed');
      const confirmed = await agenda.confirmVerified(held.appointment.id);
      if (!confirmed.appointment) throw new Error('confirm failed');
      return confirmed.appointment.id;
    },
  };
}

test('tick dispatches due email+SMS reminders once, with audited sent states', async () => {
  const h = harness();
  const id = await h.book(); // starts 26h out; 1440m lead is due at +2h, 60m lead at +25h
  await h.agenda.tick(now + 60 * mins);
  expect(h.agenda.listReminderDeliveries()).toEqual([]); // nothing due yet
  h.setNow(now + 2 * 60 * mins);
  const summary = await h.agenda.tick(now + 2 * 60 * mins);
  expect(summary.remindersSent).toBe(2);
  const deliveries = h.agenda.listReminderDeliveries();
  expect(deliveries.map(d => [d.channel, d.leadMinutes, d.state])).toEqual([
    ['email', 1440, 'sent'], ['sms', 1440, 'sent'],
  ]);
  expect(deliveries[0]?.reservationId).toBe(id);
  expect(h.smsCalls).toHaveLength(1);
  expect(h.smsCalls[0]?.to).toBe('201111222333'); // WhatsApp number is the SMS default
  // A second tick at the same time never re-sends (deterministic delivery ids).
  await h.agenda.tick(now + 2 * 60 * mins);
  expect(h.smsCalls).toHaveLength(1);
  expect(h.agenda.listReminderDeliveries()).toHaveLength(2);
  // The 60-minute lead fires later.
  h.setNow(now + 25 * 60 * mins);
  await h.agenda.tick(now + 25 * 60 * mins);
  expect(h.agenda.listReminderDeliveries().filter(d => d.state === 'sent')).toHaveLength(4);
});

test('suppression parity: channel opt-out and global engagement opt-out both block sends', async () => {
  const h = harness();
  await h.book();
  expect(h.agenda.suppressReminderAddress('email', 'person@example.test', 'unsubscribe')).toBe(true);
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  const byChannel = Object.fromEntries(h.agenda.listReminderDeliveries().map(d => [d.channel, d.state]));
  expect(byChannel).toEqual({ email: 'suppressed', sms: 'sent' });

  const opted = harness({ optedOut: true });
  await opted.book();
  opted.setNow(now + 2 * 60 * mins);
  await opted.agenda.tick(now + 2 * 60 * mins);
  expect(opted.agenda.listReminderDeliveries().map(d => d.state)).toEqual(['suppressed', 'suppressed']);
  expect(opted.smsCalls).toHaveLength(0);
});

test('honest terminal states: unconfigured transport and missing address never drop silently', async () => {
  const unconfigured = harness({ configureTransports: false });
  await unconfigured.book();
  unconfigured.setNow(now + 2 * 60 * mins);
  await unconfigured.agenda.tick(now + 2 * 60 * mins);
  expect(unconfigured.agenda.listReminderDeliveries().map(d => d.state)).toEqual(['unconfigured', 'unconfigured']);

  const noAddress = harness();
  expect(noAddress.agenda.setReminderContact(known, { email: null, smsPhone: null, locale: null })).toBe(true);
  await noAddress.book();
  noAddress.setNow(now + 2 * 60 * mins);
  await noAddress.agenda.tick(now + 2 * 60 * mins);
  const states = Object.fromEntries(noAddress.agenda.listReminderDeliveries().map(d => [d.channel, d.state]));
  expect(states.email).toBe('no_address');
  expect(states.sms).toBe('sent'); // SMS still has the WhatsApp number
});

test('transport failure retries on the ladder and then succeeds; cancelled bookings settle', async () => {
  const flaky = harness({ smtpOk: false });
  await flaky.book();
  flaky.setNow(now + 2 * 60 * mins);
  await flaky.agenda.tick(now + 2 * 60 * mins);
  const email1 = flaky.agenda.listReminderDeliveries().find(d => d.channel === 'email');
  expect(email1?.state).toBe('failed');
  expect(email1?.attempts).toBe(1);
  expect(email1?.nextAttemptMs).toBeGreaterThan(now + 2 * 60 * mins);
  flaky.setNow((email1?.nextAttemptMs ?? 0) + 1);
  await flaky.agenda.tick((email1?.nextAttemptMs ?? 0) + 1);
  expect(flaky.agenda.listReminderDeliveries().find(d => d.channel === 'email')?.state).toBe('sent');

  const cancelled = harness();
  const id = await cancelled.book();
  await cancelled.agenda.cancelVerified(id);
  cancelled.setNow(now + 2 * 60 * mins);
  await cancelled.agenda.tick(now + 2 * 60 * mins);
  expect(cancelled.agenda.listReminderDeliveries()).toEqual([]); // never created for a cancelled booking
  expect(cancelled.smsCalls).toHaveLength(0);
});

test('reschedule settles stale pending deliveries and creates fresh ones for the new start', async () => {
  const h = harness();
  const id = await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins); // 1440m lead sent for original start
  const moved = await h.agenda.rescheduleVerified(id, now + 50 * 60 * mins);
  expect(moved.appointment?.startMs).toBe(now + 50 * 60 * mins);
  h.setNow(now + 26 * 60 * mins); // new 1440m lead due (50h - 24h)
  await h.agenda.tick(now + 26 * 60 * mins);
  const sent = h.agenda.listReminderDeliveries().filter(d => d.state === 'sent');
  expect(sent).toHaveLength(4); // 2 original + 2 for the new start
  expect(h.smsCalls).toHaveLength(2);
});

test('whatsapp-only services (no reminderChannels) schedule the default WhatsApp reminder', async () => {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === known, () => now, { env });
  expect(agenda.configure(baseSchedule)).toBe(true);
  const held = await agenda.holdVerified({
    serviceId: 'consult', providerId: 'p1', contactId: known, startMs: now + 26 * 60 * mins,
  });
  await agenda.confirmVerified(held.appointment?.id ?? '');
  await agenda.tick(now + 25 * 60 * mins);
  // Unified ledger: the default 1440m WhatsApp row exists and settles
  // honestly (no SendLedger port wired in this harness).
  const deliveries = agenda.listReminderDeliveries();
  expect(deliveries.map(d => [d.channel, d.leadMinutes, d.state])).toEqual([
    ['whatsapp', 1440, 'unconfigured'],
  ]);
});

// --- REST surface ---------------------------------------------------------------

test('reminder REST routes are owner-gated and round-trip config, suppressions, deliveries, test send', async () => {
  const h = harness();
  const app = new Hono();
  registerOwnerAgendaRoutes(app, h.agenda, c => c.req.header('authorization') === 'fixture-owner');
  const call = (route: string, body: unknown, method = 'POST', auth = true) =>
    app.request(route, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
      'content-type': 'application/json', ...(auth ? { authorization: 'fixture-owner' } : {}),
    } });
  expect((await call('/api/agenda/reminders/transports', transports, 'PUT', false)).status).toBe(403);
  expect((await call('/api/agenda/reminders/transports', { smtp: { hostEnv: 'x' }, smsWebhook: null }, 'PUT')).status).toBe(400);
  expect((await call('/api/agenda/reminders/transports', transports, 'PUT')).status).toBe(200);
  const status = await (await call('/api/agenda/reminders/status', undefined, 'GET')).json();
  expect(status.emailConfigured).toBe(true);
  expect(status.smsConfigured).toBe(true);
  expect((await call('/api/agenda/reminders/suppressions', { channel: 'sms', address: '+20 111 122 2333', reason: 'stop' })).status).toBe(201);
  const suppressions = await (await call('/api/agenda/reminders/suppressions', undefined, 'GET')).json();
  expect(suppressions.suppressions).toHaveLength(1);
  expect((await call('/api/agenda/reminders/suppressions', { channel: 'sms', address: '201111222333' }, 'DELETE')).status).toBe(200);
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  const deliveries = await (await call('/api/agenda/reminders/deliveries', undefined, 'GET')).json();
  expect(deliveries.deliveries).toHaveLength(2);
  const testSend = await call('/api/agenda/reminders/test', { channel: 'sms', address: '201111222333' });
  expect(testSend.status).toBe(200);
  expect((await testSend.json()).sent).toBe(true);
});
