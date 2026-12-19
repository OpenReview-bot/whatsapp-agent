/**
 * Shared phone normalization for CRM boundaries (CSV import, contact upsert,
 * outbound send, search, group-participant matching, dedupe/backfill). One
 * canonical "same number" definition so the same person written as a local
 * trunk number, an international number, a `00`-prefixed number, or with
 * Arabic-Indic digits resolves to a single WhatsApp chat id instead of
 * duplicate dossiers.
 *
 * Inspired by ArnasDon/wacrm `src/lib/whatsapp/phone-utils.ts` and
 * `src/lib/contacts/dedupe.ts` (daily inspiration program, 2026-12-15).
 *
 * Canonical form is E.164-like digits (country code + national significant
 * number, 7-15 digits, never starting with 0), which is exactly the user
 * part of a WhatsApp `@s.whatsapp.net` JID. Extensions are rejected rather
 * than folded into the number: WhatsApp identities have no extensions, and
 * silently appending extension digits would dial a different person.
 */

export interface PhoneNormalizeOptions {
  /** Calling code (digits only, e.g. '20') applied to trunk-`0` numbers. */
  defaultCallingCode?: string;
}

const FALLBACK_CALLING_CODE = '20';
const WHATSAPP_SUFFIX = '@s.whatsapp.net';
const LEGACY_PHONE_SUFFIX = '@c.us';
const OPAQUE_WHATSAPP_SUFFIXES = new Set(['@lid', '@g.us', '@broadcast', '@newsletter', '@status']);
/** WhatsApp's own service chats; never phone-normalized or merged. */
const SERVICE_CHAT_IDS = new Set(['0@s.whatsapp.net', '0@c.us']);
/**
 * Calling codes whose national numbers keep a significant leading zero
 * (Italy and San Marino landlines, Côte d'Ivoire), so `CC + 0…` is a real
 * number there and the zero must not be stripped as a trunk marker.
 */
const SIGNIFICANT_ZERO_CALLING_CODES = new Set(['39', '378', '225']);

/** Arabic-Indic (٠-٩), Extended Arabic-Indic (۰-۹) and fullwidth digits → ASCII. */
export function toAsciiDigits(input: string): string {
  return input.replace(/[٠-٩۰-۹０-９]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0xff10) return String(code - 0xff10);
    if (code >= 0x06f0) return String(code - 0x06f0);
    return String(code - 0x0660);
  });
}

function sanitizeCallingCode(raw: string | undefined): string | undefined {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length < 1 || digits.length > 3 || digits.startsWith('0')) return undefined;
  return digits;
}

/**
 * The phone machinery is isomorphic: the dashboard imports these validators
 * in the browser, where `process` does not exist. Read the env override
 * through globalThis so the same module runs unchanged on both sides.
 */
function defaultCallingCodeFromEnv(): string | undefined {
  const proc: unknown = Reflect.get(globalThis, 'process');
  if (typeof proc !== 'object' || proc === null) return undefined;
  const env: unknown = Reflect.get(proc, 'env');
  if (typeof env !== 'object' || env === null) return undefined;
  const raw: unknown = Reflect.get(env, 'WHATSAPP_DEFAULT_CALLING_CODE');
  return typeof raw === 'string' ? raw : undefined;
}

export function resolveDefaultCallingCode(options?: PhoneNormalizeOptions): string {
  return (
    sanitizeCallingCode(options?.defaultCallingCode) ??
    sanitizeCallingCode(defaultCallingCodeFromEnv()) ??
    FALLBACK_CALLING_CODE
  );
}

