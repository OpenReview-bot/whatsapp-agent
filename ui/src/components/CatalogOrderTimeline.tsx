import type { OrderTimelineDto } from '../api/client';
import { useLocale } from '../locale-context';
import { lifecycleStep, ORDER_LIFECYCLE } from './catalog-sync-helpers';

/** One store order's lifecycle steps and event timeline, shown under the order in CatalogSyncPanel. Split out for #270. */
export function CatalogOrderTimeline({ timeline, statusLabel, formatTime }: {
  timeline: OrderTimelineDto;
  statusLabel: (status: string) => string;
  formatTime: (at?: number) => string;
}) {
  const { tr } = useLocale();
  return <div>
    <ol className="cs-steps" aria-label={tr('مراحل الطلب', 'Order stages')}>
      {ORDER_LIFECYCLE.map((step, index) => (
        <li key={step} data-state={lifecycleStep(timeline.order.status) >= index ? 'done' : 'todo'}>{statusLabel(step)}</li>
      ))}
      {(timeline.order.status === 'cancelled' || timeline.order.status === 'refunded') && <li data-state="done">{statusLabel(timeline.order.status)}</li>}
    </ol>
    <ol className="cs-timeline">
      {timeline.entries.map((entry) => (
        <li key={`${entry.kind}-${entry.at}-${entry.eventType ?? ''}-${entry.status ?? ''}`}>
          <bdi>{formatTime(entry.at)}</bdi> · {entry.kind === 'order_created'
            ? tr('أُنشئ الطلب', 'Order created')
            : entry.kind === 'payment_confirmed'
              ? tr('تأكد الدفع', 'Payment confirmed')
              : entry.kind === 'order_updated'
                ? tr('حُدّث الطلب', 'Order updated')
                : <><span dir="ltr">{entry.eventType}</span> · {entry.status}</>}
          {entry.error ? <> · <span dir="auto">{entry.error}</span></> : null}
        </li>
      ))}
    </ol>
  </div>;
}
