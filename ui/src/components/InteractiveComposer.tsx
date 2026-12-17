import { useId, useRef, useState, type FormEvent } from 'react';
import { INTERACTIVE_LIMITS } from '../../../src/domain/interactive-message';
import { api } from '../api/client';
import { draftInteractivePayload, interactiveReceiptStatus } from '../lib/interactive-composer';
import { useLocale } from '../locale-context';

type Status = 'editing' | 'invalid' | 'sending' | 'sent' | 'rejected' | 'pending';

export function InteractiveComposer({ chatId }: { chatId: string }) {
  const { tr } = useLocale();
  const name = useId();
  const [kind, setKind] = useState<'buttons' | 'list'>('buttons');
  const [body, setBody] = useState('');
  const [titles, setTitles] = useState(['', '']);
  const [buttonLabel, setButtonLabel] = useState('');
  const [status, setStatus] = useState<Status>('editing');
  const locked = useRef(false);
  const titleLimit = kind === 'buttons' ? INTERACTIVE_LIMITS.buttonTitleMax : INTERACTIVE_LIMITS.rowTitleMax;
  const maxOptions = kind === 'buttons' ? INTERACTIVE_LIMITS.maxButtons : INTERACTIVE_LIMITS.maxRowsTotal;

  function changeKind(next: 'buttons' | 'list') {
    if (next === 'buttons' && titles.length > INTERACTIVE_LIMITS.maxButtons) return;
    setKind(next);
    setStatus('editing');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    const payload = draftInteractivePayload(kind, body, titles, buttonLabel);
    if (!payload.ok) {
      setStatus('invalid');
      return;
    }
    locked.current = true;
    setStatus('sending');
    try {
      const receipt = await api.sendInteractive(chatId, payload.value, crypto.randomUUID());
      const next = interactiveReceiptStatus(receipt.state);
      setStatus(next);
      if (next === 'sent') {
        setBody('');
        setTitles(['', '']);
        setButtonLabel('');
      }
      if (next !== 'pending') locked.current = false;
    } catch {
      // A dropped or malformed response does not establish that nothing was sent.
      setStatus('pending');
    }
  }

  const statusText = {
    editing: '',
    invalid: tr('راجع نص الرسالة، طول الاختيارات وإن عناوينها مختلفة', 'Check the prompt and use distinct option titles. Shorten any titles that exceed the limit'),
    sending: tr('جاري الإرسال', 'Sending'),
    sent: tr('واتساب قبل الرسالة', 'WhatsApp accepted the prompt'),
    rejected: tr('الإرسال ما تمّش. تقدر تراجع المسودة قبل محاولة جديدة', 'The prompt was not sent. Review your draft before starting a new attempt'),
    pending: tr('الإرسال مش مؤكد. راجع المحادثة قبل ما تبعت نفس الرسالة تاني', 'Delivery is unconfirmed. Check the conversation before sending the same prompt again'),
  }[status];

  return (
    <details className="wa-interactive-composer">
      <summary>{tr('إرسال رسالة باختيارات', 'Send a prompt with choices')}</summary>
      <form onSubmit={(event) => void submit(event)}>
        <fieldset disabled={status === 'sending' || status === 'pending'}>
          <legend>{tr('خيارات يختار منها العميل', 'Options for the customer')}</legend>
          <label htmlFor={`${name}-kind`}>{tr('شكل الاختيارات', 'Choice format')}</label>
          <select id={`${name}-kind`} value={kind} onChange={(event) => changeKind(event.target.value === 'list' ? 'list' : 'buttons')}>
            <option value="buttons" disabled={titles.length > INTERACTIVE_LIMITS.maxButtons}>{tr('أزرار', 'Buttons')}</option>
            <option value="list">{tr('قائمة', 'List')}</option>
          </select>
          <label htmlFor={`${name}-body`}>{tr('نص الرسالة', 'Prompt text')}</label>
          <input id={`${name}-body`} required dir="auto" value={body} maxLength={INTERACTIVE_LIMITS.bodyMax * 2} onChange={(event) => setBody(event.target.value)} />
          {kind === 'list' && (
            <>
              <label htmlFor={`${name}-label`}>{tr('عنوان زر القائمة', 'List button label')}</label>
              <input id={`${name}-label`} required dir="auto" value={buttonLabel} maxLength={INTERACTIVE_LIMITS.listButtonLabelMax * 2} onChange={(event) => setButtonLabel(event.target.value)} />
            </>
          )}
          {titles.map((title, index) => {
            const id = `${name}-choice-${index + 1}`;
            return (
              <div key={id} className="wa-interactive-choice">
                <label htmlFor={id}>{tr(`اختيار ${index + 1}`, `Option ${index + 1}`)}</label>
                <input id={id} dir="auto" maxLength={titleLimit * 2} value={title} onChange={(event) => setTitles(titles.map((item, position) => position === index ? event.target.value : item))} />
              </div>
            );
          })}
          <div className="wa-interactive-actions">
            {titles.length < maxOptions && <button type="button" onClick={() => setTitles([...titles, ''])}>{tr('إضافة اختيار', 'Add option')}</button>}
            {titles.length > 1 && <button type="button" onClick={() => setTitles(titles.slice(0, -1))}>{tr('حذف الاختيار الأخير', 'Remove last option')}</button>}
            <button type="submit">{tr('إرسال الاختيارات', 'Send choices')}</button>
          </div>
        </fieldset>
      </form>
      {statusText && <p role={status === 'invalid' || status === 'pending' ? 'alert' : 'status'}>{statusText}</p>}
    </details>
  );
}
