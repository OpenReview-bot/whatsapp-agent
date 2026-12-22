import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { CalendarCheck, CalendarClock, Clock3, Video, X } from 'lucide-react';
import {
  publicBookingApi, type PublicBookingViewDto, type PublicPageInfoDto, type PublicSlotDto,
} from '../api/public-booking';
import { ApiError } from '../api/client';
import { useLocale } from '../locale-context';

/**
 * Public booking page (#461): visitors pick a verified slot, hold it for
 * ten minutes, then confirm. Pure view components render over props so SSR
 * tests cover them without the API; containers own the fetching. The page
 * never offers a slot the verified calendar path refused — a 503 reads as
 * "temporarily unavailable", never as an empty-but-bookable grid.
 */

const DAY_MS = 86_400_000;

function dateKeyInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function dayLabel(dateKey: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(`${dateKey}T00:00:00Z`));
}

function timeInZone(ms: number, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(ms));
}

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

function describePublicError(err: unknown, tr: (ar: string, en: string) => string): string {
  if (err instanceof ApiError) {
    if (err.status === 503) return tr('الحجز غير متاح مؤقتًا — حاول بعد قليل.', 'Booking is temporarily unavailable — please try again shortly.');
    if (err.status === 429) return tr('محاولات كثيرة — انتظر قليلًا وحاول مجددًا.', 'Too many attempts — wait a moment and try again.');
    if (err.status === 409) return tr('هذا الموعد لم يعد متاحًا. اختر وقتًا آخر.', 'That time is no longer available. Pick another.');
    if (err.status === 404) return tr('صفحة الحجز غير موجودة.', 'This booking page does not exist.');
    if (err.status === 400) return tr('تحقق من البيانات وحاول مجددًا.', 'Check your details and try again.');
  }
  return tr('حدث خطأ — حاول مجددًا.', 'Something went wrong — please try again.');
}

