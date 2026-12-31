/**
 * #1058 slice 2: the browser side of the owner's device notifications. It shows an alert through
 * the cockpit's service worker where one is registered, which is the only way Chrome on Android
 * shows a notification from a page, and through the page's Notification constructor otherwise.
 * A click focuses the cockpit window that showed the alert and opens the conversation or the
 * connection page it is about; that destination stays in the page's memory and is never written
 * into the notification.
 */
import { createAlertBudget, createOwnerNotifier, NOTIFICATION_PREFS_KEY, readNotificationPrefs, type AlertTarget, type BudgetCell, type BudgetState } from './notifications';

const BUDGET_KEY = 'wa.cockpit.notifications.budget.v1';
export const NOTIFICATION_CLICK_MESSAGE = 'wa-notification-click';
/** The worker asks each open window whether it showed the clicked alert, so the right one is focused. */
export const NOTIFICATION_HOLDS_MESSAGE = 'wa-notification-holds';
const DISPLAY_KEY = 'wa.cockpit.notifications.display.v1';
/** Fired in this window when a display outcome is recorded; other windows hear it as a storage change. */
const DISPLAY_EVENT = 'wa-notification-display';
const LOCK_NAME = 'wa-cockpit-notify';
const ICON = '/icons/icon-192.png';
const workers = (): ServiceWorkerContainer | undefined => (typeof navigator === 'undefined' ? undefined : navigator.serviceWorker);

export function notificationPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** Asked only from a settings switch, never on load. */
export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  return Notification.requestPermission();
}

const isBudgetState = (value: unknown): value is BudgetState => value !== null && typeof value === 'object'
  && 'start' in value && 'count' in value && typeof value.start === 'number' && typeof value.count === 'number';
const idsOf = (value: BudgetState): string[] =>
  (Array.isArray(value.ids) ? value.ids.filter((id): id is string => typeof id === 'string') : []);

/** The per-minute count and recent alert ids, shared by every cockpit window through this origin's storage; memory when storage is blocked. */
export function deviceBudgetCell(): BudgetCell {
  let memory: BudgetState | undefined;
  // Once a write fails, this window's own count is the truth: the stored one stopped moving.
  let storageStale = false;
  return {
    read: () => {
      if (storageStale) return memory;
      try {
        const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(BUDGET_KEY) ?? 'null');
        return isBudgetState(parsed) ? { start: parsed.start, count: parsed.count, ids: idsOf(parsed) } : memory;
      } catch {
        return memory;
      }
    },
    write: (value) => {
      memory = value;
      try {
        globalThis.localStorage.setItem(BUDGET_KEY, JSON.stringify(value));
        storageStale = false;
      } catch {
        storageStale = true;
      }
    },
  };
}

/** One window at a time reads and writes the shared count, where the browser has the Web Locks API. */
function deviceExclusive<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? locks.request(LOCK_NAME, work) : work();
}

/** What this device learned the last time each way of showing an alert was tried: true works, false failed. */
export interface DisplayRecord { worker?: boolean; page?: boolean }

/** Set once a display outcome could not be saved; from then on this window trusts what it saw itself. */
let unsavedDisplay: DisplayRecord | undefined;

export function readDisplayRecord(): DisplayRecord {
  if (unsavedDisplay) return { ...unsavedDisplay };
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(DISPLAY_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    const worker = 'worker' in parsed && typeof parsed.worker === 'boolean' ? parsed.worker : undefined;
    const page = 'page' in parsed && typeof parsed.page === 'boolean' ? parsed.page : undefined;
    return { worker, page };
  } catch {
    return {};
  }
}

export function rememberDisplay(path: 'worker' | 'page', works: boolean): void {
  const current = readDisplayRecord();
  if (current[path] === works) return;
  const next = { ...current, [path]: works };
  if (unsavedDisplay) unsavedDisplay = next;
  else {
    try {
      globalThis.localStorage.setItem(DISPLAY_KEY, JSON.stringify(next));
    } catch {
      unsavedDisplay = next;
    }
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(DISPLAY_EVENT));
}

export type DisplayPath = 'worker' | 'page' | 'none';

