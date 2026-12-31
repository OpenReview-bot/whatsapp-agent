/**
 * #1058 slice 2: the browser side of the owner's device notifications. It shows an alert through
 * the cockpit's service worker where one is registered, which is the only way Chrome on Android
 * shows a notification from a page, and through the page's Notification constructor otherwise.
 * A click focuses the cockpit and opens the conversation or the connection page the alert is about;
 * that destination stays in the page's memory and is never written into the notification.
 */
import { createAlertBudget, createOwnerNotifier, readNotificationPrefs, type AlertTarget, type BudgetCell } from './notifications';

const BUDGET_KEY = 'wa.cockpit.notifications.budget.v1';
export const NOTIFICATION_CLICK_MESSAGE = 'wa-notification-click';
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

/** The per-minute count, shared by every cockpit window through this origin's storage; memory when storage is blocked. */
function deviceBudgetCell(): BudgetCell {
  let memory: { start: number; count: number } | undefined;
  return {
    read: () => {
      try {
        const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(BUDGET_KEY) ?? 'null');
        if (parsed && typeof parsed === 'object' && 'start' in parsed && 'count' in parsed
          && typeof parsed.start === 'number' && typeof parsed.count === 'number') return { start: parsed.start, count: parsed.count };
        return memory;
      } catch {
        return memory;
      }
    },
    write: (value) => {
      memory = value;
      try { globalThis.localStorage.setItem(BUDGET_KEY, JSON.stringify(value)); } catch { /* memory keeps this window's count */ }
    },
  };
}

async function showOnDevice(title: string, tag: string, onClick: (tag: string) => void): Promise<boolean> {
  const options: NotificationOptions = { tag, icon: ICON, data: { tag } };
  try {
    const registration = await workers()?.getRegistration();
    if (registration) {
      await registration.showNotification(title, options);
      return true;
    }
  } catch {
    // Falls back to the page constructor below.
  }
  try {
    const shown = new Notification(title, options);
    shown.addEventListener('click', () => { window.focus(); shown.close(); onClick(tag); });
    return true;
  } catch {
    // Chrome on Android refuses page notifications; with no service worker nothing can show.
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
  });
  function onClick(tag: string): void {
    openAlertTarget(notifier.targetFor(tag), navigation);
  }
  // A click on a service-worker notification arrives as a message from the worker.
  const onWorkerMessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (data && typeof data === 'object' && 'type' in data && data.type === NOTIFICATION_CLICK_MESSAGE
      && 'tag' in data && typeof data.tag === 'string') onClick(data.tag);
  };
  workers()?.addEventListener('message', onWorkerMessage);
  return {
    notify: notifier.notify,
    dispose: () => workers()?.removeEventListener('message', onWorkerMessage),
  };
}
