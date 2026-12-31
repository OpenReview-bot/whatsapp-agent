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

export const NOTIFICATION_PREFS_KEY = 'wa.cockpit.notifications.v1';
const OFF: NotificationPrefs = { drafts: false, calls: false, handoffs: false, connection: false };
/** At most this many notifications a minute; the next one says more are waiting, then silence. */
export const NOTIFICATIONS_PER_MINUTE = 5;
const SEEN_LIMIT = 500;

/** Where a click on the alert takes the owner. Kept in the page's memory only, never in the notification. */
export interface AlertTarget { chatId?: string; path?: string }
/** `kinds` lists the switches that let this alert show; the first one names it. */
export interface OwnerAlert { kind: NotificationKind; kinds: NotificationKind[]; id: string; title: { ar: string; en: string }; target: AlertTarget }

const TITLES: Record<NotificationKind, OwnerAlert['title']> = {
  drafts: { ar: 'في رد مستني موافقتك', en: 'A reply is waiting for your approval' },
  calls: { ar: 'في مكالمة فائتة', en: 'You missed a call' },
  handoffs: { ar: 'محادثة محتاجة ترد عليها بنفسك', en: 'A conversation needs you to answer it yourself' },
  connection: { ar: 'واتساب مش متصل', en: 'WhatsApp is not connected' },
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;
const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const alert = (kinds: [NotificationKind, ...NotificationKind[]], id: string, target: AlertTarget): OwnerAlert =>
  ({ kind: kinds[0], kinds, id, title: TITLES[kinds[0]], target });

/**
 * A short one-way digest (FNV-1a) for ids that may embed a chat ID, such as a reply-cap draft's
 * `reply_cap_<chat>_<message>`. It still dedupes, but the tag the device stores names no chat.
 */
export function opaqueId(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
const heldForOwner = (value: unknown): boolean => record(value)?.kind === 'reply_cap';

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
    if (!id || (data.status !== undefined && data.status !== 'pending')) return undefined;
    // A reply-cap hold leaves the customer waiting on the owner, so it is a handoff too; its id
    // embeds the chat, so only a digest of it goes in the tag.
    const kinds: [NotificationKind, ...NotificationKind[]] = heldForOwner(data.hold) ? ['handoffs', 'drafts'] : ['drafts'];
    return alert(kinds, `draft:${opaqueId(id)}`, { chatId: textOf(data.chatId) });
  }
  if (event === 'call_updated') {
    const id = textOf(data.callId);
    // A call the owner declined on their own phone was handled, so only the agent's rejections count.
    const rejectedForOwner = data.status === 'rejected' && data.rejectOutcome === 'rejected_by_agent';
    const missed = data.status === 'timeout' || rejectedForOwner || (data.status === 'terminated' && data.acceptedAt === undefined);
    return id && missed && data.isGroup !== true ? alert(['calls'], `call:${id}`, { chatId: textOf(data.chatId) }) : undefined;
  }
  if (event === 'automation_standdown' || event === 'security_alert') {
    // A stand-down and a prompt-injection hand-off both leave the reply to the owner. The chat ID
    // can hold the customer's phone number, so only the message ID goes in the tag.
    const message = textOf(data.messageId);
    const chatId = textOf(data.chatId);
    const prefix = event === 'security_alert' ? 'security' : 'standdown';
    return chatId && message ? alert(['handoffs'], `${prefix}:${message}`, { chatId }) : undefined;
  }
  if (event === 'state_change' && (data.state === 'disconnected' || data.state === 'failed')) {
    return alert(['connection'], `state:${data.state}:${typeof data.updatedAt === 'number' ? data.updatedAt : 'now'}`, { path: '/status' });
  }
  if (event === 'transport_alert') {
    return alert(['connection'], `transport:${textOf(data.kind) ?? 'alert'}:${typeof data.episodeStartedAt === 'number' ? data.episodeStartedAt : 'now'}`, { path: '/status' });
  }
  return undefined;
}

type PrefsReader = Pick<Storage, 'getItem'>;
type PrefsWriter = Pick<Storage, 'setItem'>;

/** The device's storage, or undefined where reading it throws (blocked storage, sandboxed frames). */
const deviceStorage = (): Storage | undefined => globalThis.localStorage;

