import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { isRecord } from '../src/domain/sqlite-values';
import {
  parseReminderTransports, renderReminderText, sendSmtpMail, type SmtpSocket,
} from '../src/agenda/reminder-channels';
import {
  parseOptoutKeyword, verifyInboundSmsSignature, mintUnsubscribeToken,
  verifyUnsubscribeToken, resolveOptoutConfig, buildUnsubscribeUrl,
  FixedWindowLimiter,
} from '../src/agenda/reminder-optouts';
import { signWebhookPayload } from '../src/crm/webhook-dispatcher';

// #461 remainder: inbound STOP ingestion — signed SMS webhook keywords and
// signed email unsubscribe links write the same per-channel suppression
// store #667 shipped, so an opt-out takes effect before the next transport.

const now = Date.parse('2026-12-21T08:00:00Z');
const mins = 60_000;
const known = '201111222333@s.whatsapp.net';
const smsSecret = ['fixture', 'inbound', 'sms', 'secret'].join('-');
const unsubSecret = ['fixture', 'unsubscribe', 'secret'].join('-');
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
  optout: { smsSecretEnv: 'WA_REM_SMS_IN_SECRET', emailSecretEnv: 'WA_REM_UNSUB_SECRET',
    publicBaseUrlEnv: 'WA_REM_PUBLIC_BASE' },
};
const env = {
  WA_REM_SMTP_HOST: 'smtp.example.test', WA_REM_SMTP_PORT: '587',
  WA_REM_SMTP_USER: 'mailer', WA_REM_SMTP_PASS: ['fixture', 'smtp', 'pass'].join('-'),
  WA_REM_SMTP_FROM: 'reminders@example.test',
  WA_REM_SMS_URL: 'https://sms.example.test/hook', WA_REM_SMS_SECRET: ['fixture', 'sms', 'secret'].join('-'),
  WA_REM_SMS_IN_SECRET: smsSecret, WA_REM_UNSUB_SECRET: unsubSecret,
  WA_REM_PUBLIC_BASE: 'https://agent.example.test',
};

class FakeSmtp implements SmtpSocket {
  sent: string[] = [];
  private queue: string[];
  constructor(replies: string[]) { this.queue = [...replies]; }
  async write(data: string): Promise<void> { this.sent.push(data); }
  async readLine(): Promise<string> {
    const next = this.queue.shift();
    if (next === undefined) throw new Error('connection closed');
    return next;
  }
  async upgradeTls(): Promise<void> { /* noop */ }
  close(): void { /* noop */ }
}

