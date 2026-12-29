import { Clock3 } from 'lucide-react';
import type { ChatSlaSummary } from '../api/types';
import { useLocale } from '../locale-context';

/** The chat header's SLA chip (#899): shown only while a breach, an escalation or an expiry is open. */
export function ChatSlaChip({ sla }: { sla: ChatSlaSummary }) {
  const { tr } = useLocale();
  if (sla.stage === 'ok' || sla.resolvedAt !== undefined) return null;
  return (
    <span
      className={'wa-mode-chip wa-sla-' + (sla.stage === 'expired' ? 'expired' : sla.stage === 'escalated' ? 'escalated' : 'breached')}
      title={tr('حالة SLA: ', 'SLA state: ') + sla.breaches.join(', ')}
      aria-label={tr('حالة SLA: ', 'SLA state: ') + sla.stage}
    >
      <Clock3 size={13} aria-hidden="true" style={{ marginInlineEnd: 4 }} />
      {sla.stage === 'expired'
        ? tr('انتهت مهلة SLA', 'SLA expired')
        : sla.stage === 'escalated'
          ? tr(`تصعيد #${sla.escalationCount}`, `Escalated #${sla.escalationCount}`)
          : tr('تجاوز SLA', 'SLA breach')}
    </span>
  );
}
