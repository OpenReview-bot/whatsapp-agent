import { useEffect, useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { ApiError } from '../../api/client';
import { teamRuntimeApi, type FollowUpPage, type TeamLinkErrorCode } from '../../api/team-runtime';
import { confirmDialog } from '../confirm';

const ERROR_TEXT: Record<TeamLinkErrorCode, [string, string]> = {
  FOLLOW_UP_NOT_FOUND: ['المتابعة دي مش موجودة.', 'That follow-up no longer exists.'],
  FOLLOW_UP_NOT_ACTIVE: ['المتابعة دي خلصت، فمينفعش تتربط.', 'That follow-up is finished, so it cannot be linked.'],
  TASK_ALREADY_LINKED: ['المهمة دي مربوطة بمتابعة تانية.', 'This task is already linked to another follow-up.'],
  CHAT_ALREADY_LINKED: ['الشات ده مربوط بمهمة تانية.', 'That chat is already linked to another task.'],
  PROJECT_NOT_FOUND: ['مش عندك صلاحية تدير المشروع ده.', 'You cannot manage this project.'],
  TASK_NOT_FOUND: ['المهمة مش موجودة.', 'The task was not found.'],
  ASSIGNEE_MISMATCH: ['صاحب الشات مش هو المسؤول المسجل عن المهمة.', 'The chat does not belong to the task\'s enrolled assignee.'],
  TEAM_LINK_CONFLICT: ['حصل ربط تاني في نفس اللحظة. حدّث وجرّب تاني.', 'Another link happened at the same time. Refresh and try again.'],
};
const isKnown = (code: string | undefined): code is TeamLinkErrorCode => !!code && code in ERROR_TEXT;

/**
 * #260 slice 4: link an executive WhatsApp follow-up to this project task. Once linked, that
 * chat's follow-up messages wait for the owner's approval of their exact text and send through
 * the team fence; they never fall back to the old direct path.
 */
export function FollowUpTaskLink({ projectId, objectiveId, taskId }: { projectId: string; objectiveId: string; taskId: string }) {
  const { tr } = useLocale();
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const key = `${offset}:${revision}`;
  const [state, setState] = useState<{ key: string; page: FollowUpPage | null; failed: boolean }>({ key: '', page: null, failed: false });
  const current = state.key === key ? state : null;
  const page = current?.page ?? null;
  const failed = current?.failed ?? false;
  const [choice, setChoice] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const c = new AbortController();
    const run = async () => {
      try {
        const value = await teamRuntimeApi.listFollowUps(offset, c.signal);
        if (!c.signal.aborted) setState({ key, page: value, failed: false });
      } catch {
        if (!c.signal.aborted) setState({ key, page: null, failed: true });
      }
    };
    void run();
    return () => c.abort();
  }, [offset, key]);

  const linked = page?.items.find(item => item.teamTask?.taskId === taskId && item.teamTask.projectId === projectId) ?? null;
  const available = page?.items.filter(item => item.teamTask === null) ?? [];
  const describe = (item: { employeeName: string | null; taskSummary: string }) =>
    `${item.employeeName ?? tr('عضو في الفريق', 'Team member')}: ${item.taskSummary.length > 80 ? item.taskSummary.slice(0, 80) + '…' : item.taskSummary}`;

  const act = async (work: (signal: AbortSignal) => Promise<unknown>, done: string) => {
    if (mutation.current) return;
    const c = new AbortController();
    mutation.current = c;
    setSaving(true);
    setMessage(null);
    try {
      await work(c.signal);
      if (c.signal.aborted) return;
      setMessage({ tone: 'ok', text: done });
      setChoice('');
      setRevision(n => n + 1);
    } catch (error) {
      if (c.signal.aborted) return;
      const code = error instanceof ApiError ? error.code : undefined;
      setMessage({ tone: 'error', text: isKnown(code) ? tr(...ERROR_TEXT[code]) : tr('الربط مش متاح دلوقتي.', 'Linking is unavailable right now.') });
    } finally {
      if (mutation.current === c) { mutation.current = null; if (!c.signal.aborted) setSaving(false); }
    }
  };
  const link = async () => {
    if (!choice) return;
    if (!(await confirmDialog({
      title: tr('ربط المتابعة بالمهمة دي؟', 'Link this follow-up to the task?'),
      description: tr('بعد الربط، أي رسالة متابعة للشات ده هتستنى موافقتك على نصها قبل ما تتبعت.', 'Once linked, every follow-up message to that chat waits for your approval of its exact text.'),
      confirmLabel: tr('ربط', 'Link'), tone: 'default',
    }))) return;
    await act(signal => teamRuntimeApi.linkFollowUp(choice, { projectId, objectiveId, taskId }, signal), tr('اتربطت المتابعة بالمهمة.', 'The follow-up is linked to this task.'));
  };
  const unlink = async (threadId: string) => {
    if (!(await confirmDialog({
      title: tr('فك الربط؟', 'Remove the link?'),
      description: tr('المتابعة هترجع تشتغل بالطريقة القديمة من غير موافقات الفريق.', 'The follow-up goes back to the earlier path without team approvals.'),
      confirmLabel: tr('فك الربط', 'Remove link'), tone: 'danger',
    }))) return;
    await act(signal => teamRuntimeApi.unlinkFollowUp(threadId, signal), tr('اتفك الربط.', 'The link was removed.'));
  };

  return <section className="tc-section flex flex-col gap-2" aria-label={tr('ربط متابعة واتساب بالمهمة', 'Link a WhatsApp follow-up to this task')}>
    <h4>{tr('متابعة واتساب للمهمة', 'WhatsApp follow-up for this task')}</h4>
    {message && <p className="tc-state" role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
    {failed ? <p className="tc-state" role="alert">{tr('المتابعات مش متاحة دلوقتي.', 'Follow-ups are unavailable right now.')} <button type="button" onClick={() => setRevision(n => n + 1)}>{tr('إعادة المحاولة', 'Retry')}</button></p>
      : !page ? <output className="tc-state block">{tr('جارٍ التحميل…', 'Loading…')}</output>
      : linked ? <p className="flex flex-wrap items-center gap-2"><span>{tr('مربوطة بـ', 'Linked to')} <bdi>{describe(linked)}</bdi></span><button type="button" className="tc-secondary" disabled={saving} onClick={() => void unlink(linked.id)}>{tr('فك الربط', 'Remove link')}</button></p>
      : available.length === 0 ? <p className="tc-state">{tr('مفيش متابعات نشطة متاحة للربط في الصفحة دي.', 'No active follow-ups available to link on this page.')}</p>
      : <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1">
          <span>{tr('اختار متابعة نشطة', 'Choose an active follow-up')}</span>
          <select value={choice} disabled={saving} onChange={event => setChoice(event.target.value)}>
            <option value="">{tr('اختار…', 'Choose…')}</option>
            {available.map(item => <option key={item.id} value={item.id}>{describe(item)}</option>)}
          </select>
        </label>
        <button type="button" disabled={saving || !choice} onClick={() => void link()}>{tr('ربط', 'Link')}</button>
      </div>}
    {page && (page.nextOffset !== null || offset > 0) && <div className="tc-pagination">
      {offset > 0 && <button type="button" className="tc-secondary" disabled={saving} onClick={() => setOffset(0)}>{tr('أول صفحة', 'First page')}</button>}
      {page.nextOffset !== null && <button type="button" className="tc-secondary" disabled={saving} onClick={() => setOffset(page.nextOffset ?? 0)}>{tr('الصفحة التالية', 'Next page')}</button>}
    </div>}
  </section>;
}
