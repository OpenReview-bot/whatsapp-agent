/**
 * #414: one definition of "the same number" for the CRM.
 *
 * Before this, `csv.ts` stripped non-digits and appended the JID suffix, so an Egyptian local number
 * `01012345678` became `01012345678@s.whatsapp.net` (unreachable: WhatsApp expects the country code)
 * and the international `0020…` form kept its `00`. Two spellings of one person imported as two
 * contacts, and neither could be messaged.
 *
 * Rules, in order:
 * - a JID (`…@s.whatsapp.net`, `…@lid`) is passed through untouched: the transport already addressed it;
 * - a leading `00` international prefix is dropped;
 * - a leading trunk `0` with no country code becomes the default calling code (`20` for Egypt unless set);
 * - the result must be 7 to 15 digits, the E.164 range.
 *
 * `variants` is how a caller finds the same person spelled another way; it never includes the number
 * itself twice.
 */

export const DEFAULT_CALLING_CODE = '20';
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

export function normalizePhone(input: string | null | undefined, options: PhoneNormalizationOptions = {}): NormalizedPhone | null {
  const trimmed = (input ?? '').trim();
  if (!trimmed) return null;
  const callingCode = sanitizeCallingCode(options.defaultCallingCode);

  if (trimmed.includes('@')) {
    const digits = trimmed.split('@')[0]?.replace(/\D/g, '') ?? '';
    if (digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) {
      // A JID is passed through even when its local part is not a plain number, so the caller keeps
      // whatever the transport gave it; only a recognisable number gets a display form.
      return { digits, chatId: trimmed, phone: digits ? `+${digits}` : '', variants: [] };
    }
    return { digits, chatId: trimmed, phone: `+${digits}`, variants: phoneVariants(digits, callingCode) };
  }

  let digits = trimmed.replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = `${callingCode}${digits.slice(1)}`;
  }
  if (digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) return null;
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
