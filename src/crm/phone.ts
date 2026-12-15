/**
 * Shared phone normalization for CRM boundaries (CSV import, contact upsert,
 * outbound send). One canonical "same number" definition so the same person
 * written as a local trunk number, an international number, or a `00`-prefixed
 * number resolves to a single WhatsApp chat id instead of duplicate dossiers.
 *
 * Inspired by ArnasDon/wacrm `src/lib/whatsapp/phone-utils.ts` and
 * `src/lib/contacts/dedupe.ts` (daily inspiration program, 2026-12-15).
 */

export interface PhoneNormalizeOptions {
  /** Calling code (digits only, e.g. '20') applied to trunk-`0` numbers. */
  defaultCallingCode?: string;
}

const FALLBACK_CALLING_CODE = '20';
const WHATSAPP_SUFFIX = '@s.whatsapp.net';

function sanitizeCallingCode(raw: string | undefined): string | undefined {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length < 1 || digits.length > 4 || digits.startsWith('0')) return undefined;
  return digits;
}

export function resolveDefaultCallingCode(options?: PhoneNormalizeOptions): string {
  return (
    sanitizeCallingCode(options?.defaultCallingCode) ??
    sanitizeCallingCode(process.env.WHATSAPP_DEFAULT_CALLING_CODE) ??
    FALLBACK_CALLING_CODE
  );
}

function canonicalizeDigits(digits: string, defaultCallingCode: string): string | null {
  let canonical = digits;
  if (canonical.startsWith('00')) {
    canonical = canonical.slice(2);
  } else if (canonical.startsWith('0')) {
    canonical = `${defaultCallingCode}${canonical.slice(1)}`;
  }
  if (canonical.startsWith('0') || canonical.length < 7 || canonical.length > 15) return null;
  return canonical;
}

/**
 * Canonical digits-only form of a phone number, or null when the input is not
 * a plausible phone number. JIDs on other suffixes (`@lid`, `@g.us`) are not
 * phone numbers and return null.
 */
export function canonicalizePhoneDigits(
  input: string,
  options?: PhoneNormalizeOptions,
): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let digitsSource = trimmed;
  if (trimmed.includes('@')) {
    if (!trimmed.endsWith(WHATSAPP_SUFFIX)) return null;
    digitsSource = trimmed.split('@')[0] ?? '';
  }
  const digits = digitsSource.replace(/\D/g, '');
  if (!digits) return null;
  return canonicalizeDigits(digits, resolveDefaultCallingCode(options));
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
  if (trimmed.includes('@') && !trimmed.endsWith(WHATSAPP_SUFFIX)) {
    return trimmed ? [trimmed] : [];
  }
  return phoneVariantDigits(input, options).map((digits) => `${digits}${WHATSAPP_SUFFIX}`);
}

export function normalizePhoneToChatId(
  phoneOrJid: string,
  options?: PhoneNormalizeOptions,
): { chatId: string; phone?: string } | null {
  const trimmed = phoneOrJid.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) {
    const digits = trimmed.split('@')[0]?.replace(/\D/g, '') ?? '';
    return { chatId: trimmed, phone: digits ? `+${digits}` : undefined };
  }
  const canonical = canonicalizePhoneDigits(trimmed, options);
  if (!canonical) return null;
  return { chatId: `${canonical}${WHATSAPP_SUFFIX}`, phone: `+${canonical}` };
}