const EXTENSION_RE = /(?:^|[\s,;])(?:ext\.?|extension|تحويلة|داخلي)\s*[:#]?\s*\d+/i;
const TRAILING_X_EXTENSION_RE = /(?:^|[\s,;])x\s*\d+\s*$/i;
const PHONE_SHAPE_RE = /^\+?[\d\s().\-/]+$/;

function canonicalizeDigits(digits: string, defaultCallingCode: string, international: boolean): string | null {
  let canonical = digits;
  if (canonical.startsWith('00')) {
    if (international) return null; // "+00…" is not a dialable form
    canonical = canonical.slice(2);
  } else if (canonical.startsWith('0')) {
    if (international) return null; // "+0…" without a country code
    canonical = `${defaultCallingCode}${canonical.slice(1)}`;
  }
  // "+20 (0)101…" / "200101…": the trunk zero written after the calling code.
  if (
    canonical.startsWith(`${defaultCallingCode}0`) &&
    !SIGNIFICANT_ZERO_CALLING_CODES.has(defaultCallingCode) &&
    canonical.length - 1 >= 7
  ) {
    canonical = defaultCallingCode + canonical.slice(defaultCallingCode.length + 1);
  }
  if (canonical.startsWith('0') || canonical.length < 7 || canonical.length > 15) return null;
  return canonical;
}

/**
 * Digits of a bare (non-JID) phone input, or null when the input carries
 * letters, an extension, or characters that are not phone punctuation.
 */
function barePhoneDigits(input: string): { digits: string; international: boolean } | null {
  const ascii = toAsciiDigits(input.trim());
  if (!ascii) return null;
  if (EXTENSION_RE.test(ascii) || TRAILING_X_EXTENSION_RE.test(ascii)) return null;
  // "(0)" is the written trunk marker in international notation, not digits.
  const withoutTrunkMarker = ascii.replace(/\(0\)/g, '');
  if (!PHONE_SHAPE_RE.test(withoutTrunkMarker)) return null;
  const digits = withoutTrunkMarker.replace(/\D/g, '');
  if (!digits) return null;
  return { digits, international: withoutTrunkMarker.startsWith('+') };
}

interface ParsedJid {
  user: string;
  suffix: string;
}

function parseJid(input: string): ParsedJid | null {
  const at = input.lastIndexOf('@');
  if (at <= 0 || at === input.length - 1) return null;
  return { user: input.slice(0, at), suffix: input.slice(at).toLowerCase() };
}

function isPhoneSuffix(suffix: string): boolean {
  return suffix === WHATSAPP_SUFFIX || suffix === LEGACY_PHONE_SUFFIX;
}

/** Canonical digits of a phone-JID user part (device suffix stripped), or null. */
function phoneJidDigits(user: string, defaultCallingCode: string): string | null {
  const bareUser = user.split(':')[0] ?? '';
  const asciiUser = toAsciiDigits(bareUser);
  const digits = asciiUser.replace(/\D/g, '');
  if (!digits || digits !== asciiUser) return null;
  return canonicalizeDigits(digits, defaultCallingCode, false);
}

/**
 * Canonical digits-only form of a phone number, or null when the input is not
 * a plausible phone number. JIDs on other suffixes (`@lid`, `@g.us`,
 * `@broadcast`, …) are not phone numbers and return null.
 */
export function canonicalizePhoneDigits(
  input: string,
  options?: PhoneNormalizeOptions,
): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const defaultCallingCode = resolveDefaultCallingCode(options);
  const jid = parseJid(trimmed);
  if (jid) {
    if (!isPhoneSuffix(jid.suffix)) return null;
    return phoneJidDigits(jid.user, defaultCallingCode);
  }
  if (trimmed.includes('@')) return null;
  const bare = barePhoneDigits(trimmed);
  if (!bare) return null;
  return canonicalizeDigits(bare.digits, defaultCallingCode, bare.international);
}

/**
 * Every digit form the same number may already be stored under: canonical,
 * `00`-prefixed international, and trunk-`0` local (when the canonical form
 * carries the default calling code). Canonical is always first.
 */
export function phoneVariantDigits(
  input: string,
  options?: PhoneNormalizeOptions,
): string[] {
  const canonical = canonicalizePhoneDigits(input, options);
  if (!canonical) return [];
  const variants = [canonical, `00${canonical}`];
  const defaultCallingCode = resolveDefaultCallingCode(options);
  if (canonical.startsWith(defaultCallingCode) && canonical.length > defaultCallingCode.length) {
    variants.push(`0${canonical.slice(defaultCallingCode.length)}`);
  }
  return [...new Set(variants)];
}

