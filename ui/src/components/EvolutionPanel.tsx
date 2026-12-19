import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type {
  FlywheelApplyResult,
  FlywheelAuditView,
  FlywheelConflictView,
  FlywheelGap,
  FlywheelGateView,
  FlywheelLessonView,
  FlywheelOverview,
  FlywheelProposalView,
} from '../api/types';
import { useLocale } from '../locale-context';

type Translate = (ar: string, en: string) => string;

const BULLET_MAX_CHARS = 280;

function gapTitle(gap: FlywheelGap, tr: Translate): string {
  switch (gap.kind) {
    case 'knowledge_near_miss': return tr('أسئلة قريبة من الإجابة', 'Near-miss questions');
    case 'knowledge_empty': return tr('أسئلة من غير تغطية', 'Questions with no coverage');
    case 'judge_failure_class': return tr('أخطاء متكررة في الردود', 'Repeated reply failures');
    case 'router_coverage': return tr('رسائل من غير مسار', 'Messages with no route');
    case 'handoff_rate': return tr('تحويلات لإنسان', 'Human handoffs');
    case 'judge_cost': return tr('تكلفة التحكيم', 'Judge cost');
    case 'lesson_regression': return tr('درس مطبق نتائجه بتسوء', 'Applied lesson regressing');
    case 'lesson_review_due': return tr('درس محتاج مراجعة', 'Lesson review due');
    case 'source_incomplete': return tr('مصدر بيانات ناقص', 'Incomplete data source');
    default: return gap.kind;
  }
}

function proposalStateLabel(state: FlywheelProposalView['state'], tr: Translate): string {
  if (state === 'reviewed') return tr('تمت مراجعته', 'Reviewed');
  if (state === 'rejected') return tr('مرفوض', 'Rejected');
  if (state === 'applied') return tr('اتطبق', 'Applied');
  return tr('بانتظار المراجعة', 'Awaiting review');
}

function mechanismLabel(mechanism: FlywheelLessonView['mechanism'], tr: Translate): string {
  if (mechanism === 'prompt_version') return tr('نسخة برومبت جديدة', 'New prompt version');
  if (mechanism === 'workbook_rule') return tr('قاعدة في دفتر التعلم', 'Learning workbook rule');
  return tr('معرفة البراند', 'Brand knowledge entry');
}

function lessonStateLabel(state: FlywheelLessonView['state'], tr: Translate): string {
  if (state === 'reverted') return tr('اترجع عنه', 'Reverted');
  if (state === 'superseded') return tr('اتستبدل', 'Superseded');
  return tr('شغال', 'Active');
}