export function PublicBookingPage({ slug }: { slug: string }) {
  const { tr, direction } = useLocale();
  const [page, setPage] = useState<PublicPageInfoDto | null>(null);
  const [slots, setSlots] = useState<PublicSlotDto[]>([]);
  const [selected, setSelected] = useState<PublicSlotDto | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState('');
  const [holdToken, setHoldToken] = useState<string | null>(null);
  const [holdExpiresAtMs, setHoldExpiresAtMs] = useState(0);
  const [confirmed, setConfirmed] = useState<PublicBookingViewDto | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const loadSlots = useCallback(async () => {
    const now = Date.now();
    const result = await publicBookingApi.slots(slug, now, now + 7 * DAY_MS);
    setSlots(result.slots);
  }, [slug]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [{ page: info }] = await Promise.all([publicBookingApi.page(slug), loadSlots()]);
        if (active) setPage(info);
      } catch (err) {
        if (active) setError(describePublicError(err, tr));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [slug, loadSlots, tr]);

  const submitHold = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try {
      const held = await publicBookingApi.hold(slug, {
        startMs: selected.startMs,
        name: name.trim(),
        phone: phone.trim() || undefined,
        email: email.trim() || undefined,
        consent,
        website,
      });
      setHoldToken(held.token);
      setHoldExpiresAtMs(held.expiresAtMs);
    } catch (err) {
      setError(describePublicError(err, tr));
      if (err instanceof ApiError && err.status === 409) {
        setSelected(null);
        void loadSlots().catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  };

  const submitConfirm = async () => {
    if (!holdToken || busy) return;
    setBusy(true);
    setError('');
    try {
      const { booking } = await publicBookingApi.confirm(holdToken);
      setConfirmed(booking);
    } catch (err) {
      setError(describePublicError(err, tr));
      if (err instanceof ApiError && err.status === 409) {
        setHoldToken(null);
        setSelected(null);
        void loadSlots().catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <main className="wa-pub-page" dir={direction}><p>{tr('جارٍ التحميل...', 'Loading...')}</p></main>;
  }
  if (!page) {
    return <main className="wa-pub-page" dir={direction}><p role="alert">{error || tr('صفحة الحجز غير موجودة.', 'This booking page does not exist.')}</p></main>;
  }
  if (confirmed) {
    return <main className="wa-pub-page" dir={direction}><PublicBookingConfirmationView booking={confirmed} /></main>;
  }
  return (
    <main className="wa-pub-page" dir={direction}>
      <header>
        <h1>{page.title}</h1>
        {page.description && <p>{page.description}</p>}
        <p className="wa-pub-hint">
          {page.durationMin} {tr('دقيقة', 'min')} · {page.timeZone}
        </p>
      </header>
      {error && <p className="wa-pub-error" role="alert">{error}</p>}
      {holdToken ? (
        <section aria-label={tr('تأكيد الحجز', 'Confirm booking')}>
          <p>
            {tr('حجزنا لك الموعد مؤقتًا حتى', 'We are holding your time until')}{' '}
            {new Date(holdExpiresAtMs).toLocaleTimeString()} — {tr('أكّد لإتمامه.', 'confirm to complete it.')}
          </p>
          <button type="button" className="wa-pub-primary" disabled={busy} onClick={() => void submitConfirm()}>
            {tr('تأكيد الحجز', 'Confirm booking')}
          </button>
        </section>
      ) : (
        <form onSubmit={event => void submitHold(event)}>
          <h2>{tr('اختر وقتًا', 'Pick a time')}</h2>
          <PublicBookingSlotsView
            timeZone={page.timeZone}
            slots={slots}
            selectedStartMs={selected?.startMs ?? null}
            onSelect={setSelected}
          />
          <label>
            {tr('الاسم', 'Name')}
            <input value={name} onChange={event => setName(event.target.value)} required maxLength={80} autoComplete="name" />
          </label>
          <label>
            {tr('رقم الهاتف', 'Phone')}
            <input value={phone} onChange={event => setPhone(event.target.value)} maxLength={32} autoComplete="tel" dir="ltr" />
          </label>
          <label>
            {tr('البريد الإلكتروني', 'Email')}
            <input value={email} onChange={event => setEmail(event.target.value)} maxLength={254} autoComplete="email" dir="ltr" type="email" />
          </label>
          <label className="wa-pub-honeypot" aria-hidden="true">
            Website
            <input value={website} onChange={event => setWebsite(event.target.value)} tabIndex={-1} autoComplete="off" />
          </label>
          <label className="wa-pub-check">
            <input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} required />
            {tr('أوافق على استخدام بياناتي لإتمام هذا الحجز والتواصل بشأنه.', 'I agree to my details being used to complete this booking and contact me about it.')}
          </label>
          <button type="submit" className="wa-pub-primary" disabled={busy || !selected || !consent}>
            {tr('احجز الموعد', 'Book this time')}
          </button>
        </form>
      )}
    </main>
  );
}

export function PublicBookingManagePage({ token }: { token: string }) {
  const { tr, direction } = useLocale();
  const [booking, setBooking] = useState<PublicBookingViewDto | null>(null);
  const [slots, setSlots] = useState<PublicSlotDto[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [{ booking: view }, slotResult] = await Promise.all([
      publicBookingApi.view(token),
      publicBookingApi.manageSlots(token, Date.now(), Date.now() + 7 * DAY_MS).catch(() => ({ slots: [] as PublicSlotDto[] })),
    ]);
    setBooking(view);
    setSlots(slotResult.slots);
  }, [token]);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        await load();
      } catch (err) {
        if (active) setError(describePublicError(err, tr));
      } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [load, tr]);

  const act = async (run: () => Promise<{ booking: PublicBookingViewDto }>, done: string) => {
    setBusy(true);
    setError('');
    try {
      const { booking: view } = await run();
      setBooking(view);
      setNotice(done);
      await load().catch(() => undefined);
    } catch (err) {
      setError(describePublicError(err, tr));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <main className="wa-pub-page" dir={direction}><p>{tr('جارٍ التحميل...', 'Loading...')}</p></main>;
  if (!booking) {
    return <main className="wa-pub-page" dir={direction}><p role="alert">{error || tr('رابط الإدارة غير صالح.', 'This manage link is not valid.')}</p></main>;
  }
  return (
    <main className="wa-pub-page" dir={direction}>
      {error && <p className="wa-pub-error" role="alert">{error}</p>}
      {notice && <output className="wa-pub-notice">{notice}</output>}
      <PublicBookingManageView
        booking={booking}
        slots={slots}
        busy={busy}
        onCancel={() => void act(() => publicBookingApi.cancel(token), tr('تم إلغاء الحجز.', 'Booking cancelled.'))}
        onReschedule={slot => void act(
          () => publicBookingApi.reschedule(token, slot.startMs), tr('تمت إعادة الجدولة.', 'Booking rescheduled.'))}
      />
    </main>
  );
}
