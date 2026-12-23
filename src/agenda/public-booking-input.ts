import { createHash } from 'node:crypto';
import { canonicalizePhoneDigits } from '../crm/phone';

/** Input validation, contact normalization and rate limits for the public booking page (#461). */

export const MIN = 60_000;
export const MAX_BODY_BYTES = 8_192;
export const MAX_TOKEN_LENGTH = 512;
export const MAX_ACTIVE_PER_CONTACT = 3;
export const RESERVED_SLUGS = new Set([
  'api', 'book', 'start', 'lp', 'manage', 'waitlist', 'admin', 'agenda', 'public',
  'health', 'healthz', 'readyz', 'auth', 'funnel', 'brands', 'agent', 'v1',
  'static', 'assets', 'favicon', 'robots', 'sitemap', 'login', 'dashboard',
]);

export const MAX_OFFER_DELIVERY_ATTEMPTS = 3;
export const MAX_WAITLIST_WINDOW_MS = 62 * 24 * 60 * MIN;

export function validSlug(slug: unknown): slug is string {
  if (typeof slug !== 'string' || slug.length < 3 || slug.length > 63) return false;
  if (RESERVED_SLUGS.has(slug)) return false;
  for (let i = 0; i < slug.length; i++) {
    const ch = slug.charAt(i);
    const alnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (!alnum && ch !== '-') return false;
    if (ch === '-' && (i === 0 || i === slug.length - 1)) return false;
  }
  return true;
}

export function cleanText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

/** Linear email check (no backtracking regex over untrusted input). */
export function validEmail(value: string): boolean {
  if (value.length < 5 || value.length > 254) return false;
  const at = value.indexOf('@');
  if (at < 1 || at > 64 || value.indexOf('@', at + 1) !== -1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.') || domain.length < 4) return false;
  let dots = 0;
  let labelLen = 0;
  let lastDot = -1;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch === ' ' || ch.charCodeAt(0) < 0x21 || ch.charCodeAt(0) === 0x7f) return false;
  }
  for (let i = 0; i < domain.length; i++) {
    const ch = domain.charAt(i);
    if (ch === '.') {
      if (labelLen === 0) return false;
      dots++;
      labelLen = 0;
      lastDot = i;
      continue;
    }
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-';
    if (!ok || (ch === '-' && labelLen === 0)) return false;
    labelLen++;
  }
  if (dots < 1 || labelLen < 2) return false;
  for (let i = lastDot + 1; i < domain.length; i++) {
    const ch = domain.charAt(i);
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) return false;
  }
  return true;
}

/** Normalize to +digits (or digits); 7-15 digits, linear scan. */
export function normalizePhone(value: string): string | null {
  if (value.length > 32) return null;
  let digits = '';
  let plus = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch >= '0' && ch <= '9') digits += ch;
    else if (ch === '+' && i === 0) plus = true;
    else if (ch === ' ' || ch === '-' || ch === '(' || ch === ')') continue;
    else return null;
  }
  if (digits.length < 7 || digits.length > 15) return null;
  return (plus ? '+' : '') + digits;
}

/**
 * WhatsApp chat id for a stored public phone (#461): canonicalized through
 * the one CRM normalizer so a trunk-0 form lands on the same JID the send
 * boundary and the consent-alias binder compute. Uncanonicalizable input
 * keeps its digit form, which holds unbound rather than misdelivering.
 */
export function phoneChatId(phone: string): string {
  const canonical = canonicalizePhoneDigits(phone);
  return `${canonical ?? phone.replace('+', '')}@s.whatsapp.net`;
}

export function maskContact(phone: string | null, email: string | null): string {
  if (phone) return `•••${phone.slice(-2)}`;
  if (email) {
    const at = email.indexOf('@');
    return `${email.slice(0, 1)}•••@${email.slice(at + 1)}`;
  }
  return '•••';
}

export function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Fixed-window limiter with bounded memory (O(1) oldest eviction). */
export class WindowLimiter {
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();

  constructor(private readonly maxEntries = 10_000) {}

  /** Returns 0 when allowed, else seconds until the window resets. */
  hit(key: string, limit: number, windowMs: number, nowMs: number): number {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAtMs <= nowMs) {
      if (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(key, { count: 1, resetAtMs: nowMs + windowMs });
      return 0;
    }
    bucket.count++;
    return bucket.count <= limit ? 0 : Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1000));
  }
}
