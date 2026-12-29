import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { META_FLOW_LIMITS } from '../../../src/domain/meta-flow';
import { flowsApi } from '../api/flows';
import {
  draftFlowSendPayload,
  flowReceiptStatus,
  selectableFlows,
  type FlowListItem,
} from '../lib/flow-composer';
import { useLocale } from '../locale-context';

type ComposerStatus = 'editing' | 'invalid' | 'sending' | 'sent' | 'rejected' | 'pending';

interface FlowComposerProps {
  chatId: string;
  available: boolean;
  unavailableReason?: string;
}

export function FlowComposer({ chatId, available, unavailableReason }: FlowComposerProps) {
  const { tr } = useLocale();
  const fieldId = useId();
  const [flows, setFlows] = useState<FlowListItem[]>([]);
  const [flowId, setFlowId] = useState('');
  const [body, setBody] = useState('');
  const [cta, setCta] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [status, setStatus] = useState<ComposerStatus>('editing');
  const locked = useRef(false);

  const sendable = selectableFlows(flows);

  useEffect(() => {
    if (!available) return undefined;
    let active = true;
    const load = async () => {
      try {
        const res = await flowsApi.listFlows();
        if (!active) return;
        setFlows(res.flows);
        const first = selectableFlows(res.flows)[0];
        if (first) setFlowId((current) => current || first.flowId);
      } catch {
        if (active) setLoadError(tr('تعذر تحميل النماذج', 'Unable to load flows'));
      }
    };
    void load();
    return () => { active = false; };
  }, [available, tr]);

  if (!available) {
    return (
      <details className="wa-interactive-composer">
        <summary>{tr('إرسال نموذج واتساب (غير متاح)', 'Send WhatsApp Flow (unavailable)')}</summary>
        <output>
          {unavailableReason ?? tr(
            'نماذج واتساب تتطلب Meta Cloud API وتفعيل META_FLOWS_ENABLED=1.',
            'WhatsApp Flows require Meta Cloud API and META_FLOWS_ENABLED=1.',
          )}
        </output>
      </details>
    );
  }

  async function sync() {
    setSyncing(true);
    setLoadError('');
    try {
      const res = await flowsApi.syncFlows();
      setFlows(res.flows);
      const first = selectableFlows(res.flows)[0];
      if (first && !selectableFlows(res.flows).some((f) => f.flowId === flowId)) {
        setFlowId(first.flowId);
      }
    } catch {
      setLoadError(tr('تعذر مزامنة النماذج من ميتا', 'Failed to sync flows from Meta'));
    } finally {
      setSyncing(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    const draft = draftFlowSendPayload(flowId, body, cta);
    if (!draft.ok) {
      setStatus('invalid');
      return;
    }
    locked.current = true;
    setStatus('sending');
    try {
      const receipt = await flowsApi.sendFlow(chatId, draft.value, crypto.randomUUID());
      const next = flowReceiptStatus(receipt.state);
      setStatus(next);
      if (next === 'sent') {
        setBody('');
        setCta('');
      }
      if (next !== 'pending') locked.current = false;
    } catch {
      setStatus('pending');
    }
  }

  const statusText = {
    editing: '',
    invalid: tr('اختر نموذجًا منشورًا صالحًا واكتب نص الرسالة وعنوان الزر', 'Pick a published valid flow and enter a message body and CTA label'),
    sending: tr('جاري الإرسال', 'Sending'),
    sent: tr('واتساب قبل النموذج', 'WhatsApp accepted the flow'),
    rejected: tr('الإرسال ما تمّش. راجع المسودة قبل محاولة جديدة', 'The flow was not sent. Review your draft before retrying'),
    pending: tr('الإرسال مش مؤكد. راجع المحادثة قبل إعادة الإرسال', 'Delivery is unconfirmed. Check the conversation before sending again'),
  }[status];

  return (
    <details className="wa-interactive-composer">
      <summary>{tr('إرسال نموذج واتساب', 'Send a WhatsApp Flow')}</summary>
      <div className="wa-interactive-actions">
        <button type="button" onClick={() => void sync()} disabled={syncing}>
          {syncing ? tr('جاري المزامنة...', 'Syncing...') : tr('مزامنة النماذج', 'Sync flows')}
        </button>
      </div>
      {loadError && <p role="alert">{loadError}</p>}
      <form onSubmit={(event) => void submit(event)}>
        <fieldset disabled={status === 'sending' || status === 'pending' || sendable.length === 0}>
          <legend>{tr('نموذج منشور من ميتا', 'Published Meta flow')}</legend>
          <label htmlFor={`${fieldId}-flow`}>{tr('النموذج', 'Flow')}</label>
          <select id={`${fieldId}-flow`} value={flowId} onChange={(e) => { setFlowId(e.target.value); setStatus('editing'); }}>
            {sendable.length === 0 && <option value="">{tr('لا توجد نماذج منشورة صالحة', 'No published valid flows')}</option>}
            {flows.map((flow) => (
              <option key={flow.flowId} value={flow.flowId} disabled={!flow.sendable}>
                {flow.name} ({flow.structureValid ? flow.status : 'invalid'})
              </option>
            ))}
          </select>
          <label htmlFor={`${fieldId}-body`}>{tr('نص الرسالة', 'Prompt text')}</label>
          <input id={`${fieldId}-body`} required dir="auto" value={body} maxLength={META_FLOW_LIMITS.bodyMax} onChange={(e) => setBody(e.target.value)} />
          <label htmlFor={`${fieldId}-cta`}>{tr('عنوان الزر', 'CTA label')}</label>
          <input id={`${fieldId}-cta`} required dir="auto" value={cta} maxLength={META_FLOW_LIMITS.ctaMax} onChange={(e) => setCta(e.target.value)} />
          <div className="wa-interactive-actions">
            <button type="submit">{tr('إرسال النموذج', 'Send flow')}</button>
          </div>
        </fieldset>
      </form>
      {statusText && <p role={status === 'invalid' || status === 'pending' ? 'alert' : 'status'}>{statusText}</p>}
    </details>
  );
}
