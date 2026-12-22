import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import {
  TEAM_DRAFT_BRIEF_LIMIT, teamCoordinatorDraftApi, teamCoordinatorRosterApi,
  type TeamConsentedRosterEntry, type TeamCoordinatorDraftArtifact, type TeamCoordinatorDraftResult,
  type TeamDraftAssignments,
} from '../../api/team-coordinator';
import { useLocale } from '../../locale-context';
import styles from './coordinator-draft-composer.module.css';

interface ProjectScope { projectId: string; workspaceId: string }
type Status = TeamCoordinatorDraftResult['status'] | 'idle' | 'loading' | 'unavailable' | 'slot_unavailable';

export function CoordinatorDraftComposer(props: ProjectScope) {
  return <ProjectDraftComposer key={JSON.stringify([props.workspaceId, props.projectId])} {...props} />;
}

function ProjectDraftComposer({ projectId, workspaceId }: ProjectScope) {
  const { language, direction, tr } = useLocale();
  const id = useId();
  const [brief, setBrief] = useState('');
  const [status, setStatus] = useState<Status>('idle');
  const [artifact, setArtifact] = useState<TeamCoordinatorDraftArtifact | null>(null);
  const [assignments, setAssignments] = useState<TeamDraftAssignments | null>(null);
  const [roster, setRoster] = useState<TeamConsentedRosterEntry[]>([]);
  const [assigning, setAssigning] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const requestId = useRef<string | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  function edit(next: string) {
    pending.current?.abort();
    pending.current = null;
    requestId.current = null;
    setStatus('idle');
    setArtifact(null);
    setAssignments(null);
    setBrief(next);
  }

  // #258 slice 11: after a draft lands, load the consented roster and the
  // resolved assignments so unresolved tasks can be assigned honestly.
  async function loadAssignments(requestIdForDraft: string, signal: AbortSignal) {
    try {
      const [resolved, page] = await Promise.all([
        teamCoordinatorRosterApi.assignments(projectId, requestIdForDraft, { signal }),
        teamCoordinatorRosterApi.roster(projectId, { signal }),
      ]);
      if (signal.aborted) return;
      setAssignments(resolved);
      setRoster(page.items);
    } catch {
      // The draft preview still stands on its own; assignment controls
      // simply stay hidden until the roster surface answers.
      if (!signal.aborted) setAssignments(null);
    }
  }

  async function assign(taskKey: string, assigneeId: string | null) {
    const requestIdForDraft = requestId.current;
    if (!requestIdForDraft || assigning) return;
    setAssigning(taskKey);
    try {
      const resolved = await teamCoordinatorRosterApi.assign(
        { projectId, requestId: requestIdForDraft, taskKey, assigneeId });
      setAssignments(resolved);
    } catch {
      setStatus('unavailable');
    } finally {
      setAssigning(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !brief.trim() || brief.length > TEAM_DRAFT_BRIEF_LIMIT) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus('loading');
    setArtifact(null);
    try {
      const idForInput = requestId.current ?? crypto.randomUUID();
      requestId.current = idForInput;
      const result = await teamCoordinatorDraftApi.propose({ projectId, requestId: idForInput, brief },
        { signal: controller.signal, expectedWorkspaceId: workspaceId });
      if (controller.signal.aborted) return;
      setStatus(result.status);
      if (result.status === 'completed') {
        setArtifact(result.artifact);
        void loadAssignments(idForInput, controller.signal);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setStatus(error instanceof ApiError && error.code === 'TEAM_DRAFT_SLOT_UNAVAILABLE' ? 'slot_unavailable' : 'unavailable');
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  const notice = {
    idle: '',
    loading: tr('جارٍ طلب المسودة', 'Requesting draft'),
    completed: tr('المسودة متاحة للمراجعة', 'Draft available for review'),
    pending: tr('طلب المسودة قيد المعالجة', 'Draft request is pending'),
    failed: tr('لم تكتمل المسودة. عدّل الوصف لبدء طلب جديد', 'Draft did not complete. Edit the brief to start a new request'),
    uncertain: tr('نتيجة الطلب غير معروفة. التحقق لا يبدأ طلبًا جديدًا', 'Draft outcome is unknown. Checking does not start another request'),
    unavailable: tr('تعذّر تحميل المسودة الآن', 'Draft unavailable right now'),
    slot_unavailable: tr('إنشاء المسودات غير مهيّأ حاليًا. راجع إعدادات مزوّد النموذج ثم أعد المحاولة', 'Draft generation is not configured. Check the model provider settings, then try again'),
  }[status];

  return (
    <section className={styles.composer} lang={language} dir={direction} aria-labelledby={id}>
      <h2 id={id}>{tr('مسودة هدف', 'Objective draft')}</h2>
      <form onSubmit={event => void submit(event)} aria-busy={status === 'loading'}>
        <label htmlFor={id + '-brief'}>{tr('وصف المشروع', 'Project brief')}</label>
        <p id={id + '-hint'}>{tr('اكتب المطلوب من غير بيانات حساسة. المسودة للمراجعة فقط', 'Describe the work without sensitive details. The draft is for review only')}</p>
        <textarea id={id + '-brief'} aria-describedby={id + '-hint'} rows={5} required dir="auto"
          maxLength={TEAM_DRAFT_BRIEF_LIMIT} value={brief} onChange={event => edit(event.currentTarget.value)} />
        <button type="submit" disabled={status === 'loading' || !brief.trim()}>
          {status === 'idle' ? tr('جهّز مسودة', 'Create draft') : tr('تحقّق من المسودة', 'Check draft')}
        </button>
      </form>
      <output>{notice}</output>
      {artifact && <CoordinatorDraftPreview artifact={artifact} assignments={assignments} roster={roster}
        assigning={assigning} onAssign={(taskKey, assigneeId) => void assign(taskKey, assigneeId)} />}
    </section>
  );
}

export function CoordinatorDraftPreview(props: {
  artifact: TeamCoordinatorDraftArtifact;
  assignments?: TeamDraftAssignments | null;
  roster?: TeamConsentedRosterEntry[];
  assigning?: string | null;
  onAssign?: (taskKey: string, assigneeId: string | null) => void;
}) {
  const { tr } = useLocale();
  const review = props.assignments?.review ?? props.artifact.review;
  const { objective, tasks } = review;
  const roster = props.roster ?? [];
  const nameOf = (memberId: string) => roster.find(entry => entry.memberId === memberId)?.displayName;
  const assignable = roster.filter(entry => entry.assignable && entry.memberId);
  const reasonText = (reason: string) => ({
    model_unresolved: tr('المسودة لم تحدد مسؤولًا', 'The draft named no assignee'),
    no_consented_members: tr('لا يوجد أعضاء وافقوا بعد', 'No members have consented yet'),
    consent_revoked: tr('سُحبت موافقة المسؤول', 'The assignee withdrew consent'),
    consent_unverified: tr('تعذّر التحقق من موافقة المسؤول', 'The assignee consent could not be verified'),
    identity_changed: tr('تغيّرت هوية المسؤول', 'The assignee identity changed'),
    provider_unavailable: tr('خدمة التحقق غير متاحة', 'Consent verification is unavailable'),
    owner_unassigned: tr('ألغيت الإسناد', 'You left this unassigned'),
  } as Record<string, string>)[reason] ?? reason;
  return (
    <div className={styles.preview}>
      <h3>{tr('مسودة غير معتمدة', 'Unconfirmed draft')}</h3>
      <p dir="auto">{objective}</p>
      <ol>
        {tasks.map(task => <li key={task.key}>
          <strong dir="auto">{task.title}</strong>
          {task.assigneeId
            ? <p>{tr('المسؤول', 'Assignee')}: <span dir="auto">{nameOf(task.assigneeId) ?? tr('عضو موافق', 'Consented member')}</span></p>
            : <p>{tr('المسؤول غير محدد', 'Assignee unresolved')} — {reasonText(task.assigneeReason)}</p>}
          {props.onAssign && props.assignments && (
            <DraftAssigneePicker taskKey={task.key} current={task.assigneeId} assignable={assignable}
              busy={props.assigning === task.key} onAssign={props.onAssign} />
          )}
          {task.suggestedCriteria.length > 0
            ? <><p>{tr('معايير مقترحة', 'Suggested criteria')}</p><ul>
              {task.suggestedCriteria.map(criterion => <li key={criterion} dir="auto">{criterion}</li>)}
            </ul></>
            : <p>{tr('لا توجد معايير مقترحة', 'No criteria suggested')}</p>}
        </li>)}
      </ol>
    </div>
  );
}

function DraftAssigneePicker(props: {
  taskKey: string;
  current: string | null;
  assignable: TeamConsentedRosterEntry[];
  busy: boolean;
  onAssign: (taskKey: string, assigneeId: string | null) => void;
}) {
  const { tr } = useLocale();
  const id = useId();
  const [selected, setSelected] = useState(props.current ?? '');
  if (props.assignable.length === 0 && !props.current) {
    return <p>{tr('لا يوجد أعضاء موافقون للإسناد بعد', 'No consented members to assign yet')}</p>;
  }
  return (
    <div className={styles.picker}>
      <label htmlFor={id}>{tr('إسناد إلى عضو موافق', 'Assign to a consented member')}</label>
      <select id={id} value={selected} disabled={props.busy} onChange={event => setSelected(event.currentTarget.value)}>
        <option value="">{tr('بدون إسناد', 'Unassigned')}</option>
        {props.assignable.map(entry => (
          <option key={entry.memberId} value={entry.memberId ?? ''} dir="auto">{entry.displayName}</option>
        ))}
      </select>
      <button type="button" disabled={props.busy || selected === (props.current ?? '')}
        onClick={() => props.onAssign(props.taskKey, selected || null)}>
        {tr('تأكيد الإسناد', 'Confirm assignment')}
      </button>
    </div>
  );
}