function dateLabel(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export interface ApplyInput {
  editedBullet?: string;
  reviewByDays?: number;
  overrideGate?: boolean;
  overrideReason?: string;
  acknowledgeConflicts?: boolean;
}

interface ProposalRowProps {
  proposal: FlywheelProposalView;
  applyEnabled: boolean;
  applyDisabledReason: string;
  busy: boolean;
  onReview: (state: 'reviewed' | 'rejected') => void;
  onApply: (input: ApplyInput) => Promise<FlywheelApplyResult>;
}

export function FlywheelProposalRow({ proposal, applyEnabled, applyDisabledReason, busy, onReview, onApply }: ProposalRowProps) {
  const { tr } = useLocale();
  const [editing, setEditing] = useState(false);
  const [bullet, setBullet] = useState(proposal.bullet);
  const [gate, setGate] = useState<FlywheelGateView | null>(null);
  const [conflicts, setConflicts] = useState<FlywheelConflictView[]>([]);
  const [overrideReason, setOverrideReason] = useState('');
  const [message, setMessage] = useState('');
  const applicable = applyEnabled && (proposal.state === 'proposed' || proposal.state === 'reviewed');

  const submit = async (input: ApplyInput) => {
    setMessage('');
    try {
      const result = await onApply({
        ...(bullet.trim() !== proposal.bullet ? { editedBullet: bullet.trim() } : {}),
        ...input,
      });
      if (result.outcome === 'gate_blocked') {
        setGate(result.gate);
        setMessage(tr('بوابة التقييم وقفت التطبيق. راجع الحالات الفاشلة أو تجاوزها بسبب مكتوب.', 'The evaluation gate blocked this apply. Review the failing cases or override with a written reason.'));
      } else if (result.outcome === 'conflict_unacknowledged') {
        setConflicts(result.conflicts);
        setMessage(tr('الدرس بيتعارض مع إرشادات شغالة. أكد التعارض عشان يتطبق ويستبدل القديم.', 'This lesson conflicts with active guidance. Acknowledge the conflicts to apply and supersede.'));
      } else if (result.outcome === 'manual') {
        setMessage(tr('اتسجلت الموافقة كإجراء يدوي: مفيش سطح تطبيق للمسارات لسه.', 'Approval recorded as a manual action: router proposals have no apply surface yet.'));
        setEditing(false);
      } else {
        setMessage(tr('اتطبق الدرس. تقدر ترجع عنه من قائمة الدروس الشغالة.', 'Lesson applied. You can revert it from the active lessons list.'));
        setEditing(false);
      }
    } catch {
      setMessage(tr('ما قدرناش نطبق الاقتراح. جرّب تاني.', 'The proposal could not be applied. Try again.'));
    }
  };

  return (
    <li className="wa-ps-compaction-list-item">
      <p dir="auto">{proposal.bullet}</p>
      <p className="wa-ps-field-meta">
        {tr('الأثر المتوقع:', 'Expected effect:')} {proposal.expectedEffect}
        {' · '}{tr('المخاطرة:', 'Risk:')} {proposal.risk}
        {' · '}{tr('أدلة:', 'Evidence:')} {proposal.evidenceTurnIds.length} {tr('محادثة', 'turns')}
        {' · '}{proposalStateLabel(proposal.state, tr)}
      </p>
      <div className="wa-ps-compaction-actions">
        <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={busy || proposal.state !== 'proposed'} onClick={() => onReview('reviewed')}>
          {tr('راجعت الاقتراح', 'Mark reviewed')}
        </button>
        <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy || proposal.state !== 'proposed'} onClick={() => onReview('rejected')}>
          {tr('ارفض الاقتراح', 'Reject')}
        </button>
        {applyEnabled ? (
          <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={busy || !applicable} onClick={() => setEditing((current) => !current)}>
            {tr('تطبيق', 'Apply')}
          </button>
        ) : (
          <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled title={applyDisabledReason} aria-describedby={`flywheel-apply-reason-${proposal.id}`}>
            {tr('تطبيق', 'Apply')}
          </button>
        )}
      </div>
      {!applyEnabled && <p id={`flywheel-apply-reason-${proposal.id}`} className="wa-ps-field-meta">{applyDisabledReason}</p>}
      {editing && applicable && (
        <div className="wa-ps-field">
          <label htmlFor={`flywheel-bullet-${proposal.id}`}>{tr('نص الدرس قبل التطبيق', 'Lesson text before applying')}</label>
          <textarea
            id={`flywheel-bullet-${proposal.id}`}
            dir="auto"
            value={bullet}
            maxLength={BULLET_MAX_CHARS}
            rows={3}
            onChange={(event) => setBullet(event.target.value)}
          />
          <p className="wa-ps-field-meta">
            {bullet.length}/{BULLET_MAX_CHARS} · {tr('التطبيق بيعدي على بوابة تقييم قبل ما يتنشر، وبيتسجل في سجل تدقيق.', 'Applying passes an evaluation gate before publishing and is audit-logged.')}
          </p>
          {conflicts.length > 0 && (
            <ul className="wa-ps-compaction-list">
              {conflicts.map((conflict) => (
                <li key={`${conflict.source}-${conflict.text}`}>
                  <span className="wa-ps-field-meta">{conflict.kind === 'same_failure_class' ? tr('درس شغال لنفس الخطأ:', 'Active lesson for the same failure:') : tr('تعارض محتمل:', 'Possible contradiction:')}</span>
                  <span dir="auto"> {conflict.text}</span>
                </li>
              ))}
            </ul>
          )}
          {gate && (
            <div className="wa-ps-field">
              <p className="wa-ps-field-meta">
                {tr('نتيجة البوابة:', 'Gate verdict:')} {gate.outcome} — <span dir="auto">{gate.detail}</span>
                {gate.failingCaseIds.length > 0 && <> · {tr('حالات فاشلة:', 'Failing cases:')} {gate.failingCaseIds.join(', ')}</>}
              </p>
              <label htmlFor={`flywheel-override-${proposal.id}`}>{tr('سبب تجاوز البوابة (بيتسجل)', 'Gate override reason (audit-logged)')}</label>
              <input
                id={`flywheel-override-${proposal.id}`}
                type="text"
                dir="auto"
                value={overrideReason}
                onChange={(event) => setOverrideReason(event.target.value)}
              />
            </div>
          )}
          <div className="wa-ps-compaction-actions">
            <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={busy || bullet.trim().length === 0} onClick={() => { void submit({}); }}>
              {tr('أكد التطبيق', 'Confirm apply')}
            </button>
            {conflicts.length > 0 && (
              <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => { void submit({ acknowledgeConflicts: true }); }}>
                {tr('أكد التعارض وطبق', 'Acknowledge conflicts and apply')}
              </button>
            )}
            {gate && (
              <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy || overrideReason.trim().length < 10} onClick={() => { void submit({ overrideGate: true, overrideReason: overrideReason.trim(), ...(conflicts.length > 0 ? { acknowledgeConflicts: true } : {}) }); }}>
                {tr('تجاوز البوابة وطبق', 'Override gate and apply')}
              </button>
            )}
            <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => setEditing(false)}>
              {tr('إلغاء', 'Cancel')}
            </button>
          </div>
        </div>
      )}
      {message && <output className="wa-ps-feedback-banner">{message}</output>}
    </li>
  );
}

