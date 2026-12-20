import { createConnection, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { isRecord } from '../domain/sqlite-values';
import {
  guardedFetch, type DnsLookup, type GuardedSender,
} from '../security/ssrf-guard';
import { signWebhookPayload, classifyWebhookFailure } from '../crm/webhook-dispatcher';
import {
  parseWhatsAppReminderTemplate, type WhatsAppReminderTemplate,
} from './reminder-template';

export type { WhatsAppReminderTemplate };

// #461 remainder: optional email/SMS reminder channels beside the default
// WhatsApp reminder (proactive coordinator + follow-ups via SendLedger).
// Transport credentials are referenced by env-var NAME only (the calendar
// binding pattern); values resolve at send time and never persist. Every
// send fails closed with a typed reason — a reminder is never silently
// dropped: the delivery ledger records sent/failed/suppressed/unconfigured.

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const MIN_LEAD_MIN = 5;
const MAX_LEAD_MIN = 10_080; // 7 days
const MAX_LEADS = 3;

export type ReminderChannel = 'email' | 'sms';
/** Every channel the delivery ledger schedules, WhatsApp included (#461 unification). */
export type ReminderDeliveryChannel = ReminderChannel | 'whatsapp';
export type ReminderLocale = 'ar' | 'en';

/** WhatsApp reminder lead when a service has no reminder-channel config (the shipped 24h proactive lead). */
export const DEFAULT_WHATSAPP_LEAD_MINUTES = 1440;

export interface ReminderChannels {
  /** Minutes before start at which each enabled channel fires, descending. */
  leadMinutes: number[];
  email: boolean;
  sms: boolean;
  /** WhatsApp reminder via the unified ledger; defaults on for pre-unification configs. */
  whatsapp: boolean;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false };

/**
 * Per-service reminder channel config. Absent/null = WhatsApp only (the
 * shipped default). Any malformed shape refuses whole, so a typo can never
 * silently enable or disable a channel.
 */
export function parseReminderChannels(value: unknown): ParseResult<ReminderChannels | null> {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isRecord(value)) return { ok: false };
  if (!Object.keys(value).every(key => ['leadMinutes', 'email', 'sms', 'whatsapp'].includes(key))) return { ok: false };
  const { leadMinutes, email, sms } = value;
  // Pre-unification stored configs carry no whatsapp key: WhatsApp was the
  // always-on default channel, so absence means on; a present non-boolean
  // refuses whole like every other malformed shape.
  const whatsapp = value.whatsapp === undefined ? true : value.whatsapp;
  if (typeof email !== 'boolean' || typeof sms !== 'boolean' || typeof whatsapp !== 'boolean') return { ok: false };
  if (!Array.isArray(leadMinutes) || leadMinutes.length > MAX_LEADS) return { ok: false };
  const leads: number[] = [];
  for (const lead of leadMinutes) {
    if (typeof lead !== 'number' || !Number.isSafeInteger(lead) ||
        lead < MIN_LEAD_MIN || lead > MAX_LEAD_MIN || leads.includes(lead)) return { ok: false };
    leads.push(lead);
  }
  if ((email || sms || whatsapp) && leads.length === 0) return { ok: false };
  leads.sort((a, b) => b - a);
  return { ok: true, value: { leadMinutes: leads, email, sms, whatsapp } };
}

export type SmtpSecureMode = 'tls' | 'starttls' | 'plain';

export interface SmtpTransportConfig {
  hostEnv: string;
  portEnv: string | null;
  secure: SmtpSecureMode;
  userEnv: string | null;
  passEnv: string | null;
  fromEnv: string;
}

export interface SmsWebhookConfig {
  urlEnv: string;
  secretEnv: string;
}

/**
 * Inbound opt-out surfaces (#461 remainder), env names only like every
 * transport: the SMS inbound webhook HMAC secret, the email unsubscribe
 * signing secret, and the public base URL unsubscribe links are built on.
 */
export interface OptoutConfig {
  smsSecretEnv: string | null;
  emailSecretEnv: string | null;
  publicBaseUrlEnv: string | null;
}

