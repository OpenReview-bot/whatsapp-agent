/**
 * #414: one definition of "the same number" for the CRM.
 *
 * Before this, `csv.ts` stripped non-digits and appended the JID suffix, so an Egyptian local number
 * `01012345678` became `01012345678@s.whatsapp.net` (unreachable: WhatsApp expects the country code)
 * and the international `0020…` form kept its `00`. Two spellings of one person imported as two
 * contacts, and neither could be messaged.
 *
 * Rules, in order:
 * - a JID (`…@s.whatsapp.net`, `…@lid`) keeps the id the transport gave it, but its local part is read
 *   as the same number, so a legacy `010…@s.whatsapp.net` still matches the person it means;
 * - a leading `00` international prefix is dropped;
 * - a leading trunk `0` with no country code becomes the default calling code (`20` for Egypt unless set);
 * - the result must be 7 to 15 digits, the E.164 range.
 *
 * `variants` is how a caller finds the same person spelled another way; it never repeats the number.
 */

export const DEFAULT_CALLING_CODE = '20';
/** #448 L3: the JID shapes WhatsApp addresses: a user number, a group, or a lid. Nothing else. */
const JID_SHAPE = /^[0-9][0-9-]{5,19}@(s\.whatsapp\.net|g\.us|lid)$/;
export const MIN_PHONE_DIGITS = 7;
export const MAX_PHONE_DIGITS = 15;

export interface PhoneNormalizationOptions {
  /** Calling code used for a trunk-0 number with no country code. Digits only, no plus. */
  defaultCallingCode?: string;
}

export interface NormalizedPhone {
  /** The number as it goes into the JID: country code, no plus. */
  digits: string;
  chatId: string;
  /** Display form stored on the contact. */
  phone: string;
  /** Other spellings of the same number, for matching an existing contact. */
  variants: string[];
}

function sanitizeCallingCode(value: string | undefined): string {
  const digits = (value ?? '').replace(/\D/g, '');
  return digits || DEFAULT_CALLING_CODE;
}

/** The number behind any spelling: `00` dropped, trunk `0` given the calling code, E.164 length checked. */
export function canonicalDigitsOf(input: string | null | undefined, callingCode: string = DEFAULT_CALLING_CODE): string | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  const local = raw.includes('@') ? raw.split('@')[0] ?? '' : raw;
  let digits = local.replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = `${sanitizeCallingCode(callingCode)}${digits.slice(1)}`;
  }
  if (digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) return null;
  return digits;
}

export function normalizePhone(input: string | null | undefined, options: PhoneNormalizationOptions = {}): NormalizedPhone | null {
  const trimmed = (input ?? '').trim();
  if (!trimmed) return null;
  const callingCode = sanitizeCallingCode(options.defaultCallingCode);

  if (trimmed.includes('@')) {
    // #448 L3: an import row could carry any `something@anything` string and it became a contact
    // id verbatim. Only the suffixes this transport actually addresses are accepted.
    if (!JID_SHAPE.test(trimmed)) return null;
    const digits = canonicalDigitsOf(trimmed, callingCode);
    if (!digits) {
      // A JID that is not a phone number (a lid, for example) keeps its id and gets no display number.
      const raw = trimmed.split('@')[0]?.replace(/\D/g, '') ?? '';
      return { digits: raw, chatId: trimmed, phone: '', variants: [] };
    }
    return { digits, chatId: trimmed, phone: `+${digits}`, variants: phoneVariants(digits, callingCode) };
  }

  const digits = canonicalDigitsOf(trimmed, callingCode);
  if (!digits) return null;
  return {
    digits,
    chatId: `${digits}@s.whatsapp.net`,
    phone: `+${digits}`,
    variants: phoneVariants(digits, callingCode)
  };
}

/** Every spelling of one number a stored contact might be filed under. */
export function phoneVariants(digits: string, callingCode: string = DEFAULT_CALLING_CODE): string[] {
  const code = sanitizeCallingCode(callingCode);
  const variants = [digits, `00${digits}`];
  if (digits.startsWith(code) && digits.length > code.length) variants.push(`0${digits.slice(code.length)}`);
  return [...new Set(variants)];
}

/** The calling code a deployment uses, overridable for a non-Egyptian workspace. */
export function configuredCallingCode(env: Record<string, string | undefined> = process.env): string {
  return sanitizeCallingCode(env.WHATSAPP_DEFAULT_CALLING_CODE);
}

export interface ExistingContact {
  chatId: string;
  name?: string;
}

/**
 * The stored contact that already is this number under another spelling, or null. A dossier filed
 * under a legacy unreachable id (`010…@s.whatsapp.net`) is still the same person, so the comparison
 * is on the canonical number, not on the id string.
 */
export function findDuplicateContact(
  input: string | null | undefined,
  existing: readonly ExistingContact[],
  options: PhoneNormalizationOptions = {}
): ExistingContact | null {
  const callingCode = sanitizeCallingCode(options.defaultCallingCode);
  const digits = canonicalDigitsOf(input, callingCode);
  if (!digits) return null;
  for (const contact of existing) {
    if (canonicalDigitsOf(contact.chatId, callingCode) === digits) return contact;
  }
  return null;
}
