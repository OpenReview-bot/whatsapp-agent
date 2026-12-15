export function validExecutivePhone(value: string) {
  const digits = value.replace(/\D/g, '').replace(/^00/, '');
  // A local trunk prefix (01…) never matches a WhatsApp ID: require the country code.
  return /^[+]?\d[\d ()-]*$/.test(value.trim()) && digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0');
}

export function parseSchedule(cadence: string, digest: string, quietStartHour: number, quietEndHour: number) {
  const entries = cadence.split(',').map(s => s.trim());
  const times = digest.split(',').map(s => s.trim());
  const hoursValid = [quietStartHour, quietEndHour].every(n => Number.isInteger(n) && n >= 0 && n <= 23);
  if (
    !hoursValid
    || entries.length > 5
    || !entries.every(s => /^\d+$/.test(s) && Number(s) >= 5 && Number(s) <= 10080)
    || times.length > 6
    || !times.every(t => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t))
  ) {
    return null;
  }
  return { nudgeIntervalsMinutes: entries.map(Number), digestTimes: times, quietStartHour, quietEndHour };
}

/** Empty means "use the server clock"; anything else must be an IANA zone the browser can format. */
export function validTimeZone(value: string) {
  const zone = value.trim();
  if (!zone) return true;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}

export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/** #268: the message languages the Executive Assistant ships, matching the server catalog. */
export const EXECUTIVE_MESSAGE_LOCALES = ['ar-EG', 'ar-SA', 'ar', 'en'] as const;
export type ExecutiveMessageLocale = (typeof EXECUTIVE_MESSAGE_LOCALES)[number];
export const TEMPLATE_KEYS = ['nudge1', 'nudge2', 'nudge3', 'escalation'] as const;
export type ExecutiveTemplateKey = (typeof TEMPLATE_KEYS)[number];
export const TEMPLATE_VARIABLES: Record<ExecutiveTemplateKey, readonly string[]> = {
  nudge1: ['name', 'task'],
  nudge2: ['name', 'task'],
  nudge3: ['name', 'task'],
  escalation: ['label', 'count', 'task'],
};

/** #306: which employee replies reach the CEO right away, matching the server choices. */
export const NOTIFY_POLICIES = ['important', 'all', 'digest_only'] as const;
export type NotifyPolicy = (typeof NOTIFY_POLICIES)[number];

export function isNotifyPolicy(value: unknown): value is NotifyPolicy {
  return typeof value === 'string' && NOTIFY_POLICIES.some((policy) => policy === value);
}

export function isMessageLocale(value: unknown): value is ExecutiveMessageLocale {
  return typeof value === 'string' && EXECUTIVE_MESSAGE_LOCALES.some((locale) => locale === value);
}

/** Empty keeps the language default; otherwise up to 500 characters and only the allowed {variables}. */
export function validTemplateText(key: ExecutiveTemplateKey, value: string) {
  const text = value.trim();
  if (!text) return true;
  if (text.length > 500) return false;
  const allowed = TEMPLATE_VARIABLES[key];
  return [...text.matchAll(/\{([^{}]*)\}/g)].every((match) => allowed.includes(match[1] ?? ''));
}