export interface ReminderTransports {
  smtp: SmtpTransportConfig | null;
  smsWebhook: SmsWebhookConfig | null;
  optout: OptoutConfig | null;
  /** Approved Meta template for out-of-window WhatsApp reminders (#461 remainder). */
  whatsappTemplate: WhatsAppReminderTemplate | null;
  /** The owner's own WhatsApp number (digits): the only test-send target. */
  whatsappTestNumber: string | null;
}

function envName(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && ENV_NAME.test(value) ? value : undefined;
}

function parseSmtp(value: unknown): SmtpTransportConfig | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  if (!Object.keys(value).every(key =>
    ['hostEnv', 'portEnv', 'secure', 'userEnv', 'passEnv', 'fromEnv'].includes(key))) return undefined;
  const hostEnv = envName(value.hostEnv);
  const fromEnv = envName(value.fromEnv);
  const portEnv = envName(value.portEnv);
  const userEnv = envName(value.userEnv);
  const passEnv = envName(value.passEnv);
  if (!hostEnv || !fromEnv || portEnv === undefined || userEnv === undefined || passEnv === undefined) return undefined;
  if (value.secure !== 'tls' && value.secure !== 'starttls' && value.secure !== 'plain') return undefined;
  // Credentials are all-or-none: a user without a password env would fail
  // open into unauthenticated relay attempts on some servers.
  if ((userEnv === null) !== (passEnv === null)) return undefined;
  return { hostEnv, portEnv, secure: value.secure, userEnv, passEnv, fromEnv };
}

function parseSmsWebhook(value: unknown): SmsWebhookConfig | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  if (!Object.keys(value).every(key => ['urlEnv', 'secretEnv'].includes(key))) return undefined;
  const urlEnv = envName(value.urlEnv);
  const secretEnv = envName(value.secretEnv);
  if (!urlEnv || !secretEnv) return undefined;
  return { urlEnv, secretEnv };
}

function parseOptout(value: unknown): OptoutConfig | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  if (!Object.keys(value).every(key =>
    ['smsSecretEnv', 'emailSecretEnv', 'publicBaseUrlEnv'].includes(key))) return undefined;
  const smsSecretEnv = envName(value.smsSecretEnv);
  const emailSecretEnv = envName(value.emailSecretEnv);
  const publicBaseUrlEnv = envName(value.publicBaseUrlEnv);
  if (smsSecretEnv === undefined || emailSecretEnv === undefined || publicBaseUrlEnv === undefined) {
    return undefined;
  }
  // An empty optout object configures nothing; store it as absent.
  if (!smsSecretEnv && !emailSecretEnv && !publicBaseUrlEnv) return null;
  return { smsSecretEnv, emailSecretEnv, publicBaseUrlEnv };
}

/** Brand-level transport config: env-var names only, never values. */
export function parseReminderTransports(value: unknown): ParseResult<ReminderTransports> {
  if (!isRecord(value)) return { ok: false };
  if (!Object.keys(value).every(key =>
    ['smtp', 'smsWebhook', 'optout', 'whatsappTemplate', 'whatsappTestNumber'].includes(key))) return { ok: false };
  const smtp = parseSmtp(value.smtp);
  const smsWebhook = parseSmsWebhook(value.smsWebhook);
  const optout = parseOptout(value.optout);
  // Pre-template stored configs carry neither key: absence means unconfigured.
  const template = parseWhatsAppReminderTemplate(value.whatsappTemplate);
  const testNumber = value.whatsappTestNumber === undefined || value.whatsappTestNumber === null
    ? null
    : normalizePhone(value.whatsappTestNumber);
  if (smtp === undefined || smsWebhook === undefined || optout === undefined ||
      !template.ok || ((value.whatsappTestNumber !== undefined && value.whatsappTestNumber !== null) && testNumber === null)) return { ok: false };
  return { ok: true, value: { smtp, smsWebhook, optout, whatsappTemplate: template.value, whatsappTestNumber: testNumber } };
}

