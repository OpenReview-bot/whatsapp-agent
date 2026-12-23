import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  publicBookingApi, type PublicBookingViewDto, type PublicPageInfoDto, type PublicSlotDto,
  type PublicWaitlistViewDto,
} from '../api/public-booking';
import { ApiError } from '../api/client';
import { useLocale } from '../locale-context';
import { DAY_MS } from './agenda-dates';
import {
  PublicBookingConfirmationView, PublicBookingManageView, PublicBookingSlotsView, PublicWaitlistStatusView,
} from './PublicBookingViews';

export {
  PublicBookingConfirmationView, PublicBookingManageView, PublicBookingSlotsView, PublicWaitlistStatusView,
} from './PublicBookingViews';

/**
 * Public booking page (#461): visitors pick a verified slot, hold it for
 * ten minutes, then confirm. Pure view components render over props so SSR
 * tests cover them without the API; containers own the fetching. The page
 * never offers a slot the verified calendar path refused — a 503 reads as
 * "temporarily unavailable", never as an empty-but-bookable grid.
 */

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

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localInputValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function PublicBookingPage({ slug }: { slug: string }) {
  const { tr, direction, language } = useLocale();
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
  const [waitlisted, setWaitlisted] = useState<PublicWaitlistViewDto | null>(null);
  const [waitlistToken, setWaitlistToken] = useState<string | null>(null);
  const [waitlistEarliest, setWaitlistEarliest] = useState(() => localInputValue(Date.now()));
  const [waitlistLatest, setWaitlistLatest] = useState(() => localInputValue(Date.now() + 7 * DAY_MS));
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

  const submitWaitlist = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const earliestMs = new Date(waitlistEarliest).getTime();
    const latestMs = new Date(waitlistLatest).getTime();
    if (!Number.isFinite(earliestMs) || !Number.isFinite(latestMs) || latestMs <= earliestMs) {
      setError(tr('تحقق من فترة الانتظار وحاول مجددًا.', 'Check your waitlist window and try again.'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const joined = await publicBookingApi.joinWaitlist(slug, {
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim() || undefined,
        consent,
        website,
        earliestMs,
        latestMs,
        locale: language === 'ar' ? 'ar' : 'en',
      });
      setWaitlisted(joined.waitlist);
      setWaitlistToken(joined.token);
    } catch (err) {
      setError(describePublicError(err, tr));
    } finally {
      setBusy(false);
    }
  };

  const claimWaitlist = async () => {
    if (!waitlistToken || busy) return;
    setBusy(true);
    setError('');
    try {
      const { booking } = await publicBookingApi.claimWaitlist(waitlistToken);
      setConfirmed(booking);
    } catch (err) {
      setError(describePublicError(err, tr));
      const view = await publicBookingApi.waitlistView(waitlistToken).catch(() => null);
      if (view) setWaitlisted(view.waitlist);
    } finally {
      setBusy(false);
    }
  };

  const leaveWaitlist = async () => {
    if (!waitlistToken || busy) return;
    setBusy(true);
    setError('');
    try {
      const { waitlist } = await publicBookingApi.leaveWaitlist(waitlistToken);
      setWaitlisted(waitlist);
    } catch (err) {
      setError(describePublicError(err, tr));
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
  if (waitlisted) {
    return (
      <main className="wa-pub-page" dir={direction}>
        {error && <p className="wa-pub-error" role="alert">{error}</p>}
        <PublicWaitlistStatusView
          waitlist={waitlisted} busy={busy}
          onClaim={() => void claimWaitlist()} onLeave={() => void leaveWaitlist()}
        />
        <p className="wa-pub-hint">
          {tr('احتفظ برابط قائمة الانتظار لمتابعة حالتك أو تأكيد موعد عند توفّره:', 'Keep your waitlist link to follow your place or claim a spot when one opens:')}{' '}
          <a href={waitlisted.waitlistPath} dir="ltr">{waitlisted.waitlistPath}</a>
        </p>
      </main>
    );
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
      ) : slots.length === 0 ? (
        <form onSubmit={event => void submitWaitlist(event)}>
          <h2>{tr('لا توجد مواعيد متاحة حاليًا', 'No times are available right now')}</h2>
          <p className="wa-pub-hint">
            {tr('انضم لقائمة الانتظار وسنرسل لك رسالة واتساب برابط تأكيد عند توفّر موعد في الفترة التي تختارها.',
              'Join the waitlist and we will WhatsApp you a claim link when a spot opens in your window.')}
          </p>
          <label>
            {tr('الاسم', 'Name')}
            <input value={name} onChange={event => setName(event.target.value)} required maxLength={80} autoComplete="name" />
          </label>
          <label>
            {tr('رقم الواتساب', 'WhatsApp number')}
            <input value={phone} onChange={event => setPhone(event.target.value)} required maxLength={32} autoComplete="tel" dir="ltr" />
          </label>
          <label>
            {tr('البريد الإلكتروني (اختياري)', 'Email (optional)')}
            <input value={email} onChange={event => setEmail(event.target.value)} maxLength={254} autoComplete="email" dir="ltr" type="email" />
          </label>
          <label>
            {tr('أقرب موعد مناسب', 'Earliest acceptable time')}
            <input type="datetime-local" value={waitlistEarliest} onChange={event => setWaitlistEarliest(event.target.value)} required />
          </label>
          <label>
            {tr('آخر موعد مناسب', 'Latest acceptable time')}
            <input type="datetime-local" value={waitlistLatest} onChange={event => setWaitlistLatest(event.target.value)} required />
          </label>
          <label className="wa-pub-honeypot" aria-hidden="true">
            Website
            <input value={website} onChange={event => setWebsite(event.target.value)} tabIndex={-1} autoComplete="off" />
          </label>
          <label className="wa-pub-check">
            <input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} required />
            {tr('أوافق على الانضمام لقائمة الانتظار واستلام رسالة واتساب عند توفّر موعد.', 'I agree to join the waitlist and receive a WhatsApp message when a spot opens.')}
          </label>
          <button type="submit" className="wa-pub-primary" disabled={busy || !consent}>
            {tr('انضم لقائمة الانتظار', 'Join the waitlist')}
          </button>
        </form>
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

export function PublicWaitlistPage({ token }: { token: string }) {
  const { tr, direction } = useLocale();
  const [waitlist, setWaitlist] = useState<PublicWaitlistViewDto | null>(null);
  const [confirmed, setConfirmed] = useState<PublicBookingViewDto | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        const { waitlist: view } = await publicBookingApi.waitlistView(token);
        if (active) setWaitlist(view);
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
  }, [token, tr]);

  const claim = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { booking } = await publicBookingApi.claimWaitlist(token);
      setConfirmed(booking);
    } catch (err) {
      setError(describePublicError(err, tr));
      const view = await publicBookingApi.waitlistView(token).catch(() => null);
      if (view) setWaitlist(view.waitlist);
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { waitlist: view } = await publicBookingApi.leaveWaitlist(token);
      setWaitlist(view);
    } catch (err) {
      setError(describePublicError(err, tr));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <main className="wa-pub-page" dir={direction}><p>{tr('جارٍ التحميل...', 'Loading...')}</p></main>;
  if (confirmed) {
    return <main className="wa-pub-page" dir={direction}><PublicBookingConfirmationView booking={confirmed} /></main>;
  }
  if (!waitlist) {
    return <main className="wa-pub-page" dir={direction}><p role="alert">{error || tr('رابط قائمة الانتظار غير صالح.', 'This waitlist link is not valid.')}</p></main>;
  }
  return (
    <main className="wa-pub-page" dir={direction}>
      {error && <p className="wa-pub-error" role="alert">{error}</p>}
      <PublicWaitlistStatusView waitlist={waitlist} busy={busy} onClaim={() => void claim()} onLeave={() => void leave()} />
    </main>
  );
}
