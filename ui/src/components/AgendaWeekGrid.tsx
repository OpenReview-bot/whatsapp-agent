import { useMemo, useState } from 'react';
import { Check, Clock3, UserX, Video, X } from 'lucide-react';
import type { AgendaAppointmentDto, AgendaPersonFilterDto, AgendaSlotDto } from '../api/agenda';
import { useLocale } from '../locale-context';
import { dateKeyInZone, dayLabel, shiftDateKey, timeInZone } from './agenda-dates';

/** The agenda week grid: free slots as bookable pills and appointments as draggable chips. Split out of AgendaPage.tsx for #270. */

export interface AgendaWeekGridProps {
  weekStartKey: string;
  timeZone: string;
  slots: AgendaSlotDto[];
  appointments: AgendaAppointmentDto[];
  slotsStatus: string;
  calendarState: 'none' | 'verified' | 'stale';
  /** Effective person filter the slots were read under (#461 remainder). */
  personFilter?: AgendaPersonFilterDto;
  onBookSlot?: (slot: AgendaSlotDto) => void;
  onReschedule?: (appointmentId: string, startMs: number) => void;
  onCancel?: (appointmentId: string) => void;
  onOutcome?: (appointmentId: string, outcome: 'attended' | 'no_show') => void;
}

/**
 * Week grid in the schedule timezone: free slots as bookable pills,
 * appointments as draggable chips (drop on a slot reschedules). Rendering is
 * pure over props so SSR tests cover the grid without the API.
 */