function harness(opts: { configureOptout?: boolean } = {}) {
  const db = new Database(':memory:');
  let clock = now;
  const smtpSent: string[] = [];
  const smsCalls: Array<{ to: string; text: string }> = [];
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === known, () => clock, {
    env,
    smtpSocketFactory: async () => {
      const fake = new FakeSmtp(['220 hi', '250-STARTTLS', '250 AUTH PLAIN', '220 go',
        '250 AUTH PLAIN', '235 ok', '250 ok', '250 ok', '354 go', '250 queued', '221 bye']);
      const write = fake.write.bind(fake);
      fake.write = async (data: string) => { smtpSent.push(data); await write(data); };
      return fake;
    },
    smsSender: async (req) => {
      const parsed: unknown = JSON.parse(String(req.body));
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : {};
      smsCalls.push({ to: typeof data.to === 'string' ? data.to : '', text: typeof data.text === 'string' ? data.text : '' });
      return { status: 200, headers: new Headers(), body: null };
    },
    smsLookup: async () => ['93.184.216.34'],
    contactLocale: () => 'en',
  });
  expect(agenda.configure({ ...baseSchedule, reminderChannels: channels })).toBe(true);
  expect(agenda.configureReminderTransports(opts.configureOptout === false
    ? { smtp: transports.smtp, smsWebhook: transports.smsWebhook } : transports)).toBe(true);
  expect(agenda.setReminderContact(known, { email: 'Person@Example.test', smsPhone: null, locale: null })).toBe(true);
  const app = new Hono();
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('authorization') === 'fixture-owner');
  return {
    agenda, app, smtpSent, smsCalls,
    setNow: (ms: number) => { clock = ms; },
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

function signedSms(body: string, secret = smsSecret, atMs = now): Record<string, string> {
  const ts = Math.floor(atMs / 1000);
  return {
    'content-type': 'application/json',
    'x-wa-timestamp': String(ts),
    'x-wa-signature-256': signWebhookPayload(secret, ts, body),
  };
}

// --- keyword parsing ---------------------------------------------------------

test('opt-out keywords parse in English and Arabic variants, linearly', () => {
  expect(parseOptoutKeyword('STOP')).toEqual({ action: 'stop', keyword: 'stop' });
  expect(parseOptoutKeyword('  stop. ')).toEqual({ action: 'stop', keyword: 'stop' });
  expect(parseOptoutKeyword('Unsubscribe')).toEqual({ action: 'stop', keyword: 'unsubscribe' });
  expect(parseOptoutKeyword('opt out')).toEqual({ action: 'stop', keyword: 'opt out' });
  expect(parseOptoutKeyword('STOPALL')).toEqual({ action: 'stop', keyword: 'stopall' });
  expect(parseOptoutKeyword('إلغاء')).toEqual({ action: 'stop', keyword: 'الغاء' });
  expect(parseOptoutKeyword('إلغاء الاشتراك')).toEqual({ action: 'stop', keyword: 'الغاء الاشتراك' });
  expect(parseOptoutKeyword('إيقاف')).toEqual({ action: 'stop', keyword: 'ايقاف' });
  expect(parseOptoutKeyword('START')).toEqual({ action: 'start', keyword: 'start' });
  expect(parseOptoutKeyword('اشترك')).toEqual({ action: 'start', keyword: 'اشترك' });
  expect(parseOptoutKeyword('thanks for the reminder')).toBeNull();
  expect(parseOptoutKeyword('yes')).toBeNull(); // too ambiguous to flip consent
  expect(parseOptoutKeyword('')).toBeNull();
  // Long adversarial input: bounded scan, no backtracking blowup.
  const adversarial = `${'stop '.repeat(4)}${'a'.repeat(100_000)}`;
  const started = performance.now();
  expect(parseOptoutKeyword(adversarial)?.action).toBe('stop');
  expect(parseOptoutKeyword('x'.repeat(100_000))).toBeNull();
  expect(performance.now() - started).toBeLessThan(100);
});

// --- signature + token primitives --------------------------------------------

test('inbound SMS signature verifies the outbound scheme and fails closed', () => {
  const body = JSON.stringify({ from: '201111222333', text: 'STOP' });
  const ts = Math.floor(now / 1000);
  const sig = signWebhookPayload(smsSecret, ts, body);
  expect(verifyInboundSmsSignature(smsSecret, String(ts), sig, body, now)).toBe(true);
  expect(verifyInboundSmsSignature(smsSecret, String(ts), sig, `${body} `, now)).toBe(false); // tampered body
  expect(verifyInboundSmsSignature('wrong-secret', String(ts), sig, body, now)).toBe(false);
  expect(verifyInboundSmsSignature(smsSecret, String(ts), sig, body, now + 10 * mins)).toBe(false); // stale
  expect(verifyInboundSmsSignature(smsSecret, 'not-a-number', sig, body, now)).toBe(false);
  expect(verifyInboundSmsSignature(smsSecret, String(ts), 'sha256=zz', body, now)).toBe(false);
  expect(verifyInboundSmsSignature('', String(ts), sig, body, now)).toBe(false);
});

test('unsubscribe tokens are tamper-evident and bind one address', () => {
  const token = mintUnsubscribeToken(unsubSecret, 'owner-brand', 'email', 'person@example.test', now);
  expect(verifyUnsubscribeToken(unsubSecret, token)).toEqual({
    brandId: 'owner-brand', channel: 'email', address: 'person@example.test', issuedMs: now,
  });
  const tampered = `${token.slice(0, -2)}aa`;
  expect(verifyUnsubscribeToken(unsubSecret, tampered)).toBeNull();
  expect(verifyUnsubscribeToken('other-secret', token)).toBeNull();
  expect(verifyUnsubscribeToken(unsubSecret, 'garbage')).toBeNull();
  expect(verifyUnsubscribeToken(unsubSecret, '')).toBeNull();
  // A token minted for one address cannot be re-pointed at another.
  const [payload] = token.split('.');
  const forgedPayload = Buffer.from(JSON.stringify({
    v: 1, b: 'owner-brand', c: 'email', a: 'victim@example.test', i: now,
  })).toString('base64url');
  expect(verifyUnsubscribeToken(unsubSecret, `${forgedPayload}.${token.split('.')[1]}`)).toBeNull();
  expect(payload).toBeTruthy();
  expect(buildUnsubscribeUrl('https://agent.example.test/', token))
    .toBe(`https://agent.example.test/unsubscribe/${token}`);
});

test('optout config resolves env names fail-closed and parses inside transports', () => {
  expect(parseReminderTransports(transports).ok).toBe(true);
  expect(parseReminderTransports({ smtp: null, smsWebhook: null })).toEqual({
    ok: true, value: { smtp: null, smsWebhook: null, optout: null, whatsappTemplate: null, whatsappTestNumber: null },
  });
  expect(parseReminderTransports({ ...transports, optout: { smsSecretEnv: 'bad name!' } }).ok).toBe(false);
  expect(parseReminderTransports({ ...transports, optout: { smsSecretEnv: 'WA_OK', extra: 1 } }).ok).toBe(false);
  const parsed = parseReminderTransports(transports);
  if (!parsed.ok) throw new Error('parse failed');
  const resolved = resolveOptoutConfig(parsed.value, env);
  expect(resolved.smsSecret).toBe(smsSecret);
  expect(resolved.emailSecret).toBe(unsubSecret);
  expect(resolved.publicBaseUrl).toBe('https://agent.example.test');
  // Email unsubscribe needs secret AND a valid https base; either missing disables it.
  expect(resolveOptoutConfig(parsed.value, { ...env, WA_REM_PUBLIC_BASE: 'http://agent.example.test' }).emailSecret).toBeNull();
  expect(resolveOptoutConfig(parsed.value, { ...env, WA_REM_UNSUB_SECRET: '' }).emailSecret).toBeNull();
  expect(resolveOptoutConfig(parsed.value, { ...env, WA_REM_SMS_IN_SECRET: '' }).smsSecret).toBeNull();
});

test('rate limiter bounds a window and evicts old keys', () => {
  const limiter = new FixedWindowLimiter(2, 60_000, 3);
  expect(limiter.allow('a', now).ok).toBe(true);
  expect(limiter.allow('a', now).ok).toBe(true);
  const denied = limiter.allow('a', now);
  expect(denied.ok).toBe(false);
  expect(denied.retryAfterMs).toBeGreaterThan(0);
  expect(limiter.allow('a', now + 60_001).ok).toBe(true); // window rolled
  limiter.allow('b', now); limiter.allow('c', now); limiter.allow('d', now);
  expect(limiter.size()).toBeLessThanOrEqual(3);
});

// --- SMS webhook route ---------------------------------------------------------

test('signed STOP webhook suppresses immediately; forged, stale and oversized fail closed', async () => {
  const h = harness();
  await h.book();
  const body = JSON.stringify({ from: '+20 111 122 2333', text: 'STOP', id: 'msg-1' });
  const forged = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body, headers: signedSms(body, 'attacker-secret'),
  });
  expect(forged.status).toBe(401);
  expect(h.agenda.listReminderSuppressions()).toEqual([]);

  const stale = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body, headers: signedSms(body, smsSecret, now - 30 * mins),
  });
  expect(stale.status).toBe(401);

  const oversized = JSON.stringify({ from: '201111222333', text: 'STOP'.padEnd(20_000, 'x') });
  const big = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body: oversized, headers: signedSms(oversized),
  });
  expect(big.status).toBe(413);
  expect(h.agenda.listReminderSuppressions()).toEqual([]);

  const ok = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body, headers: signedSms(body),
  });
  expect(ok.status).toBe(200);
  expect((await ok.json()).outcome).toBe('suppressed');
  expect(h.agenda.listReminderSuppressions()).toEqual([
    expect.objectContaining({ channel: 'sms', address: '201111222333', source: 'sms_webhook' }),
  ]);

  // The suppression is effective before the next transport run.
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  const states = Object.fromEntries(h.agenda.listReminderDeliveries().map(d => [d.channel, d.state]));
  expect(states).toEqual({ email: 'sent', sms: 'suppressed' });
  expect(h.smsCalls).toHaveLength(0);
});

