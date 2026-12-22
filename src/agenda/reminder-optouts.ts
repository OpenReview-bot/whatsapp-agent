import { createHmac, timingSafeEqual } from 'node:crypto';
import { isRecord } from '../domain/sqlite-values';
import type { ReminderChannel, ReminderTransports } from './reminder-channels';

// #461 remainder: inbound opt-out ingestion for the email/SMS reminder
// channels. Two signed surfaces write the per-channel suppression store:
// an inbound SMS webhook (STOP/START keywords, ar/en) and a signed
// one-click email unsubscribe link. Both fail closed — a forged webhook
// or a tampered token changes nothing — and every accepted event lands
// in the opt-out audit trail the owner can read.

export type OptoutAction = 'stop' | 'start';

export interface OptoutKeywordMatch {
  action: OptoutAction;
  /** The normalized keyword that matched (never the raw message body). */
  keyword: string;
}

// Keyword sets are matched on normalized text: diacritics and tatweel
// stripped, Arabic letter variants unified, punctuation removed. "yes"
// is deliberately absent — too ambiguous to flip consent either way.
const STOP_KEYWORDS: ReadonlySet<string> = new Set([
  'stop', 'stopall', 'stop all', 'end', 'cancel', 'unsubscribe', 'quit',
  'optout', 'opt out', 'remove', 'الغاء', 'الغاء الاشتراك', 'ايقاف',
  'ايقاف الرسائل', 'توقف', 'وقف', 'لا ترسل', 'احذفني', 'انهاء',
]);
const START_KEYWORDS: ReadonlySet<string> = new Set([
  'start', 'unstop', 'subscribe', 'optin', 'opt in', 'resume', 'اشترك',
  'بدء', 'ابدا', 'استمر', 'ارسل', 'تفعيل', 'اعادة الاشتراك',
]);

/** Only the first slice is scanned: keywords lead, and the scan stays linear. */
const KEYWORD_SCAN_CHARS = 128;

function normalizeKeywordText(text: string): string {
  const slice = text.slice(0, KEYWORD_SCAN_CHARS);
  let out = '';
  for (const ch of slice) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x064b && code <= 0x0652) continue; // Arabic diacritics
    if (code === 0x0640) continue; // tatweel
    if (ch === 'إ' || ch === 'أ' || ch === 'آ') out += 'ا';
    else if (ch === 'ة') out += 'ه';
    else if (ch === 'ى') out += 'ي';
    else out += ch;
  }
  const lowered = out.toLowerCase();
  let spaced = '';
  for (const ch of lowered) {
    spaced += /[a-z0-9\u0621-\u064a]/.test(ch) ? ch : ' ';
  }
  return spaced.split(' ').filter(Boolean).join(' ');
}

/**
 * Parse an inbound SMS body for a STOP/START keyword. A whole-message
 * phrase match wins; otherwise a leading keyword token matches
 * ("STOP please"). Anything else is ordinary conversation, not consent.
 */
export function parseOptoutKeyword(text: unknown): OptoutKeywordMatch | null {
  if (typeof text !== 'string') return null;
  const normalized = normalizeKeywordText(text);
  if (!normalized) return null;
  if (STOP_KEYWORDS.has(normalized)) return { action: 'stop', keyword: normalized };
  if (START_KEYWORDS.has(normalized)) return { action: 'start', keyword: normalized };
  const first = normalized.split(' ')[0] ?? '';
  if (STOP_KEYWORDS.has(first)) return { action: 'stop', keyword: first };
  if (START_KEYWORDS.has(first)) return { action: 'start', keyword: first };
  return null;
}

// --- inbound SMS signature (same X-WA scheme the outbound webhook signs) ----

export const INBOUND_SMS_FRESHNESS_MS = 5 * 60_000;

/**
 * Verify `X-WA-Signature-256: sha256=<hmac(secret, "<ts>.<body>")>` with a
 * freshness window, in constant time. Any malformed piece fails closed.
 */
export function verifyInboundSmsSignature(
  secret: string,
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  rawBody: string,
  nowMs: number,
): boolean {
  if (!secret || !timestampHeader || !signatureHeader) return false;
  if (!/^\d{1,12}$/.test(timestampHeader)) return false;
  const timestamp = Number(timestampHeader);
  if (Math.abs(nowMs - timestamp * 1000) > INBOUND_SMS_FRESHNESS_MS) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader);
  if (!match?.[1]) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  const provided = Buffer.from(match[1], 'hex');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

// --- email unsubscribe tokens -------------------------------------------------