// --- addresses (linear scans, no backtracking regex over untrusted input) --

/** Strict single-pass email validation; returns the normalized address. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@') || at > 64) return null;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  for (const ch of local) {
    if (!/[a-z0-9.!#$%&'*+/=?^_`{|}~-]/.test(ch)) return null;
  }
  const labels = domain.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-')) return null;
    for (const ch of label) {
      if (!/[a-z0-9-]/.test(ch)) return null;
    }
  }
  const tld = labels[labels.length - 1] ?? '';
  if (tld.length < 2 || !/^[a-z]+$/.test(tld)) return null;
  return email;
}

/**
 * Phone digits for SMS: accepts a WhatsApp JID (the default SMS target is
 * the customer's WhatsApp number) or a free-form international number.
 */
export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const local = value.includes('@') ? value.split('@')[0] ?? '' : value;
  let digits = '';
  for (const ch of local) {
    if (ch >= '0' && ch <= '9') digits += ch;
    else if (ch === '+' && digits.length === 0) continue;
    else if (ch === ' ' || ch === '-' || ch === '(' || ch === ')' || ch === '.') continue;
    else return null;
  }
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null;
  return digits;
}

// --- localized templates ----------------------------------------------------

export interface ReminderTextInput {
  serviceId: string;
  startMs: number;
  timeZone: string;
  meetingUrl: string | null;
  nowMs: number;
  locale: ReminderLocale;
  /** Signed email unsubscribe link; present only when that surface resolves. */
  unsubscribeUrl?: string | null;
  /** Name the SMS STOP path; true only when the inbound webhook resolves. */
  smsStopHint?: boolean;
  /** Outstanding deposit balance (#461 remainder); null when fully paid. */
  balanceDue?: { amountMinor: number; currency: string; checkoutUrl: string | null } | null;
}

function zonedDateTime(startMs: number, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(startMs));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/** Deterministic reminder copy (FL-089: customer-facing strings localize). */
export function renderReminderText(input: ReminderTextInput): { subject: string; text: string } {
  const { date, time } = zonedDateTime(input.startMs, input.timeZone);
  const ar = input.locale === 'ar';
  const subject = ar
    ? `تذكير بموعد ${input.serviceId} — ${date} ${time}`
    : `Appointment reminder: ${input.serviceId} — ${date} ${time}`;
  const lines = ar
    ? [
      `تذكير لطيف بموعدك المؤكد (${input.serviceId}) يوم ${date} الساعة ${time}.`,
      'لو حابب تأكد أو تعدل الموعد، رد علينا على واتساب.',
    ]
    : [
      `Friendly reminder about your confirmed appointment (${input.serviceId}) on ${date} at ${time}.`,
      'Reply on WhatsApp if you need to confirm or change it.',
    ];
  if (input.meetingUrl) {
    lines.push(ar ? `رابط الاجتماع: ${input.meetingUrl}` : `Join link: ${input.meetingUrl}`);
  }
  // Deposit balance (#461 remainder): the reminder rides the existing
  // channels and carries the hosted balance link when one is minted;
  // the amount is exact minor units formatted for the 2-decimal slot.
  if (input.balanceDue) {
    const amount = `${(input.balanceDue.amountMinor / 100).toFixed(2)} ${input.balanceDue.currency}`;
    lines.push(ar
      ? `المتبقي من قيمة الحجز: ${amount}${input.balanceDue.checkoutUrl ? ` — رابط الدفع: ${input.balanceDue.checkoutUrl}` : ''}`
      : `Balance still due for this booking: ${amount}${input.balanceDue.checkoutUrl ? ` — pay here: ${input.balanceDue.checkoutUrl}` : ''}`);
  }
  // Opt-out copy is promised only when the surface behind it is live:
  // an unsubscribe link with no verifier, or a STOP hint with no inbound
  // webhook, would tell the customer a path exists that does not.
  if (input.unsubscribeUrl) {
    lines.push(ar
      ? `لإيقاف تذكيرات البريد: ${input.unsubscribeUrl}`
      : `Stop email reminders: ${input.unsubscribeUrl}`);
  }
  if (input.smsStopHint) {
    lines.push(ar ? 'لإيقاف رسائل التذكير رد بـ STOP.' : 'Reply STOP to end reminder texts.');
  }
  return { subject, text: lines.join('\n') };
}

