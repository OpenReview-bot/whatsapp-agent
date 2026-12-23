import type { DossierFactRecord } from '../api/types';
import { useLocale } from '../locale-context';
import { provenanceLabel } from './moderator-drawer-labels';

/** #625: one dossier record row — active/stale show text; retracted tombstones never do. */
export function DossierRecordRow({ record, tr }: { record: DossierFactRecord; tr: (arabic: string, english: string) => string }) {
  if (record.status === 'retracted' || record.status === 'superseded') {
    const reason = record.status === 'superseded'
      ? tr('استُبدلت بعد إعادة الاستخراج', 'Superseded after re-extraction')
      : record.retractReason === 'source_deleted'
        ? tr('سُحبت: حُذفت رسالة المصدر', 'Retracted: source message deleted')
        : record.retractReason === 'support_vanished'
          ? tr('سُحبت: لم يعد النص المصحح يدعمها', 'Retracted: corrected text no longer supports it')
          : tr('سُحبت', 'Retracted');
    return (
      <p className="wa-memory-item wa-memory-retracted" key={record.id}>
        <span aria-hidden="true">🚫</span> {reason}
      </p>
    );
  }
  return (
    <p className="wa-memory-item" dir="auto" key={record.id}>
      {record.text}
      <span className="wa-memory-provenance"> · {provenanceLabel(record, tr)}</span>
      {record.status === 'stale' && (
        <span className="wa-memory-stale"> · {tr('قيد إعادة التحقق بعد تعديل/حذف رسالة المصدر', 'Re-verifying after source edit/delete')}</span>
      )}
    </p>
  );
}

/** Shows a suggested reply the way WhatsApp will: one bubble per "|||"-separated part. */
export function ReplyBubbles({ text }: { text: string }) {
  const { tr } = useLocale();
  const parts = text.split('|||').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return <p className="wa-proposed-reply" dir="auto">{text}</p>;
  // A bubble's position plus its text is unique within one reply, even if two bubbles repeat.
  const keyed = parts.map((part, position) => ({ part, key: `${position + 1}:${part}` }));
  return (
    <ol className="wa-proposed-bubbles" aria-label={tr(`${parts.length} رسائل متتالية`, `${parts.length} consecutive messages`)}>
      {keyed.map(({ part, key }) => <li key={key} className="wa-proposed-reply" dir="auto">{part}</li>)}
    </ol>
  );
}