export interface UnsubscribeTokenPayload {
  brandId: string;
  channel: ReminderChannel;
  address: string;
  issuedMs: number;
}

function tokenSignature(secret: string, payloadB64: string): Buffer {
  return createHmac('sha256', secret).update(`unsubscribe.v1.${payloadB64}`).digest();
}

/**
 * Mint a signed unsubscribe token binding exactly one (brand, channel,
 * address). The payload is readable by its holder — it names their own
 * address — but any edit breaks the HMAC, so a token can never be
 * re-pointed at someone else. No expiry: an unsubscribe link in an old
 * reminder must keep working; rotating the secret revokes all links.
 */
export function mintUnsubscribeToken(
  secret: string, brandId: string, channel: ReminderChannel, address: string, issuedMs: number,
): string {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, b: brandId, c: channel, a: address, i: issuedMs }), 'utf8',
  ).toString('base64url');
  return `${payload}.${tokenSignature(secret, payload).toString('base64url')}`;
}

export function verifyUnsubscribeToken(
  secret: string, token: unknown,
): UnsubscribeTokenPayload | null {
  if (!secret || typeof token !== 'string' || token.length > 1024) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payloadB64 = token.slice(0, dot);
  const signatureB64 = token.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(signatureB64)) return null;
  const provided = Buffer.from(signatureB64, 'base64url');
  const expected = tokenSignature(secret, payloadB64);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const record = parsed;
  if (record.v !== 1 || typeof record.b !== 'string' || !record.b ||
      (record.c !== 'email' && record.c !== 'sms') ||
      typeof record.a !== 'string' || !record.a ||
      typeof record.i !== 'number' || !Number.isSafeInteger(record.i)) return null;
  return { brandId: record.b, channel: record.c, address: record.a, issuedMs: record.i };
}

export function buildUnsubscribeUrl(publicBaseUrl: string, token: string): string {
  return `${publicBaseUrl.replace(/\/+$/, '')}/unsubscribe/${token}`;
}

// --- resolved opt-out config ----------------------------------------------------

export interface ResolvedOptoutConfig {
  /** Inbound SMS webhook HMAC secret, or null when unconfigured. */
  smsSecret: string | null;
  /** Unsubscribe signing secret; set only with a valid public base URL. */
  emailSecret: string | null;
  publicBaseUrl: string | null;
}

function validPublicBaseUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return url.origin + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));
}

/**
 * Resolve the opt-out env names to values. Email unsubscribe needs both
 * the signing secret and an https public base to build links from —
 * either missing disables the surface rather than minting dead links.
 */
export function resolveOptoutConfig(
  transports: ReminderTransports, env: Record<string, string | undefined>,
): ResolvedOptoutConfig {
  const config = transports.optout;
  if (!config) return { smsSecret: null, emailSecret: null, publicBaseUrl: null };
  const smsSecret = config.smsSecretEnv ? env[config.smsSecretEnv] || null : null;
  const publicBaseUrl = config.publicBaseUrlEnv ? validPublicBaseUrl(env[config.publicBaseUrlEnv]) : null;
  const emailSecret = config.emailSecretEnv && publicBaseUrl
    ? env[config.emailSecretEnv] || null : null;
  return { smsSecret, emailSecret, publicBaseUrl: emailSecret ? publicBaseUrl : null };
}

// --- bounded rate limiting -------------------------------------------------------

/**
 * Fixed-window limiter with bounded key storage (FL-050): expired keys
 * evict first, then the oldest, so the map never grows past its cap.
 */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { count: number; windowStartMs: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 1024,
  ) {}

  size(): number {
    return this.windows.size;
  }

  allow(key: string, nowMs: number): { ok: boolean; retryAfterMs: number } {
    const existing = this.windows.get(key);
    if (existing && nowMs - existing.windowStartMs < this.windowMs) {
      if (existing.count >= this.limit) {
        return { ok: false, retryAfterMs: existing.windowStartMs + this.windowMs - nowMs };
      }
      existing.count++;
      return { ok: true, retryAfterMs: 0 };
    }
    if (!existing && this.windows.size >= this.maxKeys) {
      for (const [candidate, window] of this.windows) {
        if (nowMs - window.windowStartMs >= this.windowMs) this.windows.delete(candidate);
      }
      while (this.windows.size >= this.maxKeys) {
        const oldest = this.windows.keys().next().value;
        if (oldest === undefined) break;
        this.windows.delete(oldest);
      }
    }
    this.windows.set(key, { count: 1, windowStartMs: nowMs });
    return { ok: true, retryAfterMs: 0 };
  }
}