export function AgendaWeekGrid(props: AgendaWeekGridProps) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const [dragId, setDragId] = useState<string | null>(null);
  const days = useMemo(
    () => Array.from({ length: 7 }, (_, i) => shiftDateKey(props.weekStartKey, i)),
    [props.weekStartKey]);
  const slotsByDay = useMemo(() => {
    const map = new Map<string, AgendaSlotDto[]>();
    for (const slot of props.slots) {
      const key = dateKeyInZone(slot.startMs, props.timeZone);
      map.set(key, [...(map.get(key) ?? []), slot]);
    }
    return map;
  }, [props.slots, props.timeZone]);
  const appointmentsByDay = useMemo(() => {
    const map = new Map<string, AgendaAppointmentDto[]>();
    for (const appointment of props.appointments) {
      const key = dateKeyInZone(appointment.startMs, props.timeZone);
      map.set(key, [...(map.get(key) ?? []), appointment]);
    }
    return map;
  }, [props.appointments, props.timeZone]);

  const statusLabel = (appointment: AgendaAppointmentDto): string => {
    // A priced hold waiting on its verified payment reads payment_pending.
    if (appointment.status === 'held' && appointment.payment?.state === 'payment_pending') {
      return tr('بانتظار الدفع', 'Payment pending');
    }
    switch (appointment.status) {
      case 'held': return tr('محجوز مؤقتًا', 'Held');
      case 'confirmed': return tr('مؤكد', 'Confirmed');
      case 'attended': return tr('حضر', 'Attended');
      case 'no_show': return tr('لم يحضر', 'No-show');
      default: return appointment.status;
    }
  };

  return (
    <div className="wa-agenda-grid-wrap">
      {props.slotsStatus === 'sync_stale' && (
        <p className="wa-agenda-banner" role="alert">
          {tr('تعذّر التحقق من التقويم الخارجي — لن تُعرض مواعيد حتى يعود الاتصال، والحجوزات تحتاج تأكيد المالك.',
            'External calendar could not be verified — no slots are offered until it recovers; bookings need owner confirmation.')}
        </p>
      )}
      {props.slotsStatus === 'no_hours_published' && (
        <p className="wa-agenda-banner">
          {tr('لا توجد ساعات عمل منشورة لهذه الخدمة بعد.', 'No working hours are published for this service yet.')}
        </p>
      )}
      <div className="wa-agenda-grid" aria-label={tr('شبكة مواعيد الأسبوع', 'Weekly agenda grid')}>
        {days.map(day => (
          <div key={day} className="wa-agenda-day">
            <div className="wa-agenda-day-head">{dayLabel(day, locale)}</div>
            {(appointmentsByDay.get(day) ?? []).map(appointment => (
              <div
                key={appointment.id}
                className={`wa-agenda-chip is-${appointment.status}`}
                draggable={appointment.status === 'confirmed' || appointment.status === 'held'}
                onDragStart={() => setDragId(appointment.id)}
                onDragEnd={() => setDragId(null)}
              >
                <span className="wa-agenda-chip-time">
                  <Clock3 size={12} /> {timeInZone(appointment.startMs, props.timeZone, locale)}
                </span>
                <span className="wa-agenda-chip-meta">
                  {statusLabel(appointment)} · {appointment.contactId.replace('@s.whatsapp.net', '')}
                  {appointment.syncState !== 'none' && appointment.syncState !== 'synced' &&
                    ` · ${tr('مزامنة معلّقة', 'sync pending')}`}
                  {appointment.meetingState === 'unavailable' &&
                    ` · ${tr('رابط الاجتماع غير متاح', 'meeting link unavailable')}`}
                  {appointment.payment?.state === 'refund_pending' &&
                    ` · ${tr('استرداد معلّق', 'refund pending')}`}
                  {appointment.payment?.state === 'partially_refunded' &&
                    ` · ${tr('استرداد جزئي', 'partially refunded')}`}
                  {appointment.payment?.state === 'balance_overdue' &&
                    ` · ${tr('الباقي متأخر', 'balance overdue')}`}
                </span>
                {appointment.payment?.state === 'payment_pending' && appointment.payment.checkoutUrl && (
                  <a className="wa-agenda-meeting-link" href={appointment.payment.checkoutUrl}
                    target="_blank" rel="noopener noreferrer">
                    {tr('رابط الدفع', 'Payment link')} · {((appointment.payment.depositMinor ?? appointment.payment.amountMinor) / 100).toFixed(2)} {appointment.payment.currency}
                  </a>
                )}
                {(appointment.payment?.state === 'balance_pending' || appointment.payment?.state === 'balance_overdue' ||
                  appointment.payment?.state === 'deposit_paid') && appointment.payment.balanceCheckoutUrl && (
                  <a className="wa-agenda-meeting-link" href={appointment.payment.balanceCheckoutUrl}
                    target="_blank" rel="noopener noreferrer">
                    {tr('رابط الباقي', 'Balance link')} · {(appointment.payment.balanceMinor / 100).toFixed(2)} {appointment.payment.currency}
                  </a>
                )}
                {appointment.meetingState === 'created' && appointment.meetingUrl && (
                  <a className="wa-agenda-meeting-link" href={appointment.meetingUrl}
                    target="_blank" rel="noopener noreferrer">
                    <Video size={12} /> {tr('انضم للاجتماع', 'Join meeting')}
                  </a>
                )}
                <span className="wa-agenda-chip-actions">
                  {appointment.status === 'confirmed' && appointment.startMs <= Date.now() && (
                    <>
                      <button type="button" className="wa-agenda-mini" onClick={() => props.onOutcome?.(appointment.id, 'attended')}>
                        <Check size={12} /> {tr('حضر', 'Attended')}
                      </button>
                      <button type="button" className="wa-agenda-mini" onClick={() => props.onOutcome?.(appointment.id, 'no_show')}>
                        <UserX size={12} /> {tr('لم يحضر', 'No-show')}
                      </button>
                    </>
                  )}
                  {(appointment.status === 'confirmed' || appointment.status === 'held') && (
                    <button type="button" className="wa-agenda-mini" onClick={() => props.onCancel?.(appointment.id)}>
                      <X size={12} /> {tr('إلغاء', 'Cancel')}
                    </button>
                  )}
                </span>
              </div>
            ))}
            {(slotsByDay.get(day) ?? []).map(slot => (
              <button
                key={slot.startMs}
                type="button"
                className="wa-agenda-slot"
                onClick={() => props.onBookSlot?.(slot)}
                onDragOver={event => { if (dragId) event.preventDefault(); }}
                onDrop={event => {
                  event.preventDefault();
                  if (dragId) props.onReschedule?.(dragId, slot.startMs);
                  setDragId(null);
                }}
              >
                {timeInZone(slot.startMs, props.timeZone, locale)}
              </button>
            ))}
            {(slotsByDay.get(day) ?? []).length === 0 && (appointmentsByDay.get(day) ?? []).length === 0 && (
              <span className="wa-agenda-empty">{tr('لا مواعيد', 'No slots')}</span>
            )}
          </div>
        ))}
      </div>
      <p className="wa-agenda-hint">
        {props.calendarState === 'verified'
          ? tr('المواعيد متحقق منها مقابل التقويم الخارجي. اسحب حجزًا إلى موعد آخر لإعادة الجدولة.',
            'Slots are verified against the external calendar. Drag a booking onto another slot to reschedule.')
          : tr('اسحب حجزًا إلى موعد آخر لإعادة الجدولة.', 'Drag a booking onto another slot to reschedule.')}
        {props.personFilter?.enabled &&
          ` ${tr('تصفية حسب الشخص مفعّلة', 'Person filter on')} (${props.personFilter.persons.join(', ')}).`}
      </p>
    </div>
  );
}
