import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { FlywheelGap, FlywheelOverview, FlywheelProposalView } from '../api/types';
import { useLocale } from '../locale-context';

type Translate = (ar: string, en: string) => string;

function gapTitle(gap: FlywheelGap, tr: Translate): string {
  switch (gap.kind) {
    case 'knowledge_near_miss': return tr('أسئلة قريبة من الإجابة', 'Near-miss questions');
    case 'knowledge_empty': return tr('أسئلة من غير تغطية', 'Questions with no coverage');
    case 'judge_failure_class': return tr('أخطاء متكررة في الردود', 'Repeated reply failures');
    case 'router_coverage': return tr('رسائل من غير مسار', 'Messages with no route');
    case 'handoff_rate': return tr('تحويلات لإنسان', 'Human handoffs');
    case 'judge_cost': return tr('تكلفة التحكيم', 'Judge cost');
    case 'source_incomplete': return tr('مصدر بيانات ناقص', 'Incomplete data source');
    default: return gap.kind;
  }
}

function proposalStateLabel(state: FlywheelProposalView['state'], tr: Translate): string {
  if (state === 'reviewed') return tr('تمت مراجعته', 'Reviewed');
  if (state === 'rejected') return tr('مرفوض', 'Rejected');
  return tr('بانتظار المراجعة', 'Awaiting review');
}

interface ProposalRowProps {
  proposal: FlywheelProposalView;
  applyDisabledReason: string;
  busy: boolean;
  onReview: (state: 'reviewed' | 'rejected') => void;
}

export function FlywheelProposalRow({ proposal, applyDisabledReason, busy, onReview }: ProposalRowProps) {
  const { tr } = useLocale();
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
        <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled title={applyDisabledReason} aria-describedby={`flywheel-apply-reason-${proposal.id}`}>
          {tr('تطبيق', 'Apply')}
        </button>
      </div>
      <p id={`flywheel-apply-reason-${proposal.id}`} className="wa-ps-field-meta">{applyDisabledReason}</p>
    </li>
  );
}

/**
 * #458 slice 1: the Evolution panel. Gaps separated from activity, and the
 * proposal review queue. Apply is disabled with its slice-2 reason — this
 * panel proves the signal before anyone can act on it.
 */
export function EvolutionPanel() {
  const { tr } = useLocale();
  const [overview, setOverview] = useState<FlywheelOverview | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const loaded = await api.getFlywheelOverview();
        if (!cancelled) setOverview(loaded);
      } catch {
        if (!cancelled) setError(true);
      }
    };
    void load();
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
                      applyDisabledReason={overview.applyDisabledReason}
                      busy={busyId === proposal.id}
                      onReview={(state) => { void review(proposal, state); }}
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