export function renderTestText(locale: ReminderLocale): { subject: string; text: string } {
  return locale === 'ar'
    ? { subject: 'رسالة اختبار — قناة تذكير المواعيد', text: 'دي رسالة اختبار من قناة تذكير المواعيد. لو وصلتك، القناة شغالة.' }
    : { subject: 'Test message — appointment reminder channel', text: 'This is a test from the appointment reminder channel. If you received it, the channel works.' };
}

// --- SMTP transport -----------------------------------------------------------

export interface SmtpSocket {
  write(data: string): Promise<void>;
  readLine(): Promise<string>;
  upgradeTls(): Promise<void>;
  close(): void;
}

export type SmtpSocketFactory = (host: string, port: number, secure: SmtpSecureMode) => Promise<SmtpSocket>;

export interface ResolvedSmtp {
  host: string;
  port: number;
  secure: SmtpSecureMode;
  user: string | null;
  pass: string | null;
  from: string;
}

export type SendResult =
  | { ok: true; code: 'sent' }
  | { ok: false; permanent: boolean; code: string };

const SMTP_DEFAULT_PORTS: Record<SmtpSecureMode, number> = { tls: 465, starttls: 587, plain: 25 };

/** Resolve env-name config to values; any missing/invalid value fails closed. */
export function resolveSmtp(
  config: SmtpTransportConfig, env: Record<string, string | undefined>,
): ResolvedSmtp | null {
  const host = env[config.hostEnv]?.trim();
  const fromRaw = env[config.fromEnv]?.trim();
  if (!host || !fromRaw) return null;
  const from = normalizeEmail(fromRaw);
  if (!from) return null;
  let port = SMTP_DEFAULT_PORTS[config.secure];
  if (config.portEnv) {
    const raw = env[config.portEnv]?.trim();
    if (!raw || !/^\d+$/.test(raw)) return null;
    port = Number(raw);
    if (port < 1 || port > 65_535) return null;
  }
  const user = config.userEnv ? env[config.userEnv] : null;
  const pass = config.passEnv ? env[config.passEnv] : null;
  if (config.userEnv && (!user || !pass)) return null;
  return { host, port, secure: config.secure, user: user ?? null, pass: pass ?? null, from };
}

export function resolveSmsWebhook(
  config: SmsWebhookConfig, env: Record<string, string | undefined>,
): { url: string; secret: string } | null {
  const url = env[config.urlEnv]?.trim();
  const secret = env[config.secretEnv];
  if (!url || !secret) return null;
  return { url, secret };
}

class SmtpFailure extends Error {
  constructor(readonly permanent: boolean, readonly code: string) {
    super(code);
  }
}

function replyCode(line: string): number {
  const match = /^(\d{3})/.exec(line);
  return match ? Number(match[1]) : 0;
}

async function expectReply(socket: SmtpSocket, codes: number[], failure: SmtpFailure): Promise<string[]> {
  const lines: string[] = [];
  for (let i = 0; i < 20; i++) {
    const line = await socket.readLine();
    lines.push(line);
    if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
      if (!codes.includes(replyCode(line))) throw failure;
      return lines;
    }
    if (!/^\d{3}-/.test(line)) throw new SmtpFailure(false, 'protocol');
  }
  throw new SmtpFailure(false, 'protocol');
}

function encodeSubject(subject: string): string {
  // RFC 2047 encoded-word for non-ASCII subjects; ASCII passes through.
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
}

/**
 * Minimal bounded SMTP client over an injectable socket. Fail-closed:
 * STARTTLS mode refuses to continue when the server does not advertise it,
 * auth and recipient refusals are permanent, everything else is transient.
 * Server prose is never propagated into results (it can echo addresses).
 */