test('START reverses a STOP with an owner-visible audit trail; provider retries dedupe', async () => {
  const h = harness();
  const stop = JSON.stringify({ event: 'sms.inbound', data: { from: '201111222333', text: 'إلغاء', id: 'm-1' } });
  const first = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body: stop, headers: signedSms(stop),
  });
  expect((await first.json()).outcome).toBe('suppressed');
  const retry = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body: stop, headers: signedSms(stop),
  });
  expect((await retry.json()).outcome).toBe('duplicate');

  const chat = JSON.stringify({ from: '201111222333', text: 'شكرا', id: 'm-2' });
  const ignored = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body: chat, headers: signedSms(chat),
  });
  expect((await ignored.json()).outcome).toBe('ignored');
  expect(h.agenda.listReminderSuppressions()).toHaveLength(1);

  const start = JSON.stringify({ from: '201111222333', text: 'START', id: 'm-3' });
  const reversed = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body: start, headers: signedSms(start),
  });
  expect((await reversed.json()).outcome).toBe('unsuppressed');
  expect(h.agenda.listReminderSuppressions()).toEqual([]);

  const events = h.agenda.listOptoutEvents();
  expect(events.map(e => [e.action, e.source, e.keyword])).toEqual([
    ['suppressed', 'sms_webhook', 'الغاء'],
    ['ignored', 'sms_webhook', null],
    ['unsuppressed', 'sms_webhook', 'start'],
  ]);
  // Owner REST sees the same trail, owner-gated.
  const denied = await h.app.request('/api/agenda/reminders/optout-events');
  expect(denied.status).toBe(403);
  const listed = await h.app.request('/api/agenda/reminders/optout-events', {
    headers: { authorization: 'fixture-owner' },
  });
  expect(listed.status).toBe(200);
  expect((await listed.json()).events).toHaveLength(3);
});

