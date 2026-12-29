import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Handshake, Plus } from 'lucide-react';
import {
  AGREEMENT_KINDS,
  MAX_AGREEMENT_CHARS,
  contactAgreementsApi,
  type AgreementKindView,
  type ContactAgreementView,
} from '../api/contact-agreements';
import { useLocale } from '../locale-context';

export type AgreementsPanelState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'loaded'; agreements: ContactAgreementView[] };

const KIND_LABEL: Record<AgreementKindView, [string, string]> = {
  meeting: ['مواعيد ومقابلات', 'Meetings'],
  approval: ['الموافقات', 'Approvals'],
  deadline: ['مواعيد التسليم', 'Deadlines'],
  payment: ['الدفع', 'Payment'],
  contact: ['التواصل', 'Contact'],
  other: ['أخرى', 'Other'],
};

/**
 * #923: what holds for this one contact, written by the owner or team as a rule. Closing keeps the
 * agreement in the history. The agent reads open agreements only when WA_CONTACT_AGREEMENTS is on.
 */
export function ContactAgreementsPanel({ chatId, initialState }: { chatId: string; initialState?: AgreementsPanelState }) {
  const { tr } = useLocale();
  const [state, setState] = useState<AgreementsPanelState>(initialState ?? { kind: 'loading' });
  const [showClosed, setShowClosed] = useState(false);
  const [kind, setKind] = useState<AgreementKindView>('other');
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');

  const retry = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      setState({ kind: 'loaded', agreements: await contactAgreementsApi.listAgreements(chatId, { includeClosed: showClosed }) });
    } catch {
      setState({ kind: 'error' });
    }
  }, [chatId, showClosed]);

  useEffect(() => {
    if (initialState) return undefined;
    const controller = new AbortController();
    const fetchAgreements = async () => {
      try {
        const agreements = await contactAgreementsApi.listAgreements(chatId, { includeClosed: showClosed, signal: controller.signal });
        if (!controller.signal.aborted) setState({ kind: 'loaded', agreements });
      } catch {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      }
    };
    void fetchAgreements();
    return () => controller.abort();
  }, [chatId, showClosed, initialState]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const body = draft.trim();
    if (!body || saving) return;
    setSaving(true);
    setActionError('');
    try {
      const agreement = await contactAgreementsApi.addAgreement(chatId, kind, body);
      setState((prev) => (prev.kind === 'loaded' ? { kind: 'loaded', agreements: [agreement, ...prev.agreements] } : prev));
      setDraft('');
    } catch {
      setActionError(tr('تعذّر حفظ الاتفاق. حاول مرة تانية', 'Could not save the agreement. Try again'));
    } finally {
      setSaving(false);
    }
  };

  const close = async (id: string) => {
    if (saving) return;
    setSaving(true);
    setActionError('');
    try {
      const closed = await contactAgreementsApi.closeAgreement(chatId, id);
      setState((prev) => (prev.kind === 'loaded'
        ? { kind: 'loaded', agreements: showClosed ? prev.agreements.map((item) => (item.id === id ? closed : item)) : prev.agreements.filter((item) => item.id !== id) }
        : prev));
    } catch {
      setActionError(tr('تعذّر إنهاء الاتفاق', 'Could not close the agreement'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="wa-internal-notes-panel" aria-label={tr('اتفاقات مع جهة الاتصال', 'Agreements with this contact')}>
      <div className="wa-internal-notes-head">
        <div className="wa-internal-notes-title">
          <Handshake size={15} aria-hidden="true" />
          <strong>{tr('اتفاقات ثابتة', 'Standing agreements')}</strong>
        </div>
        <label className="wa-internal-notes-privacy">
          <input type="checkbox" checked={showClosed} onChange={(event) => setShowClosed(event.target.checked)} />
          <span>{tr('عرض المنتهية', 'Show closed')}</span>
        </label>
      </div>

      {state.kind === 'loading' && <p className="wa-internal-notes-status">{tr('جارٍ التحميل…', 'Loading…')}</p>}
      {state.kind === 'error' && (
        <div className="wa-internal-notes-status" role="alert">
          <span>{tr('تعذّر تحميل الاتفاقات', 'Could not load agreements')}</span>
          <button type="button" className="wa-internal-notes-btn" onClick={() => void retry()}>{tr('إعادة المحاولة', 'Retry')}</button>
        </div>
      )}

      {state.kind === 'loaded' && (
        <>
          <form className="wa-internal-notes-form" onSubmit={(event) => void add(event)}>
            <select value={kind} onChange={(event) => { const value = AGREEMENT_KINDS.find((item) => item === event.target.value); if (value) setKind(value); }} aria-label={tr('نوع الاتفاق', 'Agreement kind')} disabled={saving}>
              {AGREEMENT_KINDS.map((value) => <option key={value} value={value}>{tr(KIND_LABEL[value][0], KIND_LABEL[value][1])}</option>)}
            </select>
            <textarea
              rows={2}
              value={draft}
              maxLength={MAX_AGREEMENT_CHARS}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={tr('مثلاً: بيوافق على التصميمات يوم الجمعة بس', 'e.g. Approves designs only on Fridays')}
              aria-label={tr('نص الاتفاق', 'Agreement text')}
              disabled={saving}
              dir="auto"
            />
            <button type="submit" className="wa-internal-notes-btn is-primary" disabled={saving || !draft.trim()}>
              <Plus size={14} aria-hidden="true" />
              <span>{tr('إضافة اتفاق', 'Add agreement')}</span>
            </button>
          </form>
          <p className="wa-internal-notes-status">
            {tr('الاتفاقات بتحدد طريقة التعامل مع العميل ده بس، وعمرها ما تسمح بإرسال أو سعر أو تغيير سياسة.', 'Agreements shape how this contact is handled; they never allow a send, a price or a policy change.')}
          </p>
          {actionError && <p className="wa-inline-error" role="alert">{actionError}</p>}
          {state.agreements.length === 0 ? (
            <p className="wa-internal-notes-status">{tr('مفيش اتفاقات لجهة الاتصال دي', 'No agreements for this contact')}</p>
          ) : (
            <ul className="wa-internal-notes-list">
              {state.agreements.map((agreement) => (
                <li key={agreement.id} className="wa-internal-note-row" data-status={agreement.status}>
                  <p className="wa-internal-note-body" dir="auto">
                    <strong>{tr(KIND_LABEL[agreement.kind][0], KIND_LABEL[agreement.kind][1])}: </strong>{agreement.body}
                  </p>
                  {agreement.status === 'open' ? (
                    <button type="button" className="wa-internal-notes-btn" disabled={saving} onClick={() => void close(agreement.id)}>
                      {tr('إنهاء', 'Close')}
                    </button>
                  ) : (
                    <span className="wa-internal-notes-status">{tr('منتهي', 'Closed')}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
