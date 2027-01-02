/**
 * Customer phone numbers from Salla, normalized to E.164 (docs/salla/03 §5.1).
 *
 * Salla sends `mobile` with or without `mobile_code`, in local form (`0551234567`), international
 * form, with spaces or dashes, and sometimes in Arabic-Indic digits. A single linear pass keeps
 * only digits (converting ٠-٩ and ۰-۹), then the country code is applied. A number that cannot be
 * a real phone (fewer than 9 or more than 15 digits) returns null so callers fail closed without
 * throwing.
 */

const ARABIC_INDIC_ZERO = 0x0660;
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0;
export const DEFAULT_COUNTRY_CODE = '966';

function digitsOf(raw: string): string {
  let out = '';
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x30 && code <= 0x39) out += char;
    else if (code >= ARABIC_INDIC_ZERO && code <= ARABIC_INDIC_ZERO + 9) out += String(code - ARABIC_INDIC_ZERO);
    else if (code >= EXTENDED_ARABIC_INDIC_ZERO && code <= EXTENDED_ARABIC_INDIC_ZERO + 9) out += String(code - EXTENDED_ARABIC_INDIC_ZERO);
  }
  return out;
}

const asText = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

/** `+<country><number>`, or null when the input cannot be a phone number. */
export function normalizeSallaPhone(mobile: unknown, mobileCode?: unknown, defaultCountry = DEFAULT_COUNTRY_CODE): string | null {
  let digits = digitsOf(asText(mobile));
  const code = digitsOf(asText(mobileCode));
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!digits) return null;
  let full: string;
  if (code) {
    full = digits.startsWith(code) && digits.length > code.length + 7 ? digits : `${code}${digits.replace(/^0+/, '')}`;
  } else if (digits.startsWith('0')) {
    full = `${defaultCountry}${digits.replace(/^0+/, '')}`;
  } else if (digits.length <= 9) {
    full = `${defaultCountry}${digits}`;
  } else {
    full = digits;
  }
  return full.length >= 9 && full.length <= 15 ? `+${full}` : null;
}
