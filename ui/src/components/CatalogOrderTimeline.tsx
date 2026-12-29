import type { OrderTimelineDto } from '../api/client';
import { useState } from 'react';
import { useLocale } from '../locale-context';
import { lifecycleStep, ORDER_LIFECYCLE } from './catalog-sync-helpers';

// #944: the customer's cancellation request and the owner's decision, beside the store's own events.
function cancellationLabel(kind: OrderTimelineDto['entries'][number]['kind'], tr: (ar: string, en: string) => string): string | undefined {
  if (kind === 'cancellation_requested') return tr('العميل طلب إلغاء الطلب', 'Customer asked to cancel');
  if (kind === 'cancellation_approved') return tr('تمت الموافقة على الإلغاء', 'Cancellation approved');
  if (kind === 'cancellation_rejected') return tr('تم رفض الإلغاء', 'Cancellation declined');
  return undefined;
}

/** One store order's lifecycle steps and event timeline, shown under the order in CatalogSyncPanel. Split out for #270. */
export function CatalogOrderTimeline({ timeline, statusLabel, formatTime, loadAddress }: {
  timeline: OrderTimelineDto;
  /** #945: reads the delivery address of an order taken in the chat, on the owner's click. */
  loadAddress?: () => Promise<string>;
  statusLabel: (status: string) => string;
  formatTime: (at?: number) => string;
}) {
  const { tr } = useLocale();
  const [address, setAddress] = useState<string | null>(null);
  const [addressError, setAddressError] = useState(false);
  const showAddress = async () => {
    if (!loadAddress) return;
    setAddressError(false);
    try { setAddress(await loadAddress()); } catch { setAddressError(true); }
  };
  return <div>
    {timeline.order.provider === 'whatsapp' && loadAddress && (address === null
      ? <p><button className="bb-button" type="button" onClick={() => void showAddress()}>{tr('اعرض عنوان التوصيل', 'Show delivery address')}</button>{addressError && <span className="bb-error" role="alert"> {tr('تعذّر تحميل العنوان', 'Could not load the address')}</span>}</p>
      : <p dir="auto"><strong>{tr('عنوان التوصيل', 'Delivery address')}:</strong> {address}</p>)}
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
                : cancellationLabel(entry.kind, tr) ?? <><span dir="ltr">{entry.eventType}</span> · {entry.status}</>}
          {entry.error ? <> · <span dir="auto">{entry.error}</span></> : null}
        </li>
      ))}
    </ol>
  </div>;
}
