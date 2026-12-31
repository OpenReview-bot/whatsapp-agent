/**
 * #1058 slice 2: local notifications on this device while the cockpit is open (a tab or the
 * installed app, backgrounded included). The owner turns each kind on in settings; all are off
 * until then, and permission is asked only from that switch. A notification says what kind of
 * thing happened and never carries customer text, names or phone numbers. Each event notifies
 * once, and a burst is capped so a storm cannot flood the device.
 */

export const NOTIFICATION_KINDS = ['drafts', 'calls', 'handoffs', 'connection'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
export type NotificationPrefs = Record<NotificationKind, boolean>;

const STORAGE_KEY = 'wa.cockpit.notifications.v1';
const OFF: NotificationPrefs = { drafts: false, calls: false, handoffs: false, connection: false };
/** At most this many notifications a minute; the next one says more are waiting, then silence. */
export const NOTIFICATIONS_PER_MINUTE = 5;
const SEEN_LIMIT = 500;

export interface OwnerAlert { kind: NotificationKind; id: string; title: { ar: string; en: string } }

const TITLES: Record<NotificationKind, OwnerAlert['title']> = {
  drafts: { ar: 'في رد مستني موافقتك', en: 'A reply is waiting for your approval' },
  calls: { ar: 'في مكالمة فائتة', en: 'You missed a call' },
  handoffs: { ar: 'محادثة محتاجة ترد عليها بنفسك', en: 'A conversation needs you to answer it yourself' },
  connection: { ar: 'واتساب مش متصل', en: 'WhatsApp is not connected' },
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;
const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const alert = (kind: NotificationKind, id: string): OwnerAlert => ({ kind, id, title: TITLES[kind] });

/**
 * Which live event is worth a notification, and under which id it is deduped. The id becomes the
 * notification's tag, which the device keeps, so it is built from event ids only and never from a
 * chat ID, which can hold the customer's phone number.
 */
export function alertFor(event: string, payload: unknown): OwnerAlert | undefined {
  const data = record(payload);
  if (!data) return undefined;
  if (event === 'new_draft') {
    const id = textOf(data.id);
    return id && (data.status === undefined || data.status === 'pending') ? alert('drafts', `draft:${id}`) : undefined;
  }
  if (event === 'call_updated') {
    const id = textOf(data.callId);
    // A call the owner declined on their own phone was handled, so only the agent's rejections count.
    const rejectedForOwner = data.status === 'rejected' && data.rejectOutcome === 'rejected_by_agent';
    const missed = data.status === 'timeout' || rejectedForOwner || (data.status === 'terminated' && data.acceptedAt === undefined);
    return id && missed && data.isGroup !== true ? alert('calls', `call:${id}`) : undefined;
  }
  if (event === 'automation_standdown') {
    // The chat ID can hold the customer's phone number, so only the message ID goes in the tag.
    const message = textOf(data.messageId);
    return textOf(data.chatId) && message ? alert('handoffs', `standdown:${message}`) : undefined;
  }
  if (event === 'state_change' && (data.state === 'disconnected' || data.state === 'failed')) {
    return alert('connection', `state:${data.state}:${typeof data.updatedAt === 'number' ? data.updatedAt : 'now'}`);
  }
  if (event === 'transport_alert') {
    return alert('connection', `transport:${textOf(data.kind) ?? 'alert'}:${typeof data.episodeStartedAt === 'number' ? data.episodeStartedAt : 'now'}`);
  }
  return undefined;
}

type PrefsReader = Pick<Storage, 'getItem'>;
type PrefsWriter = Pick<Storage, 'setItem'>;

/** The device's storage, or undefined where reading it throws (blocked storage, sandboxed frames). */
const deviceStorage = (): Storage | undefined => globalThis.localStorage;

export function readNotificationPrefs(storage?: PrefsReader): NotificationPrefs {
  try {
    const saved = record(JSON.parse((storage ?? deviceStorage())?.getItem(STORAGE_KEY) ?? '{}'));
    return { drafts: saved?.drafts === true, calls: saved?.calls === true, handoffs: saved?.handoffs === true, connection: saved?.connection === true };
  } catch {
    return { ...OFF };
  }
}

/** False when the switches could not be stored; the caller then keeps showing what is stored. */
export function saveNotificationPrefs(prefs: NotificationPrefs, storage?: PrefsWriter): boolean {
  try {
    const target = storage ?? deviceStorage();
    if (!target) return false;
    target.setItem(STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

export interface NotifierHost {
  permission: () => NotificationPermission | 'unsupported';
  show: (title: string, tag: string) => void;
  prefs: () => NotificationPrefs;
  language: () => 'ar' | 'en';
  now: () => number;
}

/** Dedupes by event id and caps a burst; everything it shows is a fixed title with no data in it. */
export function createOwnerNotifier(host: NotifierHost) {
  const seen = new Set<string>();
  let windowStart = 0;
  let shown = 0;
  return (event: string, payload: unknown): 'shown' | 'summary' | 'skipped' => {
    const found = alertFor(event, payload);
    if (!found || host.permission() !== 'granted' || !host.prefs()[found.kind] || seen.has(found.id)) return 'skipped';
    seen.add(found.id);
    if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value ?? '');
    const now = host.now();
    if (now - windowStart >= 60_000) { windowStart = now; shown = 0; }
    shown += 1;
    const language = host.language();
    if (shown <= NOTIFICATIONS_PER_MINUTE) { host.show(found.title[language], found.id); return 'shown'; }
    if (shown === NOTIFICATIONS_PER_MINUTE + 1) {
      host.show(language === 'ar' ? 'في تنبيهات تانية مستنياك في لوحة التحكم' : 'More alerts are waiting in the cockpit', 'summary');
      return 'summary';
    }
    return 'skipped';
  };
}

function browserPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

function showInBrowser(title: string, tag: string): void {
  try {
    const shown = new Notification(title, { tag, icon: '/icons/icon-192.png' });
    shown.addEventListener('click', () => { window.focus(); shown.close(); });
  } catch { /* a browser that refuses page notifications shows nothing */ }
}

/** The cockpit's notifier: browser permission, this device's switches, and the interface language. */
export function cockpitNotifier(language: () => 'ar' | 'en') {
  return createOwnerNotifier({ permission: browserPermission, show: showInBrowser, prefs: () => readNotificationPrefs(), language, now: Date.now });
}

/** Asked only from a settings switch, never on load. */
export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  return Notification.requestPermission();
}

export { browserPermission as notificationPermission };
