import { useEffect, useState, type FormEvent } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { deliverablesApi, type DeliverableView } from '../api/deliverables';
import { useLocale } from '../locale-context';

const STATUS_LABELS: Record<DeliverableView['status'], [string, string]> = {
  draft: ['لسه ما اتطلبش', 'Not asked yet'],
  awaiting_client: ['مستني رد العميل', 'Waiting on the client'],
  changes_requested: ['العميل طلب تعديل', 'Changes asked'],
  approved: ['اتعتمد', 'Approved'],
  cancelled: ['اتلغى', 'Cancelled'],
};

type State = { kind: 'loading' } | { kind: 'error' } | { kind: 'loaded'; items: DeliverableView[] };

/**
 * #931: the client's deliverables in the chat. Asking for approval or for a satisfaction score puts
 * the message in the chat as a draft; nothing is sent until the owner sends that draft.
 */
export function DeliverablesPanel({ chatId, initialState }: { chatId: string; initialState?: State }) {
  const { tr } = useLocale();
  const [state, setState] = useState<State>(initialState ?? { kind: 'loading' });
  const [title, setTitle] = useState('');
  const [rounds, setRounds] = useState('2');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  // Client replies change a deliverable on the server, so the open panel reads it again every 30 seconds.
  useEffect(() => {
    if (initialState) return undefined;
    const controller = new AbortController();
    const fetchItems = async () => {
      try {
        const items = await deliverablesApi.list(chatId, controller.signal);
        if (!controller.signal.aborted) setState({ kind: 'loaded', items });
      } catch {
        if (!controller.signal.aborted) setState((prev) => (prev.kind === 'loaded' ? prev : { kind: 'error' }));
      }
    };
    void fetchItems();
    const timer = setInterval(() => { void fetchItems(); }, 30_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [chatId, initialState]);

  const replace = (next: DeliverableView) => setState((prev) => (prev.kind === 'loaded'
    ? { kind: 'loaded', items: prev.items.some((item) => item.id === next.id) ? prev.items.map((item) => (item.id === next.id ? next : item)) : [next, ...prev.items] }
    : prev));

  const run = async (step: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { setMessage(await step()); } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); } finally { setBusy(false); }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    const included = Number(rounds);
    if (!title.trim() || !Number.isInteger(included) || included < 0) return;
    void run(async () => {
      replace(await deliverablesApi.create(chatId, title.trim(), included));
      setTitle('');
      return '';
    });
  };
  const drafted = tr('الرسالة جاهزة كمسودة في المحادثة، ابعتها لما تكون جاهز', 'The message is ready as a draft in the chat; send it when you are ready');

  return (
    <section className="wa-internal-notes-panel" aria-label={tr('موافقات العميل', 'Client approvals')}>
      <div className="wa-internal-notes-head">
        <div className="wa-internal-notes-title">
          <ClipboardCheck size={15} aria-hidden="true" />
          <strong>{tr('موافقات العميل', 'Client approvals')}</strong>
        </div>
      </div>
      {state.kind === 'loading' && <p className="wa-internal-notes-status">{tr('جارٍ التحميل…', 'Loading…')}</p>}
      {state.kind === 'error' && <p className="wa-internal-notes-status" role="alert">{tr('تعذّر تحميل الموافقات', 'Could not load approvals')}</p>}
      {state.kind === 'loaded' && <>
        <form className="wa-internal-notes-form" onSubmit={add}>
          <input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} placeholder={tr('اسم الشغل المطلوب اعتماده', 'What needs approval')} aria-label={tr('اسم الشغل', 'Deliverable title')} disabled={busy} />
          <label>{tr('جولات تعديل في الاتفاق', 'Change rounds included')}
            <input type="number" min={0} max={20} value={rounds} onChange={(event) => setRounds(event.target.value)} disabled={busy} />
          </label>
          <button type="submit" className="wa-internal-notes-btn" disabled={busy || !title.trim()}>{tr('أضف', 'Add')}</button>
        </form>
        {message && <output className="wa-internal-notes-status">{message}</output>}
        {state.items.length === 0
          ? <p className="wa-internal-notes-status">{tr('مفيش شغل مستني موافقة.', 'Nothing waiting for approval.')}</p>
          : <ul className="wa-internal-notes-list">{state.items.map((item, _index, items) => {
            // A reply is read against the one open request, and a score against the one open question.
            // A request whose draft was dropped never reached the client, so it can be asked again.
            const requestWaiting = items.some((other) => other.requestOut);
            const questionOut = items.some((other) => other.ratingAsked);
            const [ar, en] = STATUS_LABELS[item.status];
            const open = item.status !== 'approved' && item.status !== 'cancelled';
            return <li key={item.id}>
              <strong dir="auto">{item.title}</strong> · {tr(ar, en)}
              <div>{tr(`جولة ${item.round}، تعديلات ${item.changeRounds} من ${item.includedRounds}`, `Round ${item.round}, changes ${item.changeRounds} of ${item.includedRounds}`)}
                {item.satisfaction !== undefined && <> · {tr(`التقييم ${item.satisfaction} من 10`, `Rated ${item.satisfaction} of 10`)}</>}</div>
              {item.ratingAsked && <div>{tr('سؤال التقييم اتبعت، مستني الرد', 'Rating question sent, waiting for the answer')}</div>}
              {item.changes.length > 0 && <ol>{item.changes.map((entry) => <li key={entry.changeRound} dir="auto">{entry.note}</li>)}</ol>}
              {open && !requestWaiting && <button type="button" className="wa-internal-notes-btn" disabled={busy} onClick={() => void run(async () => { replace(await deliverablesApi.requestApproval(item.id)); return drafted; })}>{tr('اطلب الموافقة', 'Ask for approval')}</button>}
              {item.status === 'approved' && item.satisfaction === undefined && !questionOut && <button type="button" className="wa-internal-notes-btn" disabled={busy} onClick={() => void run(async () => { await deliverablesApi.requestSatisfaction(item.id); return drafted; })}>{tr('اسأل عن الرضا', 'Ask for a rating')}</button>}
              {open && <button type="button" className="wa-internal-notes-btn" disabled={busy} onClick={() => void run(async () => { replace(await deliverablesApi.cancel(item.id)); return ''; })}>{tr('إلغاء', 'Cancel')}</button>}
            </li>;
          })}</ul>}
      </>}
    </section>
  );
}