export async function sendSmtpMail(
  config: ResolvedSmtp,
  mail: { to: string; subject: string; text: string; listUnsubscribeUrl?: string | null },
  socketFactory: SmtpSocketFactory = defaultSmtpSocketFactory,
): Promise<SendResult> {
  let socket: SmtpSocket | null = null;
  try {
    socket = await socketFactory(config.host, config.port, config.secure);
    await expectReply(socket, [220], new SmtpFailure(false, 'greeting_refused'));
    const active = socket;
    const ehlo = async (): Promise<string> => {
      await active.write('EHLO whatsapp-agent\r\n');
      const lines = await expectReply(active, [250], new SmtpFailure(false, 'ehlo_refused'));
      return lines.join('\n').toUpperCase();
    };
    let extensions = await ehlo();
    if (config.secure === 'starttls') {
      if (!extensions.includes('STARTTLS')) throw new SmtpFailure(true, 'tls_unavailable');
      await socket.write('STARTTLS\r\n');
      await expectReply(socket, [220], new SmtpFailure(true, 'tls_unavailable'));
      await socket.upgradeTls();
      extensions = await ehlo();
    }
    if (config.user !== null && config.pass !== null) {
      if (extensions.includes('AUTH') && extensions.includes('PLAIN')) {
        const token = Buffer.from(`\0${config.user}\0${config.pass}`, 'utf8').toString('base64');
        await socket.write(`AUTH PLAIN ${token}\r\n`);
        await expectReply(socket, [235], new SmtpFailure(true, 'auth_failed'));
      } else if (extensions.includes('AUTH') && extensions.includes('LOGIN')) {
        await socket.write('AUTH LOGIN\r\n');
        await expectReply(socket, [334], new SmtpFailure(true, 'auth_failed'));
        await socket.write(`${Buffer.from(config.user, 'utf8').toString('base64')}\r\n`);
        await expectReply(socket, [334], new SmtpFailure(true, 'auth_failed'));
        await socket.write(`${Buffer.from(config.pass, 'utf8').toString('base64')}\r\n`);
        await expectReply(socket, [235], new SmtpFailure(true, 'auth_failed'));
      } else {
        throw new SmtpFailure(true, 'auth_failed');
      }
    }
    await socket.write(`MAIL FROM:<${config.from}>\r\n`);
    await expectReply(socket, [250], new SmtpFailure(false, 'sender_refused'));
    await socket.write(`RCPT TO:<${mail.to}>\r\n`);
    await expectReply(socket, [250, 251], new SmtpFailure(true, 'recipient_refused'));
    await socket.write('DATA\r\n');
    await expectReply(socket, [354], new SmtpFailure(false, 'data_refused'));
    const body = mail.text.replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
    // RFC 8058 one-click unsubscribe, header parity with the footer link.
    // The URL is built by us from a validated base + base64url token, and
    // anything outside a strict URL charset drops the headers entirely
    // rather than risking header injection.
    const unsubscribe = mail.listUnsubscribeUrl &&
      /^https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(mail.listUnsubscribeUrl)
      ? `List-Unsubscribe: <${mail.listUnsubscribeUrl}>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n`
      : '';
    await socket.write(
      `From: <${config.from}>\r\nTo: <${mail.to}>\r\nSubject: ${encodeSubject(mail.subject)}\r\n` +
      `Date: ${new Date().toUTCString()}\r\n${unsubscribe}Content-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.\r\n`);
    await expectReply(socket, [250], new SmtpFailure(false, 'data_refused'));
    await socket.write('QUIT\r\n').catch(() => undefined);
    return { ok: true, code: 'sent' };
  } catch (err) {
    if (err instanceof SmtpFailure) return { ok: false, permanent: err.permanent, code: err.code };
    return { ok: false, permanent: false, code: 'connection' };
  } finally {
    socket?.close();
  }
}

/** Production socket: node:net/tls with a bounded line reader. */
export const defaultSmtpSocketFactory: SmtpSocketFactory = async (host, port, secure) => {
  const plain: Socket = secure === 'tls'
    ? tlsConnect({ host, port, servername: host })
    : createConnection({ host, port });
  await new Promise<void>((resolve, reject) => {
    plain.once(secure === 'tls' ? 'secureConnect' : 'connect', () => resolve());
    plain.once('error', reject);
  });
  return smtpSocketApi(plain, host);
};

