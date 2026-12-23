import { X } from 'lucide-react';
import type { QuickReplyDto } from '../api/crm';
import { useLocale } from '../locale-context';

export interface QuickRepliesPanelProps {
  loading: boolean;
  failed: boolean;
  /** How many quick replies exist before the composer text filters them. */
  total: number;
  replies: QuickReplyDto[];
  onClose: () => void;
  onInsert: (reply: QuickReplyDto) => void;
}

/** The composer's quick replies list, filtered by what the owner has typed. */
export function QuickRepliesPanel({ loading, failed, total, replies, onClose, onInsert }: QuickRepliesPanelProps) {
  const { tr } = useLocale();
  return (
    <section id="wa-quick-replies" className="wa-quick-replies" aria-label={tr('الردود السريعة', 'Quick replies')}>
      <header className="wa-quick-replies-header">
        <strong>{tr('الردود السريعة', 'Quick replies')}</strong>
        <button type="button" className="wa-icon-button" onClick={onClose} aria-label={tr('إغلاق', 'Close')}><X size={16} /></button>
      </header>
      {loading ? (
        <output>{tr('جارٍ التحميل...', 'Loading...')}</output>
      ) : failed ? (
        <p role="alert">{tr('تعذر تحميل الردود السريعة. أغلق القائمة وافتحها للمحاولة مرة أخرى.', 'Could not load quick replies. Close and reopen to retry.')}</p>
      ) : total === 0 ? (
        <p>{tr('لا توجد ردود سريعة بعد. أضفها من مركز CRM.', 'No quick replies yet. Add them in CRM Hub.')}</p>
      ) : replies.length === 0 ? (
        <p>{tr('لا توجد ردود مطابقة', 'No matching quick replies')}</p>
      ) : replies.map((qr) => (
        <button key={qr.id} type="button" className="wa-quick-reply-item" onClick={() => onInsert(qr)}>
          <span><strong>{qr.title}</strong>{qr.shortcut && <code>{qr.shortcut}</code>}</span>
          <small>{qr.contentText}</small>
        </button>
      ))}
    </section>
  );
}
