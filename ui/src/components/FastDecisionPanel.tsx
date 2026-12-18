import { useEffect, useState } from 'react';
import { api, type FastDecisionCardDto } from '../api/client';
import { useLocale } from '../locale-context';

type Translate = (ar: string, en: string) => string;
type LifecycleState = 'off' | 'observing' | 'deciding';

const TASK_LABELS: Record<string, { ar: string; en: string }> = {
  model_route: { ar: 'توجيه النموذج', en: 'Model routing' },
  sentiment_handoff: { ar: 'تحويل العميل المتضايق لإنسان', en: 'Distressed-customer handoff' },
  manipulation_signal: { ar: 'إشارة التلاعب', en: 'Manipulation signal' },
};

function percent(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`;
}

function stateLabel(state: LifecycleState, tr: Translate): string {
  if (state === 'deciding') return tr('بيقرر', 'Deciding');
  if (state === 'observing') return tr('بيراقب (ظل)', 'Observing (shadow)');
  return tr('مقفول', 'Off');
}

interface FastDecisionCardProps {
  card: FastDecisionCardDto;
  busy: boolean;
  onChangeState: (taskId: string, state: LifecycleState, acknowledgeBlockers: boolean) => void;
}

/** #456: one fast-decision task with its evidence and promotion controls. */
export function FastDecisionCard({ card, busy, onChangeState }: FastDecisionCardProps) {
  const { tr } = useLocale();
  const [confirming, setConfirming] = useState<LifecycleState | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const label = TASK_LABELS[card.id];
  const needsAcknowledgement = confirming === 'deciding' && card.blockers.length > 0;

  return (
    <div className="wa-ps-fast-decision" data-task={card.id}>
      <div className="wa-ps-detail-row">
        <span>{label ? tr(label.ar, label.en) : card.id}</span>
        <strong>{stateLabel(card.effectiveState, tr)}</strong>
      </div>
      <p className="wa-ps-field-meta">
        {tr('توافق ٧ أيام', '7-day concordance')} {percent(card.concordance.d7.rate)} ({card.concordance.d7.compared})
        {' · '}{tr('٣٠ يوم', '30-day')} {percent(card.concordance.d30.rate)} ({card.concordance.d30.compared})
        {' · '}{tr('إعادة تشغيل', 'Replay')} {percent(card.concordance.replay.rate)} ({card.concordance.replay.compared})
      </p>
      <p className="wa-ps-field-meta">
        {tr('تغطية ناقصة', 'Coverage loss')} {card.coverage.count30d}
        {' · '}{tr('زمن الاستجابة', 'Latency')} {card.latency.avgMs === null ? '—' : `${Math.round(card.latency.avgMs)}ms`}
        {' · '}{tr('القاطع', 'Breaker')} {card.breaker.state}
      </p>
      {card.blockers.length > 0 && (
        <p className="wa-ps-field-meta" role="note">
          {tr('عوائق الترقية', 'Promotion blockers')}: {card.blockers.join(', ')}
        </p>
      )}
      {confirming === null ? (
        <div className="wa-ps-compaction-actions">
          {card.effectiveState !== 'deciding' && !card.observeOnly && (
            <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={busy} onClick={() => setConfirming('deciding')}>
              {tr('رقّيه ليقرر', 'Promote to deciding')}
            </button>
          )}
          {card.effectiveState !== 'observing' && (
            <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => setConfirming('observing')}>
              {tr('رجّعه للمراقبة', 'Back to observing')}
            </button>
          )}
          {card.effectiveState !== 'off' && (
            <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => setConfirming('off')}>
              {tr('اقفله', 'Turn off')}
            </button>
          )}
        </div>
      ) : (
        <div className="wa-ps-compaction-actions">
          {needsAcknowledgement && (
            <label className="wa-ps-switch-row">
              <span>{tr('أنا شفت العوائق وموافق أكمل', 'I reviewed the blockers and accept them')}</span>
              <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
            </label>
          )}
          <button
            type="button"
            className="wa-ps-button wa-ps-button-primary"
            disabled={busy || (needsAcknowledgement && !acknowledged)}
            onClick={() => { onChangeState(card.id, confirming, acknowledged); setConfirming(null); setAcknowledged(false); }}
          >
            {tr('أكّد التغيير', 'Confirm change')}
          </button>
          <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => { setConfirming(null); setAcknowledged(false); }}>
            {tr('إلغاء', 'Cancel')}
          </button>
        </div>
      )}
    </div>
  );
}

/** #456: Jev fast-decision lifecycle panel (observe → decide, owner-gated). */
export function FastDecisionPanel() {
  const { tr } = useLocale();
  const [cards, setCards] = useState<FastDecisionCardDto[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await api.getFastDecisions();
        if (!cancelled) setCards(data.tasks);
      } catch {
        if (!cancelled) setError(tr('تعذّر تحميل مهام القرار السريع', 'Could not load fast-decision tasks'));
      }
    })();
    return () => { cancelled = true; };
  }, [tr]);

  const changeState = async (taskId: string, state: LifecycleState, acknowledgeBlockers: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const { task } = await api.setFastDecisionState(taskId, { state, confirm: true, acknowledgeBlockers });
      setCards((current) => current?.map((card) => card.id === task.id ? task : card) ?? current);
    } catch {
      setError(tr('التغيير اترفض، راجع العوائق', 'The change was refused; review the blockers'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wa-ps-card" aria-labelledby="wa-ps-fast-decision-title">
      <div className="wa-ps-card-head">
        <div>
          <h2 id="wa-ps-fast-decision-title">{tr('قرارات Jev السريعة', 'Jev fast decisions')}</h2>
          <p>{tr('كل مهمة بتبدأ في وضع المراقبة (ظل) ومبتقررش غير لما ترقّيها بنفسك بعد ما تشوف أدلة التوافق.', 'Each task starts observing (shadow) and decides only after you promote it with the concordance evidence in view.')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
        {error && <p className="wa-ps-error" role="alert">{error}</p>}
        {cards === null && !error && <p className="wa-ps-field-meta">{tr('جارٍ التحميل…', 'Loading…')}</p>}
        {cards?.map((card) => (
          <FastDecisionCard key={card.id} card={card} busy={busy} onChangeState={(taskId, state, ack) => void changeState(taskId, state, ack)} />
        ))}
      </div>
    </section>
  );
}