/** Chat ids for every stored-form variant of the number, canonical first. */
export function phoneVariantChatIds(
  input: string,
  options?: PhoneNormalizeOptions,
): string[] {
  const trimmed = input.trim();
  const jid = parseJid(trimmed);
  if (jid && !isPhoneSuffix(jid.suffix)) return [trimmed];
  const digitsList = phoneVariantDigits(input, options);
  const result: string[] = [];
  for (const digits of digitsList) {
    result.push(`${digits}${WHATSAPP_SUFFIX}`);
  }
  for (const digits of digitsList) {
    result.push(`${digits}${LEGACY_PHONE_SUFFIX}`);
  }
  return result;
}

/**
 * Normalize a phone number or JID to the chat id used for storage and
 * routing. Phone JIDs canonicalize (legacy trunk/`00` forms, companion
 * device suffixes and `@c.us` all land on the canonical `@s.whatsapp.net`
 * id); non-phone JIDs (`@lid`, `@g.us`, `@broadcast`, `@newsletter`, …) and
 * WhatsApp service chats pass through exactly, since rewriting them would
 * break provider routing.
 */
export function normalizePhoneToChatId(
  phoneOrJid: string,
  options?: PhoneNormalizeOptions,
): { chatId: string; phone?: string } | null {
  const trimmed = phoneOrJid.trim();
  if (!trimmed) return null;
  if (SERVICE_CHAT_IDS.has(trimmed.toLowerCase())) return { chatId: trimmed };
  const jid = parseJid(trimmed);
  if (jid) {
    if (!isPhoneSuffix(jid.suffix)) {
      return OPAQUE_WHATSAPP_SUFFIXES.has(jid.suffix) ? { chatId: trimmed } : null;
    }
    const canonical = phoneJidDigits(jid.user, resolveDefaultCallingCode(options));
    if (!canonical) return null;
    return { chatId: `${canonical}${WHATSAPP_SUFFIX}`, phone: `+${canonical}` };
  }
  if (trimmed.includes('@')) return null;
  const canonical = canonicalizePhoneDigits(trimmed, options);
  if (!canonical) return null;
  return { chatId: `${canonical}${WHATSAPP_SUFFIX}`, phone: `+${canonical}` };
}

/**
 * Canonical form of a group-participant / sender JID for identity comparison
 * and contact matching. Phone JIDs canonicalize through the same normalizer
 * (device suffix dropped); group, LID, broadcast, status and newsletter
 * identifiers are preserved exactly. Provider routing ids are never
 * rewritten beyond the phone canonicalization WhatsApp itself uses.
 */
export function canonicalizeParticipantJid(jid: string, options?: PhoneNormalizeOptions): string {
  const trimmed = jid.trim();
  if (!trimmed) return trimmed;
  const normalized = normalizePhoneToChatId(trimmed, options);
  return normalized ? normalized.chatId : trimmed;
}

/** True when two inputs (numbers or JIDs) denote the same phone identity. */
export function samePhoneIdentity(a: string, b: string, options?: PhoneNormalizeOptions): boolean {
  const digitsA = canonicalizePhoneDigits(a, options);
  const digitsB = canonicalizePhoneDigits(b, options);
  if (digitsA && digitsB) return digitsA === digitsB;
  return Boolean(a.trim()) && canonicalizeParticipantJid(a, options) === canonicalizeParticipantJid(b, options);
}

/**
 * Search matching shared by contact lookup surfaces: the search text is
 * canonicalized like any other phone input (Arabic-Indic digits included),
 * then matched as a prefix of any stored-form variant of the candidate, or
 * as a substring of the canonical digits for longer searches.
 */
export function phoneSearchMatches(
  search: string,
  candidate: string,
  options?: PhoneNormalizeOptions,
): boolean {
  const ascii = toAsciiDigits(search.trim());
  const rawDigits = ascii.replace(/\D/g, '');
  if (rawDigits.length < 3) return false;
  const searchDigits = canonicalizePhoneDigits(ascii, options) ?? rawDigits.replace(/^00/, '');
  const variants = phoneVariantDigits(candidate, options);
  if (variants.length === 0) {
    const candidateDigits = toAsciiDigits(candidate).replace(/\D/g, '');
    return candidateDigits.startsWith(searchDigits);
  }
  if (variants.some((variant) => variant.startsWith(searchDigits))) return true;
  return searchDigits.length >= 5 && variants.some((variant) => variant.includes(searchDigits));
}
