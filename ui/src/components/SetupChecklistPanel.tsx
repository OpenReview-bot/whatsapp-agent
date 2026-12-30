import { useEffect, useState } from 'react';
import { CheckCircle2, CircleDashed, RefreshCw } from 'lucide-react';
import { setupApi, type SetupStateView, type SetupStepView } from '../api/setup';
import { useLocale } from '../locale-context';
import { stepHint, stepTitle } from './setup-labels';

const STATUS_LABELS: Record<SetupStepView['status'], [string, string]> = {
  done: ['تمام', 'Done'], skipped: ['اتأجل', 'Skipped'], todo: ['لسه', 'To do'], attention: ['محتاج مراجعة', 'Needs a look'],
};

/**
 * #927: the setup checklist. Each line is what a probe found just now; nothing is assumed. A step can
 * be set aside and brought back. With onClose it acts as the first-run wizard and can be closed.
 */
export function SetupChecklistPanel({ initialState, onClose }: { initialState?: SetupStateView; onClose?: () => void }) {
  const { tr } = useLocale();
  const [state, setState] = useState<SetupStateView | null>(initialState ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialState) return undefined;
    const controller = new AbortController();
    const fetchState = async () => {
      try {
        const next = await setupApi.state({ signal: controller.signal });
        if (!controller.signal.aborted) setState(next);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void fetchState();
    return () => controller.abort();
  }, [initialState]);

  const run = async (step: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await step();
      setState(await setupApi.state({ checkAi: true }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wa-ps-card" aria-label={tr('خطوات الإعداد', 'Setup checklist')}>
      <div className="wa-ps-card-head">
        <div>
          <h2>{tr('خطوات الإعداد', 'Setup checklist')}</h2>
          <p>{tr('كل خطوة بتتفحص وقت ما تفتح الصفحة. تقدر تأجل أي خطوة وترجعلها بعدين من الإعدادات.',
            'Each step is checked when you open this. You can set any step aside and come back to it from Settings.')}</p>
        </div>
        <button type="button" className="wa-ps-button" disabled={busy} onClick={() => void run(async () => undefined)}>
          <RefreshCw size={16} />{tr('افحص تاني', 'Check again')}
        </button>
      </div>
      {error && <p className="wa-ps-error" role="alert">{error}</p>}
      {state?.retiredModel && <p className="wa-ps-warning" dir="auto">
        {tr(`الموديل "${state.retiredModel.from}" مبقاش متاح، والرد هيستخدم "${state.retiredModel.to}" بداله. غيّره من إعدادات الشخصية.`,
          `The model "${state.retiredModel.from}" is no longer offered, so replies use "${state.retiredModel.to}" instead. Change it in the persona settings.`)}
      </p>}
      {state && <ol className="wa-ps-checklist">{state.steps.map((item) => {
        const [ar, en] = STATUS_LABELS[item.status];
        return <li key={item.id} className={`wa-ps-checklist-item is-${item.status}`}>
          {item.status === 'done' ? <CheckCircle2 size={18} aria-hidden="true" /> : <CircleDashed size={18} aria-hidden="true" />}
          <div className="wa-ps-checklist-body">
            <strong>{stepTitle(item.id, tr)}</strong>
            <span className="wa-ps-checklist-status">{tr(ar, en)}</span>
            <p>{stepHint(item, tr)}</p>
          </div>
          {item.status === 'skipped' && <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => void run(() => setupApi.setSkipped(item.id, false))}>{tr('رجّعها', 'Bring back')}</button>}
          {(item.status === 'todo' || item.status === 'attention') && <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => void run(() => setupApi.setSkipped(item.id, true))}>{tr('أجّلها', 'Skip for now')}</button>}
        </li>;
      })}</ol>}
      {onClose && <button type="button" className="wa-ps-button" disabled={busy} onClick={() => void setupApi.setDismissed(true).then(onClose, onClose)}>
        {state?.complete ? tr('خلصت', 'Done') : tr('اقفل دلوقتي، هكمّل بعدين', 'Close for now, I will finish later')}
      </button>}
    </section>
  );
}
