/**
 * #1060 slice 2: operator reads show a customer's phone number only when asked. A WhatsApp chat id
 * for one person is that person's number (`201001234567@s.whatsapp.net`), so list output keeps
 * the last four digits and hides the rest; `--show-phones` turns this off. Group ids and other
 * ids carry no number and are left as they are.
 */

const PHONE_DOMAINS = new Set(['', '@s.whatsapp.net', '@c.us']);
const MASK = '•';

function maskDigits(digits: string): string {
  return digits.length <= 4 ? digits : `${MASK.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

/** The chat id with its phone digits hidden, keeping the last four, or the id unchanged. */
export function maskChatId(id: string): string {
  const at = id.indexOf('@');
  const user = at === -1 ? id : id.slice(0, at);
  const domain = at === -1 ? '' : id.slice(at);
  if (!PHONE_DOMAINS.has(domain) || !/^\+?\d{6,}$/.test(user)) return id;
  const plus = user.startsWith('+') ? '+' : '';
  return `${plus}${maskDigits(user.slice(plus.length))}${domain}`;
}

/** A display name that is only a phone number (no saved contact name) is masked the same way. */
export function maskPhoneName(name: string): string {
  if (!/^\+?[\d\s()-]{7,}$/.test(name)) return name;
  const digits = name.replace(/\D/g, '');
  return `${name.trim().startsWith('+') ? '+' : ''}${maskDigits(digits)}`;
}

/** `--show-phones` anywhere in the arguments. */
export function wantsPhones(args: readonly string[]): boolean {
  return args.includes('--show-phones');
}
