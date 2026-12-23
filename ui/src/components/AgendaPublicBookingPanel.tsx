import type { Dispatch, SetStateAction } from 'react';
import {
  agendaApi,
  type AgendaScheduleDto,
  type AgendaPublicBookingDto,
  type AgendaPublicPageDto,
  type AgendaPublicWaitlistDto,
} from '../api/agenda';
import { useLocale } from '../locale-context';
import {
  AgendaDeliveryBadge,
} from './AgendaIntegrationPanels';

export interface AgendaPublicBookingPanelProps {
  schedule: AgendaScheduleDto;
  publicPages: AgendaPublicPageDto[];
  publicBookings: AgendaPublicBookingDto[];
  publicWaitlist: AgendaPublicWaitlistDto[];
  pageForm: AgendaPageForm;
  setPageForm: Dispatch<SetStateAction<AgendaPageForm>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  describeError: (err: unknown) => string;
  refresh: () => Promise<void>;
}

export interface AgendaPageForm { slug: string; title: string; description: string; enabled: boolean }

/** The public booking page section: pages, bookings made through them and the public waitlist. */
export function AgendaPublicBookingPanel({ schedule, publicPages, publicBookings, publicWaitlist, pageForm, setPageForm, setError, setNotice, describeError, refresh }: AgendaPublicBookingPanelProps) {
  const { tr } = useLocale();
  return (
    <section className="wa-agenda-panel" aria-label={tr('صفحة الحجز العامة', 'Public booking page')}>
      <h3>{tr('صفحة الحجز العامة', 'Public booking page')}</h3>
      <p className="wa-agent-hint">
        {tr('رابط عام يحجز منه الزوار بأنفسهم من نفس المواعيد المتحقق منها. الصفحة متوقفة حتى تفعّلها.',
          'A public link where visitors book themselves from the same verified slots. The page stays off until you enable it.')}
      </p>
      {publicPages.length === 0 && <p className="wa-agent-hint">{tr('لا توجد صفحات عامة بعد.', 'No public pages yet.')}</p>}
      {publicPages.map(page => (
        <div key={page.slug} className="wa-agenda-row">
          <span>
            <a href={page.path} target="_blank" rel="noreferrer" dir="ltr">{page.path}</a>
            {' · '}{page.title} · {page.serviceId} · {page.providerId} ·{' '}
            {page.enabled ? tr('مفعّلة', 'Live') : tr('متوقفة', 'Off')}
          </span>
          <span className="wa-agenda-row-actions">
            <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.savePublicPage({
              slug: page.slug, serviceId: page.serviceId, providerId: page.providerId,
              title: page.title, description: page.description, enabled: !page.enabled,
            }).then(() => refresh()).catch(err => setError(describeError(err)))}>
              {page.enabled ? tr('إيقاف', 'Turn off') : tr('تفعيل', 'Turn on')}
            </button>
            <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.removePublicPage(page.slug)
              .then(() => refresh()).catch(err => setError(describeError(err)))}>
              {tr('حذف', 'Remove')}
            </button>
          </span>
        </div>
      ))}
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          void agendaApi.savePublicPage({
            slug: pageForm.slug.trim().toLowerCase(), serviceId: schedule.serviceId,
            providerId: schedule.providerId, title: pageForm.title.trim(),
            description: pageForm.description.trim(), enabled: pageForm.enabled,
          }).then(() => {
            setPageForm({ slug: '', title: '', description: '', enabled: false });
            return refresh();
          }).catch(err => setError(describeError(err)));
        }}
      >
        <label>
          {tr('الرابط (slug)', 'Slug')}
          <input value={pageForm.slug} dir="ltr" placeholder="consult" required
            onChange={event => setPageForm({ ...pageForm, slug: event.target.value })} />
        </label>
        <label>
          {tr('عنوان الصفحة', 'Page title')}
          <input value={pageForm.title} required maxLength={120}
            onChange={event => setPageForm({ ...pageForm, title: event.target.value })} />
        </label>
        <label>
          {tr('وصف (اختياري)', 'Description (optional)')}
          <input value={pageForm.description} maxLength={500}
            onChange={event => setPageForm({ ...pageForm, description: event.target.value })} />
        </label>
        <label className="wa-agenda-check">
          <input type="checkbox" checked={pageForm.enabled}
            onChange={event => setPageForm({ ...pageForm, enabled: event.target.checked })} />
          {tr('تفعيل الصفحة فورًا للخدمة المحددة', 'Publish immediately for the selected service')}
        </label>
        <button type="submit" className="wa-primary-button">{tr('حفظ الصفحة', 'Save page')}</button>
      </form>
      <h3>{tr('حجوزات الزوار', 'Visitor bookings')}</h3>
      {publicBookings.length === 0 && <p className="wa-agent-hint">{tr('لا حجوزات من الصفحة العامة بعد.', 'No public bookings yet.')}</p>}
      <h3>{tr('قائمة انتظار الزوار', 'Visitor waitlist')}</h3>
      <p className="wa-agent-hint">
        {tr('زوار انضموا من الصفحة العامة عند عدم توفّر مواعيد؛ تصلهم العروض عبر واتساب برابط تأكيد موقّع.',
          'Visitors who joined from the public page when no slot was free; offers reach them over WhatsApp with a signed claim link.')}
      </p>
      {publicWaitlist.filter(entry => entry.status === 'waiting' || entry.status === 'offered').length === 0 &&
        <p className="wa-agent-hint">{tr('لا زوار في الانتظار.', 'No visitors waiting.')}</p>}
      {publicWaitlist.filter(entry => entry.status === 'waiting' || entry.status === 'offered').map(entry => (
        <div key={entry.entryId} className="wa-agenda-row">
          <span>
            {entry.name} · <span dir="ltr">{entry.phone ?? entry.email ?? ''}</span> · {entry.status}
            {entry.offerStartMs !== null && <> · {new Date(entry.offerStartMs).toLocaleString()}</>}
            {entry.offersMissed > 0 && <> · {tr(`عروض فائتة: ${entry.offersMissed}`, `missed offers: ${entry.offersMissed}`)}</>}
            {' '}<AgendaDeliveryBadge state={entry.deliveryState} route={entry.deliveryRoute} holdReason={entry.holdReason} />
          </span>
          <label>
            {tr('الأولوية', 'Urgency')}
            <select value={entry.urgency} disabled={entry.status !== 'waiting'}
              onChange={event => void agendaApi.setPublicWaitlistUrgency(entry.entryId, Number(event.target.value))
                .then(() => refresh()).catch(err => setError(describeError(err)))}>
              {[0, 1, 2, 3].map(tier => <option key={tier} value={tier}>{tier}</option>)}
            </select>
          </label>
          <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.removePublicWaitlist(entry.entryId)
            .then(() => {
              setNotice(tr('أُزيل الزائر من قائمة الانتظار.', 'Visitor removed from the waitlist.'));
              return refresh();
            }).catch(err => setError(describeError(err)))}>
            {tr('إزالة', 'Remove')}
          </button>
          <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.revokePublicWaitlistToken(entry.entryId)
            .then(() => {
              setNotice(tr('أُلغي رابط قائمة الانتظار.', 'Waitlist link revoked.'));
              return refresh();
            }).catch(err => setError(describeError(err)))}>
            {tr('إلغاء الرابط', 'Revoke link')}
          </button>
        </div>
      ))}
      {publicBookings.map(booking => (
        <div key={booking.appointmentId} className="wa-agenda-row">
          <span>
            {booking.name} · <span dir="ltr">{booking.phone ?? booking.email ?? ''}</span> ·{' '}
            {new Date(booking.startMs).toLocaleString()} · {booking.status}
            {booking.meetingUrl && (
              <> · <a href={booking.meetingUrl} target="_blank" rel="noreferrer">{tr('رابط الاجتماع', 'Join link')}</a></>
            )}
          </span>
          <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.revokePublicToken(booking.appointmentId)
            .then(() => {
              setNotice(tr('أُلغي رابط إدارة الحجز.', 'Manage link revoked.'));
              return refresh();
            }).catch(err => setError(describeError(err)))}>
            {tr('إلغاء رابط الإدارة', 'Revoke manage link')}
          </button>
        </div>
      ))}
    </section>
  );
}