interface LessonRowProps {
  lesson: FlywheelLessonView;
  audit: FlywheelAuditView[];
  busy: boolean;
  /** Render-time clock from the parent (state), keeping render pure. */
  now: number;
  onRevert: () => void;
}

export function FlywheelLessonRow({ lesson, audit, busy, now, onRevert }: LessonRowProps) {
  const { tr } = useLocale();
  const reviewDue = lesson.state === 'active' && now > lesson.reviewBy;
  return (
    <li className="wa-ps-compaction-list-item">
      <p dir="auto">{lesson.bullet}</p>
      <p className="wa-ps-field-meta">
        {mechanismLabel(lesson.mechanism, tr)}
        {' · '}{lessonStateLabel(lesson.state, tr)}
        {' · '}{tr('اتطبق', 'Applied')} {dateLabel(lesson.appliedAt)}
        {' · '}{tr('مراجعة قبل', 'Review by')} {dateLabel(lesson.reviewBy)}
        {' · '}{tr('قبل التطبيق:', 'Baseline:')} {lesson.baseline.failures}/{lesson.baseline.judged} {tr('أخطاء', 'failures')}
        {' · '}{tr('البوابة:', 'Gate:')} {lesson.gate.outcome}{lesson.gate.overridden ? ` (${tr('اتجاوزت', 'overridden')})` : ''}
      </p>
      {lesson.regressionSuspectedAt !== undefined && lesson.state === 'active' && (
        <output className="wa-ps-feedback-banner is-error">
          {tr('معدل الخطأ ساء بعد التطبيق. فكر ترجع عن الدرس ده.', 'The failure rate worsened after this lesson applied. Consider reverting it.')}
        </output>
      )}
      {reviewDue && (
        <output className="wa-ps-feedback-banner">
          {tr('ميعاد مراجعة الدرس عدى: خليه شغال أو ارجع عنه.', 'This lesson passed its review date: keep it or revert it.')}
        </output>
      )}
      {lesson.state === 'active' && (
        <div className="wa-ps-compaction-actions">
          <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={onRevert}>
            {tr('ارجع عن الدرس', 'Revert lesson')}
          </button>
        </div>
      )}
      {audit.length > 0 && (
        <details>
          <summary>{tr('سجل التدقيق', 'Audit trail')}</summary>
          <ul className="wa-ps-compaction-list">
            {audit.map((entry) => (
              <li key={entry.id}>
                <span className="wa-ps-field-meta">{dateLabel(entry.at)} · {entry.action} · {entry.actor} — </span>
                <span dir="auto">{entry.detail}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

/**
 * #458: the Evolution panel. Gaps separated from activity, the proposal
 * queue with owner-gated apply (evaluation gate, conflict acknowledgement,
 * audit-logged override), and applied lessons with one-click revert.
 * Nothing applies itself.
 */
export function EvolutionPanel() {
  const { tr } = useLocale();
  const [overview, setOverview] = useState<FlywheelOverview | null>(null);
  const [now] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const inFlight = useRef(false);

  const load = async () => {
    try {
      const loaded = await api.getFlywheelOverview();
      setOverview(loaded);
      setError(false);
    } catch {
      setError(true);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const loaded = await api.getFlywheelOverview();
        if (!cancelled) setOverview(loaded);
      } catch {
        if (!cancelled) setError(true);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, []);

  const review = async (proposal: FlywheelProposalView, state: 'reviewed' | 'rejected') => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusyId(proposal.id);
    try {
      const updated = await api.reviewFlywheelProposal(proposal.id, state);
      setOverview((current) => current
        ? { ...current, proposals: current.proposals.map((entry) => (entry.id === updated.id ? updated : entry)) }
        : current);
    } catch {
      setError(true);
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
  };

  const apply = async (proposal: FlywheelProposalView, input: ApplyInput): Promise<FlywheelApplyResult> => {
    if (inFlight.current) throw new Error('busy');
    inFlight.current = true;
    setBusyId(proposal.id);
    try {
      const result = await api.applyFlywheelProposal(proposal.id, input);
      if (result.outcome === 'applied' || result.outcome === 'manual') await load();
      return result;
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
  };

  const revert = async (lesson: FlywheelLessonView) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusyId(lesson.id);
    try {
      await api.revertFlywheelLesson(lesson.id);
      await load();
    } catch {
      setError(true);
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
  };

  return (
    <section className="wa-ps-card wa-ps-compaction" aria-labelledby="wa-ps-evolution-title">
      <div className="wa-ps-card-head">
        <div>
          <h2 id="wa-ps-evolution-title">{tr('تطور المساعد', 'Assistant evolution')}</h2>
          <p>{tr('حكم على محادثات حقيقية خلصت، واقتراحات تحسين بانتظار قرارك. مفيش حاجة بتتطبق لوحدها.', 'Verdicts on real finished conversations and improvement proposals awaiting your decision. Nothing applies itself.')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
        {error && <output className="wa-ps-feedback-banner is-error">{tr('ما قدرناش نحمّل بيانات التطور. جرّب تاني.', 'Evolution data could not be loaded. Try again.')}</output>}
        {!overview && !error && <p>{tr('بنحمّل بيانات التطور…', 'Loading evolution data…')}</p>}
        {overview && (
          <>
            <p className="wa-ps-field-meta">
              {tr(`اتحكم على ${overview.verdictCounts.total} محادثة`, `${overview.verdictCounts.total} turns judged`)}
              {' · '}{overview.verdictCounts.byDimension.map((entry) => `${entry.dimension}: ${entry.yes}✓ ${entry.no}✗ ${entry.unknown}?`).join(' · ')}
              {' · '}{tr(`عينة ${Math.round(overview.settings.samplingRate * 100)}٪، حد يومي ${overview.settings.maxJudgeCallsPerDay} مكالمة تحكيم`, `${Math.round(overview.settings.samplingRate * 100)}% sampling, ${overview.settings.maxJudgeCallsPerDay} judge calls/day cap`)}
            </p>
            <h3>{tr('فجوات محتاجة انتباه', 'Gaps needing attention')}</h3>
            {overview.gaps.length === 0
              ? <p>{tr('مفيش فجوات لحد دلوقتي.', 'No gaps yet.')}</p>
              : (
                <ul className="wa-ps-compaction-list">
                  {overview.gaps.map((gap) => (
                    <li key={`${gap.kind}-${gap.detail}`}>
                      <strong>{gapTitle(gap, tr)}</strong>
                      <span dir="auto"> — {gap.detail}</span>
                      <span className="wa-ps-field-meta"> {gap.suggestedAction}</span>
                    </li>
                  ))}
                </ul>
              )}
            <h3>{tr('اقتراحات التحسين', 'Improvement proposals')}</h3>
            {overview.proposals.length === 0
              ? <p>{tr('لسه مفيش اقتراحات. الحكم بيشتغل على المحادثات اللي خلصت.', 'No proposals yet. The judge runs on finished conversations.')}</p>
              : (
                <ul className="wa-ps-compaction-list">
                  {overview.proposals.map((proposal) => (
                    <FlywheelProposalRow
                      key={proposal.id}
                      proposal={proposal}
                      applyEnabled={overview.applyEnabled}
                      applyDisabledReason={overview.applyDisabledReason}
                      busy={busyId === proposal.id}
                      onReview={(state) => { void review(proposal, state); }}
                      onApply={(input) => apply(proposal, input)}
                    />
                  ))}
                </ul>
              )}
            <h3>{tr('دروس مطبقة', 'Applied lessons')}</h3>
            {overview.lessons.length === 0
              ? <p>{tr('لسه مفيش دروس مطبقة. طبّق اقتراح من فوق عشان يبدأ يشتغل.', 'No lessons applied yet. Apply a proposal above to put one to work.')}</p>
              : (
                <ul className="wa-ps-compaction-list">
                  {overview.lessons.map((lesson) => (
                    <FlywheelLessonRow
                      key={lesson.id}
                      lesson={lesson}
                      audit={overview.audit.filter((entry) => entry.proposalId === lesson.proposalId)}
                      busy={busyId === lesson.id}
                      now={now}
                      onRevert={() => { void revert(lesson); }}
                    />
                  ))}
                </ul>
              )}
          </>
        )}
      </div>
    </section>
  );
}
