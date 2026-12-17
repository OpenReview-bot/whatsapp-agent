const DEFAULT_CALLING_CODE = '20';
const CALLING_CODE = /^[1-9]\d{0,2}$/;
const PHONE_JID = /^(\d{7,17})@(?:s\.whatsapp\.net|c\.us)$/;
const OPAQUE_JID = /^(?:\d{5,20}@lid|\d{5,20}(?:-\d{1,20})?@g\.us)$/;

function asciiPhoneDigits(input: string): string {
  return input.replace(/[٠-٩۰-۹０-９]/gu, digit => {
    const code = digit.charCodeAt(0);
    const zero = code >= 0xff10 ? 0xff10 : code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - zero);
  });
}

export function configuredCallingCode(env: Record<string, string | undefined> = process.env): string | null {
  const code = env.WHATSAPP_DEFAULT_CALLING_CODE?.trim() ?? '';
  if (code === '') return DEFAULT_CALLING_CODE;
  return CALLING_CODE.test(code) ? code : null;
}

export function normalizeCrmAddress(input: string, defaultCode = configuredCallingCode()): { chatId: string; phone?: string } | null {
  const raw = input.trim();
  if (OPAQUE_JID.test(raw)) return { chatId: raw };
  const pn = PHONE_JID.exec(raw)?.[1];
  if (!pn && raw.includes('@')) return null;
  const visible = pn ?? asciiPhoneDigits(raw);
  if (!/^\+?[0-9 ().-]+$/.test(visible)) return null;
  const compact = visible.replace(/[ ().-]/g, '');
  const international = compact.startsWith('+') || compact.startsWith('00');
  if (international && /\( *0 *\)/.test(visible)) return null;
  const trunk = !international && compact.startsWith('0');
  const code = trunk && defaultCode !== null && CALLING_CODE.test(defaultCode) ? defaultCode : null;
  if (trunk && code === null) return null;
  const digits = compact.startsWith('+') ? compact.slice(1)
    : compact.startsWith('00') ? compact.slice(2)
      : code === null ? compact : code + compact.slice(1);
  if (!/^[1-9]\d{6,14}$/.test(digits)) return null;
  return { chatId: `${digits}@s.whatsapp.net`, phone: `+${digits}` };
}

/** Only phone JIDs are candidates for equivalence; bare IDs and opaque JIDs are not. */
export function indexCrmPhoneAliases(existingIds: Iterable<string>, defaultCode = configuredCallingCode()): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  for (const id of existingIds) {
    if (!PHONE_JID.test(id)) continue;
    const address = normalizeCrmAddress(id, defaultCode);
    if (!address?.phone || address.chatId === id) continue;
    const keys = aliases.get(address.chatId);
    if (keys) keys.push(id);
    else aliases.set(address.chatId, [id]);
  }
  for (const keys of aliases.values()) keys.sort();
  return aliases;
}