test('unconfigured inbound secret refuses the webhook honestly', async () => {
  const h = harness({ configureOptout: false });
  const body = JSON.stringify({ from: '201111222333', text: 'STOP' });
  const res = await h.app.request('/api/webhooks/sms-inbound', {
    method: 'POST', body, headers: signedSms(body),
  });
  expect(res.status).toBe(503);
  expect(h.agenda.listReminderSuppressions()).toEqual([]);
  expect(h.agenda.reminderStatus().optout.smsInboundConfigured).toBe(false);
  expect(h.agenda.reminderStatus().optout.emailUnsubscribeConfigured).toBe(false);
});

// --- email unsubscribe ---------------------------------------------------------

test('email reminders carry List-Unsubscribe and a signed footer link; click suppresses', async () => {
  const h = harness();
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  const dataWrite = h.smtpSent.find(w => w.includes('List-Unsubscribe')) ?? '';
  expect(dataWrite).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  const urlMatch = /https:\/\/agent\.example\.test\/unsubscribe\/([A-Za-z0-9_.-]+)/.exec(dataWrite);
  expect(urlMatch).not.toBeNull();
  const token = urlMatch?.[1] ?? '';
  // SMS copy names the STOP path only because inbound is configured.
  expect(h.smsCalls[0]?.text).toContain('STOP');

  // GET renders a confirm page and never mutates (mail scanners prefetch).
  const page = await h.app.request(`/unsubscribe/${token}`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('person@example.test');
  expect(h.agenda.listReminderSuppressions()).toEqual([]);

  const tampered = await h.app.request(`/unsubscribe/${token.slice(0, -2)}aa`, { method: 'POST' });
  expect(tampered.status).toBe(400);
  expect(h.agenda.listReminderSuppressions()).toEqual([]);

  const done = await h.app.request(`/unsubscribe/${token}`, { method: 'POST' });
  expect(done.status).toBe(200);
  expect(h.agenda.listReminderSuppressions()).toEqual([
    expect.objectContaining({ channel: 'email', address: 'person@example.test', source: 'email_unsubscribe' }),
  ]);

  // Reversal is one click and owner-visible in the audit trail.
  const back = await h.app.request(`/unsubscribe/${token}/resubscribe`, { method: 'POST' });
  expect(back.status).toBe(200);
  expect(h.agenda.listReminderSuppressions()).toEqual([]);
  expect(h.agenda.listOptoutEvents().map(e => e.action)).toEqual(['suppressed', 'unsuppressed']);
});

test('without optout config, email carries no unsubscribe promise and SMS no STOP hint', async () => {
  const h = harness({ configureOptout: false });
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  expect(h.smtpSent.join('')).not.toContain('List-Unsubscribe');
  expect(h.smsCalls[0]?.text).not.toContain('STOP');
});

test('reminder text renders localized opt-out lines only when configured', () => {
  const input = {
    serviceId: 'consult', startMs: Date.parse('2026-12-22T10:30:00Z'), timeZone: 'UTC',
    meetingUrl: null, nowMs: now, locale: 'en' as const,
  };
  expect(renderReminderText(input).text).not.toContain('unsubscribe');
  const withLink = renderReminderText({ ...input, unsubscribeUrl: 'https://agent.example.test/unsubscribe/tok' });
  expect(withLink.text).toContain('https://agent.example.test/unsubscribe/tok');
  const ar = renderReminderText({ ...input, locale: 'ar', smsStopHint: true });
  expect(ar.text).toContain('STOP');
});

test('smtp transport emits List-Unsubscribe headers only with a URL', async () => {
  const replies = ['220 hi', '250 AUTH PLAIN', '235 ok', '250 ok', '250 ok', '354 go', '250 queued'];
  const config = { host: 'smtp.example.test', port: 25, secure: 'plain' as const, user: 'u', pass: 'p', from: 'r@example.test' };
  const withUrl = new FakeSmtp([...replies]);
  const sent = await sendSmtpMail(config, {
    to: 'person@example.test', subject: 'Hi', text: 'Body',
    listUnsubscribeUrl: 'https://agent.example.test/unsubscribe/tok',
  }, async () => withUrl);
  expect(sent.ok).toBe(true);
  expect(withUrl.sent.join('')).toContain('List-Unsubscribe: <https://agent.example.test/unsubscribe/tok>');
  const without = new FakeSmtp([...replies]);
  await sendSmtpMail(config, { to: 'person@example.test', subject: 'Hi', text: 'Body' }, async () => without);
  expect(without.sent.join('')).not.toContain('List-Unsubscribe');
});