export function readNotificationPrefs(storage?: PrefsReader): NotificationPrefs {
  try {
    const saved = record(JSON.parse((storage ?? deviceStorage())?.getItem(NOTIFICATION_PREFS_KEY) ?? '{}'));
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
    target.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

/**
 * The per-minute allowance, shared by every cockpit window on the device so two windows cannot
 * show twice as many alerts. It also remembers the last alerts the device showed, so the same
 * event arriving in two windows is counted once. `take` says what the next alert may do;
 * `refund` gives its slot back when the device failed to show it.
 */
export interface AlertBudget {
  take: (now: number, id: string) => 'show' | 'summary' | 'skip' | 'duplicate';
  refund: (id: string) => void;
}

export interface BudgetState { start: number; count: number; ids?: string[] }
export interface BudgetCell { read: () => BudgetState | undefined; write: (value: BudgetState) => void }
const RECENT_IDS = 50;

export function createAlertBudget(cell: BudgetCell): AlertBudget {
  return {
    take: (now, id) => {
      const saved = cell.read();
      const ids = saved?.ids ?? [];
      if (ids.includes(id)) return 'duplicate';
      const current = saved && now - saved.start < 60_000 && now >= saved.start ? saved : { start: now, count: 0 };
      const count = current.count + 1;
      cell.write({ start: current.start, count, ids: [...ids, id].slice(-RECENT_IDS) });
      if (count <= NOTIFICATIONS_PER_MINUTE) return 'show';
      return count === NOTIFICATIONS_PER_MINUTE + 1 ? 'summary' : 'skip';
    },
    refund: (id) => {
      const saved = cell.read();
      if (!saved) return;
      cell.write({ start: saved.start, count: Math.max(0, saved.count - 1), ids: (saved.ids ?? []).filter((seen) => seen !== id) });
    },
  };
}

export interface NotifierHost {
  permission: () => NotificationPermission | 'unsupported';
  /** Resolves false when the device could not show it, so it is neither counted nor marked as seen. */
  show: (title: string, tag: string) => Promise<boolean>;
  prefs: () => NotificationPrefs;
  language: () => 'ar' | 'en';
  now: () => number;
  budget: AlertBudget;
  /** Runs one alert's count and display with no other cockpit window in between (the Web Locks API where there is one). */
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
}

export type NotifyOutcome = 'shown' | 'summary' | 'skipped' | 'failed';

/** Dedupes by event id and caps a burst; everything it shows is a fixed title with no data in it. */
export function createOwnerNotifier(host: NotifierHost) {
  const seen = new Set<string>();
  const targets = new Map<string, AlertTarget>();
  const remember = (id: string, target: AlertTarget) => {
    seen.add(id);
    targets.set(id, target);
    if (seen.size > SEEN_LIMIT) {
      const oldest = seen.values().next().value ?? '';
      seen.delete(oldest);
      targets.delete(oldest);
    }
  };
  const exclusive: NonNullable<NotifierHost['exclusive']> = host.exclusive ?? (<T>(work: () => Promise<T>) => work());
  const allowed = (found: OwnerAlert) => host.permission() === 'granted' && found.kinds.some((kind) => host.prefs()[kind]);
  const notify = async (event: string, payload: unknown): Promise<NotifyOutcome> => {
    const found = alertFor(event, payload);
    if (!found || !allowed(found) || seen.has(found.id)) return 'skipped';
    return exclusive(async () => {
      // Another window may have held the lock while the owner turned this kind off.
      if (!allowed(found)) return 'skipped';
      const slot = host.budget.take(host.now(), found.id);
      // Another window showed this alert already; this one still knows where a click on it leads.
      if (slot === 'skip' || slot === 'duplicate') { remember(found.id, found.target); return 'skipped'; }
      const language = host.language();
      const shown = slot === 'show'
        ? await host.show(found.title[language], found.id)
        : await host.show(language === 'ar' ? 'في تنبيهات تانية مستنياك في لوحة التحكم' : 'More alerts are waiting in the cockpit', 'summary');
      if (!shown) { host.budget.refund(found.id); return 'failed'; }
      remember(found.id, found.target);
      return slot === 'show' ? 'shown' : 'summary';
    });
  };
  /** Where a click on the alert with this tag leads; a summary or an unknown tag opens the cockpit as it is. */
  const targetFor = (tag: string): AlertTarget | undefined => targets.get(tag);
  return { notify, targetFor };
}
