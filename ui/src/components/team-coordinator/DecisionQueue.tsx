import { useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { confirmDialog } from '../confirm';

export interface PendingApprovalItem {
  approvalId: string;
  taskId: string;
  recipientLabel: string;
  proposedText: string;
  authorityReason: string;
  digest: string;
  expectedRevision: number;
  expiresAt: number;
}

export interface DecisionQueueProps {
  approvals: readonly PendingApprovalItem[];
  onDecide: (input: { approvalId: string; decision: 'approve' | 'reject'; digest: string; expectedRevision: number }) => Promise<void>;
}

export function DecisionQueue({ approvals, onDecide }: DecisionQueueProps) {
  const { language, direction, tr } = useLocale();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const lock=useRef(false);
  const [failed,setFailed]=useState(false);
  async function handle(item: PendingApprovalItem, decision: 'approve' | 'reject') {
    const currentNow = Date.now();
    setNow(currentNow);
    if (lock.current || item.expiresAt<=currentNow) return;
    if(!(await confirmDialog(decision==='approve'?{title:tr('اعتماد هذا النص بالضبط؟','Approve this exact text?'),description:tr('الاعتماد لا يؤكد الإرسال.','Approval does not confirm delivery.'),confirmLabel:tr('اعتماد','Approve'),tone:'default'}:{title:tr('رفض هذا الطلب؟','Reject this request?'),confirmLabel:tr('رفض','Reject'),tone:'danger'}))||lock.current)return;
    lock.current=true;
    setFailed(false);
    setBusyId(item.approvalId);
    try {
      await onDecide({
        approvalId: item.approvalId,
        decision,
        digest: item.digest,
        expectedRevision: item.expectedRevision,
      });
    } catch {setFailed(true);} finally {
      lock.current=false;
      setBusyId(null);
    }
  }

  return (
    <section lang={language} dir={direction} className="flex flex-col gap-3 text-[var(--wa-text)]">
      <h2 className="text-lg font-semibold">{tr('قائمة القرارات المعلقة', 'Pending Decisions')}</h2>
      {failed&&<p role="alert" className="tc-danger">{tr('تعذر تأكيد القرار. حدّث القائمة للتحقق.', 'Could not confirm the decision. Refresh the queue to verify.')}</p>}
      {approvals.length === 0 ? (
        <p className="text-sm text-[var(--wa-text-muted)]">{tr('لا توجد قرارات معلقة.', 'No pending approvals.')}</p>
      ) : (
        <ul className="divide-y divide-[var(--wa-border)]">
          {approvals.map(item => (
            <li key={item.approvalId} className="flex flex-col gap-2 py-3">
              <div className="text-sm font-medium">
                {item.recipientLabel} · <span className="text-xs text-[var(--wa-text-muted)]">{item.authorityReason}</span>
              </div>
              <blockquote dir="auto" className="border-s-2 border-[var(--wa-border)] ps-3 text-sm">{item.proposedText}</blockquote>
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--wa-text-muted)]">
                <span>{tr('ينتهي:', 'Expires:')} {new Date(item.expiresAt).toISOString()}</span>
                <button
                  type="button"
                  disabled={busyId !== null || item.expiresAt<=now}
                  onClick={() => void handle(item, 'approve')}
                  className="min-h-11 rounded-md bg-[var(--wa-green-dark)] px-3 text-sm text-white"
                >
                  {tr('اعتماد', 'Approve')}
                </button>
                <button
                  type="button"
                  disabled={busyId !== null || item.expiresAt<=now}
                  onClick={() => void handle(item, 'reject')}
                  className="min-h-11 rounded-md border border-[var(--wa-border)] px-3 text-sm"
                >
                  {tr('رفض', 'Reject')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
