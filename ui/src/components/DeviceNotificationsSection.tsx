import { useEffect, useState } from 'react';
import { useLocale } from '../locale-context';
import { NOTIFICATION_KINDS, readNotificationPrefs, saveNotificationPrefs, type NotificationKind, type NotificationPrefs } from '../pwa/notifications';
import { notificationDisplayPath, notificationPermission, requestNotificationPermission, watchNotificationDisplay, watchNotificationPrefs, whenWorkerReady, type DisplayPath } from '../pwa/notifications-browser';

/**
 * #1058: this device's notification switches. Each kind is off until the owner turns it on, and
 * turning the first one on is the only place the browser is asked for permission.
 */
export function DeviceNotificationsSection() {
  const { tr } = useLocale();
  const [prefs, setPrefs] = useState<NotificationPrefs>(() => readNotificationPrefs());
  const [permission, setPermission] = useState(() => notificationPermission());
  const [saveFailed, setSaveFailed] = useState(false);
  const [display, setDisplay] = useState<DisplayPath | 'checking'>('checking');
  // Checked again once permission changes, once the worker is ready, and whenever a display outcome is recorded.
  useEffect(() => {
    if (permission === 'unsupported') return undefined;
    let live = true;
    const check = async () => {
      const path = await notificationDisplayPath();
      if (live) setDisplay(path);
    };
    void check();
    whenWorkerReady(() => void check());
    // A display that fails while settings are open turns the switches off at once.
    const unwatch = watchNotificationDisplay(() => void check());
    return () => { live = false; unwatch(); };
  }, [permission]);
  // Another cockpit window can change these switches; show what is stored.
  useEffect(() => watchNotificationPrefs(() => setPrefs(readNotificationPrefs())), []);
  const labels: Record<NotificationKind, { title: string; help: string }> = {
    drafts: { title: tr('ردود مستنية موافقتك', 'Replies waiting for approval'), help: tr('لما المساعد يجهّز رد ومستني توافق عليه', 'When the assistant prepares a reply for you to approve') },
    calls: { title: tr('مكالمات فائتة', 'Missed calls'), help: tr('لما مكالمة في محادثة فردية تخلص من غير رد', 'When a call in a direct chat ends unanswered') },
    handoffs: { title: tr('محادثات محتاجاك', 'Conversations that need you'), help: tr('لما المساعد يقف ويسيب الرد ليك', 'When the assistant stands down and leaves the reply to you') },
    connection: { title: tr('انقطاع واتساب', 'WhatsApp disconnected'), help: tr('لما الاتصال بواتساب يقع أو يسكت', 'When the WhatsApp connection drops or goes silent') },
  };

  const toggle = async (kind: NotificationKind, on: boolean) => {
    let current = permission;
    if (on && current === 'default') {
      current = await requestNotificationPermission();
      setPermission(current);
    }
    if (on && current !== 'granted') return;
    // Read the stored switches again: another switch may have been turned on while the browser asked.
    const next = { ...readNotificationPrefs(), [kind]: on };
    if (!saveNotificationPrefs(next)) {
      setSaveFailed(true);
      setPrefs(readNotificationPrefs());
      return;
    }
    setSaveFailed(false);
    setPrefs(next);
  };

  const refused = permission === 'denied' || permission === 'unsupported';
  // Permission alone is not enough: with no way to show an alert here, the switches stay off.
  const unavailable = !refused && display === 'none';
  const blocked = refused || unavailable;
  return (
    <section className="wa-ps-general-section" aria-labelledby="wa-general-notifications">
      <div className="wa-ps-section-intro">
        <h2 id="wa-general-notifications">{tr('إشعارات الجهاز ده', 'Notifications on this device')}</h2>
        <p>{tr('بتظهر وانت فاتح لوحة التحكم، حتى لو في الخلفية. مفيهاش نص رسايل العملاء ولا أرقامهم.', 'Shown while the cockpit is open, in the background too. They never include customer messages or numbers.')}</p>
      </div>
      {unavailable && <output className="wa-ps-general-copy">{tr('الجهاز ده مش قادر يعرض إشعارات لوحة التحكم دلوقتي. افتحها كتطبيق متثبت أو من رابط HTTPS.', 'This device cannot show cockpit notifications right now. Open the cockpit as the installed app or over HTTPS.')}</output>}
      {refused && <output className="wa-ps-general-copy">{permission === 'unsupported'
        ? tr('المتصفح ده مش بيدعم الإشعارات.', 'This browser does not support notifications.')
        : tr('الإشعارات مقفولة للموقع ده من إعدادات المتصفح. افتحها من هناك الأول.', 'Notifications are blocked for this site in the browser settings. Allow them there first.')}</output>}
      {saveFailed && <output className="wa-ps-general-copy" role="alert">{tr('مقدرناش نحفظ الاختيار ده على الجهاز. جرّب تاني، أو اتأكد إن المتصفح مسموح له يحفظ بيانات الموقع.', 'This choice could not be saved on this device. Try again, or check that the browser may store data for this site.')}</output>}
      {NOTIFICATION_KINDS.map((kind) => (
        <label key={kind} className="wa-ps-switch-row" htmlFor={`wa-notify-${kind}`} aria-labelledby={`wa-notify-${kind}-label`}>
          <span><strong id={`wa-notify-${kind}-label`}>{labels[kind].title}</strong><small>{labels[kind].help}</small></span>
          <input id={`wa-notify-${kind}`} type="checkbox" role="switch" disabled={blocked} aria-checked={prefs[kind] && !blocked}
            checked={prefs[kind] && !blocked} onChange={(event) => void toggle(kind, event.target.checked)} />
        </label>
      ))}
    </section>
  );
}
