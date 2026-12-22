import { useEffect, useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { teamApprovalApi } from '../../api/team-coordinator';
import { teamRuntimeApi, type PendingTeamProposal } from '../../api/team-runtime';
import { DecisionQueue, type PendingApprovalItem } from './DecisionQueue';

/**
 * #260 slice 4: follow-up messages to linked chats, across every project the owner manages,
 * waiting for approval of their exact text. Approving records the decision; the message then
 * leaves through the team fence, which re-checks everything at send time.
 */
export function TeamProposalsPanel() {
  const { tr } = useLocale();
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ revision: number; items: PendingTeamProposal[] | null; failed: boolean }>({ revision: -1, items: null, failed: false });
  const current = state.revision === revision ? state : null;
  const items = current?.items ?? null;
  const failed = current?.failed ?? false;
  const [notice, setNotice] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const c = new AbortController();
    const run = async () => {
      try {
        const value = await teamRuntimeApi.listTeamProposals(c.signal);
        if (!c.signal.aborted) setState({ revision, items: value, failed: false });
      } catch {
        if (!c.signal.aborted) setState({ revision, items: null, failed: true });
      }
    };
    void run();
    return () => c.abort();
  }, [revision]);

  const decide = async (input: Parameters<React.ComponentProps<typeof DecisionQueue>['onDecide']>[0]) => {
    const item = items?.find(candidate => candidate.approvalId === input.approvalId);
    if (!item || mutation.current) return;
    const c = new AbortController();
    mutation.current = c;
    try {
      await teamApprovalApi.decide(item.projectId, { ...input, mutationId: crypto.randomUUID() }, { signal: c.signal });
      if (!c.signal.aborted) { setNotice(true); setRevision(n => n + 1); }
    } finally {
      if (mutation.current === c) mutation.current = null;
    }
  };

  // The page shows nothing until a linked follow-up exists, so owners without linked chats see no new noise.
  if (!failed && items !== null && items.length === 0 && !notice) return null;
  return <section className="tc-section flex flex-col gap-3" aria-label={tr('رسائل الفريق المستنية موافقتك', 'Team messages waiting for your approval')}>
    <div className="tc-executive-toolbar">
      <h3>{tr('رسائل متابعة مربوطة بمهام مستنية موافقتك', 'Linked follow-up messages waiting for your approval')}</h3>
      <button type="button" className="tc-secondary" disabled={items === null && !failed} onClick={() => { setNotice(false); setRevision(n => n + 1); }}>{tr('تحديث', 'Refresh')}</button>
    </div>
    {notice && <output className="block">{tr('اتسجل قرارك. الرسالة بتعدي على فحوصات الإرسال قبل ما تتبعت.', 'Your decision is recorded. The message still passes the send checks before it goes out.')}</output>}
    {failed ? <p className="tc-state" role="alert">{tr('القائمة مش متاحة دلوقتي.', 'The list is unavailable right now.')}</p>
      : items === null ? <output className="tc-state block">{tr('جارٍ التحميل…', 'Loading…')}</output>
      : <DecisionQueue approvals={items.map((item): PendingApprovalItem => ({
        approvalId: item.approvalId, taskId: item.threadId, recipientLabel: item.chatId, proposedText: item.text,
        authorityReason: tr('متابعة مربوطة بمهمة', 'Linked follow-up'), digest: item.digest, expectedRevision: 0, expiresAt: item.expiresAt,
      }))} onDecide={decide}/>}
  </section>;
}