function smtpSocketApi(plain: Socket, host: string): SmtpSocket {
    let buffer = '';
    const lines: string[] = [];
    const waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
    let failure: Error | null = null;
    const attach = (sock: Socket | TLSSocket) => {
      sock.setTimeout(10_000, () => sock.destroy(new Error('smtp timeout')));
      sock.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          const waiter = waiters.shift();
          if (waiter) waiter.resolve(line);
          else lines.push(line);
          idx = buffer.indexOf('\n');
        }
      });
      sock.on('error', (err: Error) => {
        failure = err;
        for (const waiter of waiters.splice(0)) waiter.reject(err);
      });
    };
    attach(plain);
    let current: Socket | TLSSocket = plain;
    const api: SmtpSocket = {
      write: (data) => new Promise<void>((resolve, reject) => {
        current.write(data, (err) => (err ? reject(err) : resolve()));
      }),
      readLine: () => {
        const line = lines.shift();
        if (line !== undefined) return Promise.resolve(line);
        if (failure) return Promise.reject(failure);
        return new Promise<string>((resolve, reject) => waiters.push({ resolve, reject }));
      },
      upgradeTls: () => new Promise<void>((resolve, reject) => {
        const upgraded = tlsConnect({ socket: current, servername: host }, () => resolve());
        upgraded.once('error', reject);
        current = upgraded;
        attach(upgraded);
      }),
      close: () => { current.destroy(); },
    };
    return api;
}

// --- SMS webhook transport ----------------------------------------------------

export interface SmsSendOptions {
  senderImpl?: GuardedSender;
  lookupImpl?: DnsLookup;
  nowMs?: number;
  /** Reminder webhooks are public-HTTPS only; private destinations stay blocked even in test envs. */
  allowPrivate?: boolean;
}

/**
 * Generic SMS sender: a signed HTTPS webhook the owner points at their SMS
 * provider's gateway (or a relay). SSRF-guarded like CRM webhooks; the
 * payload carries the same X-WA signature scheme so receivers can verify.
 */
export async function sendSmsWebhook(
  config: { url: string; secret: string },
  message: { to: string; text: string; reservationId: string; locale: ReminderLocale; leadMinutes: number },
  options: SmsSendOptions = {},
): Promise<SendResult> {
  const timestamp = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const body = JSON.stringify({
    event: 'agenda.reminder.sms', timestamp,
    data: {
      to: message.to, text: message.text, reservationId: message.reservationId,
      locale: message.locale, leadMinutes: message.leadMinutes,
    },
  });
  const result = await guardedFetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-WA-Event': 'agenda.reminder.sms',
      'X-WA-Timestamp': String(timestamp),
      'X-WA-Signature-256': signWebhookPayload(config.secret, timestamp, body),
    },
    body,
  }, {
    surface: 'agenda-reminder-sms',
    allowPrivate: options.allowPrivate ?? false,
    senderImpl: options.senderImpl,
    lookupImpl: options.lookupImpl,
    redirectPolicy: 'webhook',
    maxRedirects: 3,
    timeoutMs: 5_000,
  }).catch(() => null);
  if (!result) return { ok: false, permanent: false, code: 'connection' };
  if (!result.ok) {
    const permanent = classifyWebhookFailure(result.status, result.reason) === 'permanent';
    return { ok: false, permanent, code: result.reason === 'dns_resolution_failed' ? 'dns_failed' : 'ssrf_blocked' };
  }
  if (result.body) {
    const iterator = result.body[Symbol.asyncIterator]();
    await iterator.return?.().catch(() => undefined);
  }
  if (result.status >= 200 && result.status < 300) return { ok: true, code: 'sent' };
  const permanent = classifyWebhookFailure(result.status) === 'permanent';
  return { ok: false, permanent, code: `http_${result.status}` };
}
