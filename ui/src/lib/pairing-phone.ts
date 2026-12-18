export type PairingPhoneProblem = 'empty' | 'local_number' | 'too_short' | 'too_long' | 'invalid';

export interface ParsedPairingPhone {
  /** The number as WhatsApp wants it for a pairing code: country code and number, digits only. */
  digits: string;
  problem: PairingPhoneProblem | null;
}

const ARABIC_INDIC = /[\u0660-\u0669\u06F0-\u06F9]/g;

/**
 * Reads a phone number typed for pairing by code. Accepts `+20 101...`, `0020 101...`,
 * spaces, dashes, brackets and Arabic-Indic digits. A number that starts with a single
 * 0 is a local number without its country code, which WhatsApp cannot pair.
 */
export function parsePairingPhone(input: string): ParsedPairingPhone {
  const western = input.replace(ARABIC_INDIC, (d) => String((d.codePointAt(0) ?? 0) & 0xf));
  const compact = western.replace(/[\s().\-\u200e\u200f]/g, '');
  if (!compact) return { digits: '', problem: 'empty' };
  if (!/^\+?\d+$/.test(compact)) return { digits: '', problem: 'invalid' };
  let digits = compact.replace(/^\+/, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) return { digits, problem: 'local_number' };
  if (digits.length < 7) return { digits, problem: 'too_short' };
  if (digits.length > 15) return { digits, problem: 'too_long' };
  return { digits, problem: null };
}
