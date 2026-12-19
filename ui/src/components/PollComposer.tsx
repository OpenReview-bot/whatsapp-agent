import { useId, useRef, useState, type FormEvent } from 'react';
import { POLL_LIMITS } from '../../../src/domain/poll-message';
import { api } from '../api/client';
import { draftPollPayload, pollReceiptStatus } from '../lib/poll-composer';
import { useLocale } from '../locale-context';

type Status = 'editing' | 'invalid' | 'sending' | 'sent' | 'rejected' | 'pending';

const DURATION_CHOICES = [
  { value: '', ar: 'بدون انتهاء قريب', en: 'No near expiry' },
  { value: String(60 * 60 * 1000), ar: 'ساعة', en: '1 hour' },
  { value: String(6 * 60 * 60 * 1000), ar: '6 ساعات', en: '6 hours' },
  { value: String(24 * 60 * 60 * 1000), ar: 'يوم', en: '1 day' },
  { value: String(7 * 24 * 60 * 60 * 1000), ar: 'أسبوع', en: '1 week' }
] as const;

export function PollComposer({ chatId }: { chatId: string }) {
  const { tr } = useLocale();
  const name = useId();
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [selectableCount, setSelectableCount] = useState(1);
  const [duration, setDuration] = useState('');
  const [status, setStatus] = useState<Status>('editing');
  const locked = useRef(false);
  const filledCount = options.filter((option) => option.trim()).length;
  const selectableChoices = Array.from({ length: Math.max(1, filledCount || options.length) }, (_, index) => index + 1);

  function updateOption(index: number, value: string) {
    const next = options.map((option, position) => (position === index ? value : option));
    setOptions(next);
    const filled = next.filter((option) => option.trim()).length;
    if (filled > 0 && selectableCount > filled) setSelectableCount(filled);
    setStatus('editing');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    const payload = draftPollPayload(question, options, selectableCount, duration ? Number(duration) : undefined);
    if (!payload.ok) {
      setStatus('invalid');
      return;
    }
    locked.current = true;
    setStatus('sending');
    try {
      const receipt = await api.sendPoll(chatId, payload.value, crypto.randomUUID());
      const next = pollReceiptStatus(receipt.state);
      setStatus(next);
      if (next === 'sent') {
        setQuestion('');
        setOptions(['', '']);
        setSelectableCount(1);
        setDuration('');
      }
      if (next !== 'pending') locked.current = false;
    } catch {
      // A dropped or malformed response does not establish that nothing was sent.
      setStatus('pending');
    }
  }

  const statusText = {
    editing: '',
    invalid: tr('راجع السؤال والاختيارات: لازم اختيارين مختلفين على الأقل', 'Check the question and options: at least two distinct options are required'),
    sending: tr('جاري الإرسال', 'Sending'),
    sent: tr('واتساب قبل الاستطلاع', 'WhatsApp accepted the poll'),
    rejected: tr('الإرسال ما تمّش. تقدر تراجع المسودة قبل محاولة جديدة', 'The poll was not sent. Review your draft before starting a new attempt'),
    pending: tr('الإرسال مش مؤكد. راجع المحادثة قبل ما تبعت نفس الاستطلاع تاني', 'Delivery is unconfirmed. Check the conversation before sending the same poll again')
  }[status];

  return (
    <details className="wa-poll-composer">
      <summary>{tr('إرسال استطلاع', 'Send a poll')}</summary>
      <form onSubmit={(event) => void submit(event)}>
        <fieldset disabled={status === 'sending' || status === 'pending'}>
          <legend>{tr('استطلاع واتساب', 'WhatsApp poll')}</legend>
          <label htmlFor={`${name}-question`}>{tr('سؤال الاستطلاع', 'Poll question')}</label>
          <input
            id={`${name}-question`}
            required
            dir="auto"
            value={question}
            maxLength={POLL_LIMITS.questionMax * 2}
            onChange={(event) => { setQuestion(event.target.value); setStatus('editing'); }}
          />
          {options.map((option, index) => {
            const id = `${name}-option-${index + 1}`;
            return (
              <div key={id} className="wa-poll-choice">
                <label htmlFor={id}>{tr(`اختيار ${index + 1}`, `Option ${index + 1}`)}</label>
                <input
                  id={id}
                  dir="auto"
                  maxLength={POLL_LIMITS.optionMax * 2}
                  value={option}
                  onChange={(event) => updateOption(index, event.target.value)}
                />
              </div>
            );
          })}
          <div className="wa-poll-settings">
            <div>
              <label htmlFor={`${name}-selectable`}>{tr('عدد الاختيارات المسموح', 'Choices each voter may pick')}</label>
              <select
                id={`${name}-selectable`}
                value={selectableCount}
                onChange={(event) => { setSelectableCount(Number(event.target.value)); setStatus('editing'); }}
              >
                {selectableChoices.map((count) => (
                  <option key={count} value={count}>{count}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${name}-duration`}>{tr('مدة الاستطلاع', 'Poll duration')}</label>
              <select id={`${name}-duration`} value={duration} onChange={(event) => { setDuration(event.target.value); setStatus('editing'); }}>
                {DURATION_CHOICES.map((choice) => (
                  <option key={choice.value || 'none'} value={choice.value}>{tr(choice.ar, choice.en)}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="wa-poll-actions">
            {options.length < POLL_LIMITS.maxOptions && (
              <button type="button" onClick={() => setOptions([...options, ''])}>{tr('إضافة اختيار', 'Add option')}</button>
            )}
            {options.length > POLL_LIMITS.minOptions && (
              <button type="button" onClick={() => setOptions(options.slice(0, -1))}>{tr('حذف الاختيار الأخير', 'Remove last option')}</button>
            )}
            <button type="submit">{tr('إرسال الاستطلاع', 'Send poll')}</button>
          </div>
        </fieldset>
      </form>
      {statusText && <p role={status === 'invalid' || status === 'pending' ? 'alert' : 'status'}>{statusText}</p>}
    </details>
  );
}
