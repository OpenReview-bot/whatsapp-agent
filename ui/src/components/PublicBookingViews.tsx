import { useMemo, useState } from 'react';
import { CalendarCheck, CalendarClock, Clock3, Video, X } from 'lucide-react';
import type { PublicBookingViewDto, PublicSlotDto, PublicWaitlistViewDto } from '../api/public-booking';
import { useLocale } from '../locale-context';
import { dateKeyInZone, dayLabel, timeInZone } from './agenda-dates';

/** Pure public booking views (#461): slots, confirmation, manage and waitlist status, rendered over props. Split out of PublicBookingPage.tsx for #270. */

function fullLabel(ms: number, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(ms));
}

export function PublicBookingSlotsView(props: {
  timeZone: string;
  slots: PublicSlotDto[];
  selectedStartMs: number | null;
  onSelect: (slot: PublicSlotDto) => void;
}) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const byDay = useMemo(() => {
    const map = new Map<string, PublicSlotDto[]>();
    for (const slot of props.slots) {
      const key = dateKeyInZone(slot.startMs, props.timeZone);
      map.set(key, [...(map.get(key) ?? []), slot]);
    }
    return [...map.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }, [props.slots, props.timeZone]);
  if (byDay.length === 0) {
    return <p className="wa-pub-hint">{tr('لا توجد مواعيد متاحة في هذه الفترة.', 'No available times in this period.')}</p>;
  }
  return (
    <div className="wa-pub-days">
      {byDay.map(([day, slots]) => (
        <fieldset key={day} className="wa-pub-day">
          <legend>{dayLabel(day, locale)}</legend>
          <div className="wa-pub-slot-row">
            {slots.map(slot => (
              <button
                key={slot.startMs}
                type="button"
                className={`wa-pub-slot${props.selectedStartMs === slot.startMs ? ' is-selected' : ''}`}
                aria-pressed={props.selectedStartMs === slot.startMs}
                onClick={() => props.onSelect(slot)}
              >
                {timeInZone(slot.startMs, props.timeZone, locale)}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
    </div>
  );
}

export function PublicBookingConfirmationView(props: { booking: PublicBookingViewDto }) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const { booking } = props;
  return (
    <section className="wa-pub-confirmation" aria-label={tr('تأكيد الحجز', 'Booking confirmation')}>
      <h2><CalendarCheck size={20} /> {tr('تم تأكيد حجزك', 'Your booking is confirmed')}</h2>
      <p className="wa-pub-when">
        <Clock3 size={15} /> {fullLabel(booking.startMs, booking.timeZone, locale)} ({booking.timeZone})
      </p>
      <p>{booking.title} · {booking.name} · <span dir="ltr">{booking.contactMasked}</span></p>
      {booking.meetingUrl && (
        <p>
          <a className="wa-pub-meeting-link" href={booking.meetingUrl} target="_blank" rel="noreferrer">
            <Video size={15} /> {tr('انضم للاجتماع', 'Join meeting')}
          </a>
        </p>
      )}
      <p className="wa-pub-hint">
        {tr('احتفظ برابط إدارة الحجز للإلغاء أو إعادة الجدولة:', 'Keep your manage link to cancel or reschedule:')}{' '}
        <a href={booking.managePath} dir="ltr">{booking.managePath}</a>
      </p>
    </section>
  );
}

export function PublicBookingManageView(props: {
  booking: PublicBookingViewDto;
  slots: PublicSlotDto[];
  onCancel: () => void;
  onReschedule: (slot: PublicSlotDto) => void;
  busy: boolean;
}) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const { booking } = props;
  const [selected, setSelected] = useState<number | null>(null);
  const statusLabel = booking.status === 'confirmed' ? tr('مؤكد', 'Confirmed')
    : booking.status === 'held' ? tr('محجوز مؤقتًا', 'Held')
      : booking.status === 'cancelled' ? tr('ملغي', 'Cancelled') : booking.status;
  return (
    <section className="wa-pub-manage" aria-label={tr('إدارة الحجز', 'Manage booking')}>
      <h2><CalendarClock size={20} /> {booking.title}</h2>
      <p className="wa-pub-when">
        <Clock3 size={15} /> {fullLabel(booking.startMs, booking.timeZone, locale)} ({booking.timeZone}) · {statusLabel}
      </p>
      <p>{booking.name} · <span dir="ltr">{booking.contactMasked}</span></p>
      {booking.meetingUrl && (
        <p>
          <a className="wa-pub-meeting-link" href={booking.meetingUrl} target="_blank" rel="noreferrer">
            <Video size={15} /> {tr('انضم للاجتماع', 'Join meeting')}
          </a>
        </p>
      )}
      {booking.canReschedule && (
        <>
          <h3>{tr('اختر وقتًا جديدًا', 'Pick a new time')}</h3>
          <PublicBookingSlotsView
            timeZone={booking.timeZone}
            slots={props.slots}
            selectedStartMs={selected}
            onSelect={slot => setSelected(slot.startMs)}
          />
          <button
            type="button"
            className="wa-pub-primary"
            disabled={props.busy || selected === null}
            onClick={() => {
              const slot = props.slots.find(s => s.startMs === selected);
              if (slot) props.onReschedule(slot);
            }}
          >
            {tr('إعادة الجدولة', 'Reschedule')}
          </button>
        </>
      )}
      {booking.canCancel && (
        <button type="button" className="wa-pub-danger" disabled={props.busy} onClick={props.onCancel}>
          <X size={15} /> {tr('إلغاء الحجز', 'Cancel booking')}
        </button>
      )}
    </section>
  );
}

export function PublicWaitlistStatusView(props: {
  waitlist: PublicWaitlistViewDto;
  onClaim: () => void;
  onLeave: () => void;
  busy: boolean;
}) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const { waitlist } = props;
  const statusLabel = waitlist.status === 'waiting' ? tr('في قائمة الانتظار', 'On the waitlist')
    : waitlist.status === 'offered' ? tr('توفّر موعد لك', 'A spot opened for you')
      : waitlist.status === 'accepted' ? tr('تم تأكيد حجزك', 'Your booking is confirmed')
        : waitlist.status === 'left' ? tr('غادرت قائمة الانتظار', 'You left the waitlist')
          : waitlist.status === 'expired' ? tr('انتهت فترة الانتظار', 'Your waitlist window ended')
            : waitlist.status;
  return (
    <section className="wa-pub-waitlist" aria-label={tr('قائمة الانتظار', 'Waitlist')}>
      <h2><CalendarClock size={20} /> {waitlist.title}</h2>
      <p className="wa-pub-when">{statusLabel}</p>
      <p>{waitlist.name} · <span dir="ltr">{waitlist.contactMasked}</span></p>
      {waitlist.status === 'waiting' && waitlist.position > 0 && (
        <p className="wa-pub-hint">
          {tr(`ترتيبك في القائمة: ${waitlist.position}. سنرسل لك رسالة واتساب عند توفّر موعد.`,
            `Your place in line: ${waitlist.position}. We will WhatsApp you when a spot opens.`)}
        </p>
      )}
      {waitlist.offer && (
        <>
          <p>
            <Clock3 size={15} /> {fullLabel(waitlist.offer.startMs, waitlist.timeZone, locale)} ({waitlist.timeZone})
          </p>
          <p className="wa-pub-hint">
            {tr('أكّد قبل انتهاء المهلة حتى لا يذهب الموعد لمن بعدك.', 'Confirm before the deadline so the spot does not pass to the next person.')}
          </p>
          <button type="button" className="wa-pub-primary" disabled={props.busy} onClick={props.onClaim}>
            <CalendarCheck size={15} /> {tr('تأكيد هذا الموعد', 'Claim this spot')}
          </button>
        </>
      )}
      {(waitlist.status === 'waiting' || waitlist.status === 'offered') && (
        <button type="button" className="wa-pub-danger" disabled={props.busy} onClick={props.onLeave}>
          <X size={15} /> {tr('مغادرة قائمة الانتظار', 'Leave the waitlist')}
        </button>
      )}
    </section>
  );
}
