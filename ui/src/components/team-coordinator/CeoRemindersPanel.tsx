import { useEffect, useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { confirmDialog } from '../confirm';

const URL_BASE = '/api/team-coordinator/v1/executive/reminders';

interface Reminder { id: string; topic: string; message: string; dueAt: number }

function parseReminders(value: unknown): Reminder[] | null {
  if (typeof value !== 'object' || value === null || !('reminders' in value) || !Array.isArray(value.reminders)) return null;
  return value.reminders.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null || !('id' in item) || !('topic' in item) || !('message' in item) || !('dueAt' in item)) return [];
    const { id, topic, message, dueAt } = item;
    return typeof id === 'string' && typeof topic === 'string' && typeof message === 'string' && typeof dueAt === 'number'
      ? [{ id, topic, message, dueAt }] : [];
  });
}

/** Things the CEO asked the assistant to bring up later; each one opens the conversation when due. */
export function CeoRemindersPanel() {
  const { tr, language } = useLocale();
  const [reminders, setReminders] = useState<Reminder[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch(URL_BASE, { credentials: 'include', signal: controller.signal })
      .then(async (res) => { const parsed = res.ok ? parseReminders(await res.json()) : null; if (parsed) setReminders(parsed); else setFailed(true); return undefined; })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  const cancel = async (reminder: Reminder) => {
    if (lock.current) return;
    if (!(await confirmDialog({ title: tr('إلغاء التذكير؟', 'Cancel this reminder?'), description: reminder.topic, confirmLabel: tr('إلغاء التذكير', 'Cancel reminder'), tone: 'danger' })) || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const res = await fetch(`${URL_BASE}/${encodeURIComponent(reminder.id)}/cancel`, { method: 'POST', credentials: 'include' });
      const parsed = res.ok ? parseReminders(await res.json()) : null;
      if (parsed) setReminders(parsed); else setFailed(true);
    } catch { setFailed(true); } finally { lock.current = false; setBusy(false); }
  };

  const format = (ms: number) => new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));

  return (
    <div className="tc-section flex flex-col gap-3">
      <h3 className="text-base font-semibold">{tr('تذكيرات للمدير', 'Reminders for the CEO')} ({reminders?.length ?? '…'})</h3>
      <p className="text-sm text-[var(--wa-text-muted)]">{tr('لما المدير يقول "فكرني" أو يذكر حاجة هيعملها بعدين، المساعد يكلمه هو في ميعادها.', 'When the CEO says "remind me" or mentions something for later, the assistant messages them first when it is due.')}</p>
      {failed && <p role="alert" className="tc-danger text-sm">{tr('تعذر تحميل التذكيرات.', 'Could not load reminders.')}</p>}
      {reminders && reminders.length === 0 && <p className="tc-state">{tr('مفيش تذكيرات جاية.', 'No upcoming reminders.')}</p>}
      {reminders && reminders.length > 0 && (
        <ul className="tc-roster-list">
          {reminders.map((r) => (
            <li key={r.id} className="tc-roster-row">
              <span className="font-medium" dir="auto">{r.topic}</span>
              <span className="text-[var(--wa-text-muted)]"><bdi>{format(r.dueAt)}</bdi></span>
              <button type="button" onClick={() => void cancel(r)} disabled={busy} aria-label={tr('إلغاء التذكير: ', 'Cancel reminder: ') + r.topic} className="tc-danger tc-remove">{tr('إلغاء', 'Cancel')}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
