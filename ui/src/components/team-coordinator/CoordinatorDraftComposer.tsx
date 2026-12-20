import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import { TEAM_DRAFT_BRIEF_LIMIT, teamCoordinatorDraftApi, type TeamCoordinatorDraftArtifact, type TeamCoordinatorDraftResult } from '../../api/team-coordinator';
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
  const pending = useRef<AbortController | null>(null);
  const requestId = useRef<string | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  function edit(next: string) {
    pending.current?.abort();
    pending.current = null;
    requestId.current = null;
    setStatus('idle');
    setArtifact(null);
    setBrief(next);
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
      if (result.status === 'completed') setArtifact(result.artifact);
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
      {artifact && <CoordinatorDraftPreview artifact={artifact} />}
    </section>
  );
}

export function CoordinatorDraftPreview({ artifact }: { artifact: TeamCoordinatorDraftArtifact }) {
  const { tr } = useLocale();
  const { objective, tasks } = artifact.review;
  return (
    <div className={styles.preview}>
      <h3>{tr('مسودة غير معتمدة', 'Unconfirmed draft')}</h3>
      <p dir="auto">{objective}</p>
      <ol>
        {tasks.map(task => <li key={task.key}>
          <strong dir="auto">{task.title}</strong>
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