/** Calls back when another window changes this device's switches. Returns the unsubscribe. */
export function watchNotificationPrefs(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = (event: StorageEvent) => { if (event.key === null || event.key === NOTIFICATION_PREFS_KEY) onChange(); };
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

/** Calls back when a display outcome is recorded in this window or another one. Returns the unsubscribe. */
export function watchNotificationDisplay(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = (event: Event) => {
    if (!(event instanceof StorageEvent) || event.key === null || event.key === DISPLAY_KEY) onChange();
  };
  window.addEventListener('storage', listener);
  window.addEventListener(DISPLAY_EVENT, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(DISPLAY_EVENT, listener);
  };
}

/** Calls back once the cockpit's worker is ready, so a display check made before it registered can run again. */
export function whenWorkerReady(onReady: () => void): void {
  void workers()?.ready.then(onReady, () => undefined);
}

/**
 * How this device can show an alert: through the cockpit's service worker, through the page, or not
 * at all. A path that failed here last time is not counted on, so a worker that refused and a page
 * constructor that threw (Chrome on Android) leave nothing, and settings keep the switches off.
 */
export function displayPathFrom(facts: { supported: boolean; secure: boolean; hasWorker: boolean; record: DisplayRecord }): DisplayPath {
  if (!facts.supported || !facts.secure) return 'none';
  if (facts.hasWorker && facts.record.worker !== false) return 'worker';
  return facts.record.page === false ? 'none' : 'page';
}

export async function notificationDisplayPath(): Promise<DisplayPath> {
  let hasWorker = false;
  try {
    hasWorker = Boolean(await workers()?.getRegistration());
  } catch {
    // No worker to ask; the page path decides.
  }
  return displayPathFrom({
    supported: typeof Notification !== 'undefined',
    secure: globalThis.isSecureContext,
    hasWorker,
    record: readDisplayRecord(),
  });
}

/** Everything the device stores with an alert: its tag and the app icon, nothing about the chat. */
export function alertOptions(tag: string): NotificationOptions {
  return { tag, icon: ICON, data: { tag } };
}

async function showOnDevice(title: string, tag: string, onClick: (tag: string) => void): Promise<boolean> {
  const options = alertOptions(tag);
  try {
    const registration = await workers()?.getRegistration();
    if (registration) {
      await registration.showNotification(title, options);
      rememberDisplay('worker', true);
      return true;
    }
  } catch {
    // Falls back to the page constructor below.
    rememberDisplay('worker', false);
  }
  try {
    const shown = new Notification(title, options);
    shown.addEventListener('click', () => { window.focus(); shown.close(); onClick(tag); });
    rememberDisplay('page', true);
    return true;
  } catch {
    // Chrome on Android refuses page notifications; with no service worker nothing can show.
    rememberDisplay('page', false);
    return false;
  }
}

export interface NotificationNavigation {
  openChat: (chatId: string) => void;
  openPath: (path: string) => void;
}

/** Opens what an alert was about. A conversation opens in the chat list's page; the connection alert opens Status. */
export function openAlertTarget(target: AlertTarget | undefined, navigation: NotificationNavigation): void {
  if (target?.chatId) navigation.openChat(target.chatId);
  else if (target?.path) navigation.openPath(target.path);
}

/** The cockpit's notifier: browser permission, this device's switches and shared budget, and the interface language. */
export function cockpitNotifier(language: () => 'ar' | 'en', navigation: NotificationNavigation) {
  const notifier = createOwnerNotifier({
    permission: notificationPermission,
    show: (title, tag) => showOnDevice(title, tag, onClick),
    prefs: () => readNotificationPrefs(),
    language,
    now: Date.now,
    budget: createAlertBudget(deviceBudgetCell()),
    exclusive: deviceExclusive,
  });
  function onClick(tag: string): void {
    openAlertTarget(notifier.targetFor(tag), navigation);
  }
  // A click on a service-worker notification arrives as a message from the worker; before that,
  // the worker asks whether this window showed the alert, and the answer goes back on its port.
  const onWorkerMessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (!data || typeof data !== 'object' || !('type' in data) || !('tag' in data) || typeof data.tag !== 'string') return;
    if (data.type === NOTIFICATION_HOLDS_MESSAGE) event.ports[0]?.postMessage(notifier.targetFor(data.tag) !== undefined, []);
    else if (data.type === NOTIFICATION_CLICK_MESSAGE) onClick(data.tag);
  };
  workers()?.addEventListener('message', onWorkerMessage);
  return {
    notify: notifier.notify,
    dispose: () => workers()?.removeEventListener('message', onWorkerMessage),
  };
}
