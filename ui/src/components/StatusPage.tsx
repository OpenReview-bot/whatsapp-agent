import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CalendarClock, Eye, RefreshCw, Send, Trash2, Users, X } from 'lucide-react';
import { api } from '../api/client';
import type { BroadcastAudienceFilter, StatusPostKind, StatusPostSummary } from '../api/types';
import { ConfirmAction } from './ToolDialog';
import { useLocale } from '../locale-context';
import { isHttpsMediaUrl } from './broadcast-validation';

/**
 * #499: WhatsApp Status page — compose text/image/video posts, schedule
 * them for a contact segment (opt-outs always excluded), watch the 24h
 * visibility countdown, and read delivery/view stats from real receipts.
 */

const STAGE_OPTIONS = ['lead', 'qualified', 'customer'] as const;
const STAGE_LABELS: Record<(typeof STAGE_OPTIONS)[number], { ar: string; en: string }> = {
  lead: { ar: 'عميل محتمل', en: 'Lead' },
  qualified: { ar: 'مؤهل', en: 'Qualified' },
  customer: { ar: 'عميل', en: 'Customer' },
};

/** WhatsApp's text-status font codes 0-5, named for the owner instead of shown as bare numbers. */
function fontLabel(value: number, tr: (ar: string, en: string) => string): string {
  return value === 0 ? tr('الخط الافتراضي', 'Default font') : tr(`نمط ${value + 1}`, `Style ${value + 1}`);
}

function countdown(expiresAt: number | undefined, now: number, tr: (ar: string, en: string) => string): string {
  if (expiresAt === undefined) return tr('غير متاح', 'Unavailable');
  const remaining = expiresAt - now;
  if (remaining <= 0) return tr('انتهت', 'Expired');
  const hours = Math.floor(remaining / 3_600_000);
  const minutes = Math.floor((remaining % 3_600_000) / 60_000);
  return hours > 0
    ? `${hours}${tr('س', 'h')} ${minutes}${tr('د', 'm')}`
    : `${minutes}${tr('د', 'm')}`;
}

export function StatusPage({ onClose }: { onClose: () => void }) {
  const { tr, direction, language } = useLocale();
  const [posts, setPosts] = useState<StatusPostSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<StatusPostSummary | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const lock = useRef(false);

  const [kind, setKind] = useState<StatusPostKind>('text');
  const [text, setText] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [backgroundColor, setBackgroundColor] = useState('#075e54');
  const [font, setFont] = useState(0);
  const [scheduleMode, setScheduleMode] = useState<'now' | 'later'>('now');
  const [scheduleAt, setScheduleAt] = useState('');
  const [query, setQuery] = useState('');
  const [stages, setStages] = useState<string[]>([]);
  const [audienceCount, setAudienceCount] = useState<number | null>(null);
  const [rescheduleAt, setRescheduleAt] = useState<Record<string, string>>({});

  const date = (timestamp?: number) => timestamp === undefined
    ? tr('غير متاح', 'Unavailable')
    : new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp);

  const statusLabel = (value: string) => {
    const labels: Record<string, string> = {
      scheduled: tr('مجدولة', 'Scheduled'),
      posting: tr('جارٍ النشر', 'Posting'),
      posted: tr('منشورة', 'Posted'),
      expired: tr('انتهت', 'Expired'),
      cancelled: tr('ملغاة', 'Cancelled'),
      deleted: tr('محذوفة', 'Deleted'),
      failed: tr('فشلت', 'Failed'),
      uncertain: tr('غير مؤكدة', 'Uncertain'),
    };
    return labels[value] ?? value;
  };

  const kindLabel = (value: string) => {
    const labels: Record<string, string> = {
      text: tr('نص', 'Text'), image: tr('صورة', 'Image'), video: tr('فيديو', 'Video'),
    };
    return labels[value] ?? value;
  };

  const load = useCallback(async () => {
    try {
      const result = await api.listStatusPosts();
      setPosts(result.posts);
      setError('');
    } catch {
      setError(tr('تعذر تحميل منشورات الحالة.', 'Could not load status posts.'));
    } finally {
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    let active = true;
    void api.listStatusPosts().then(
      (result) => { if (active) { setPosts(result.posts); setLoading(false); } return null; },
      () => { if (active) { setError(tr('تعذر تحميل منشورات الحالة.', 'Could not load status posts.')); setLoading(false); } return null; },
    );
    return () => { active = false; };
  }, [tr]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const run = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('حدث خطأ.', 'Something went wrong.'));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const currentFilter = (): BroadcastAudienceFilter => ({
    ...(query.trim() ? { query: query.trim() } : {}),
    ...(stages.length ? { stages } : {}),
    excludeOptedOut: true,
  });

  const preview = () => run(async () => {
    const result = await api.previewStatusAudience(currentFilter());
    setAudienceCount(result.count);
    setNotice(result.count === 0
      ? tr('لا توجد جهات اتصال في هذا القطاع. النشر سيتوقف بأمان بدل إرساله لجمهور فارغ.', 'No contacts in this segment. Posting will fail closed instead of sending to an empty audience.')
      : `${result.count} ${tr('جهة اتصال في القطاع (من ألغوا الاشتراك مستبعدون دائمًا)', 'contacts in segment (opt-outs always excluded)')}`);
  });

  const mediaValid = kind === 'text' || isHttpsMediaUrl(mediaUrl);
  const textValid = kind === 'text' ? text.trim().length > 0 : true;
  const scheduleValid = scheduleMode === 'now' || (scheduleAt !== '' && Number.isFinite(Date.parse(scheduleAt)));
  const formValid = mediaValid && textValid && scheduleValid;

  const create = () => run(async () => {
    const scheduledAt = scheduleMode === 'now' ? Date.now() : Date.parse(scheduleAt);
    const result = await api.createStatusPost({
      kind,
      text,
      ...(kind !== 'text' ? { mediaUrl } : { backgroundColor, font }),
      audienceFilter: currentFilter(),
      scheduledAt,
    });
    setText('');
    setMediaUrl('');
    setAudienceCount(null);
    setNotice(result.post.status === 'posted'
      ? tr('تم نشر الحالة.', 'Status posted.')
      : result.post.status === 'failed'
        ? `${tr('فشل النشر', 'Posting failed')}: ${result.post.failureReason ?? ''}`
        : tr('تمت جدولة الحالة.', 'Status scheduled.'));
    await load();
  });

  const act = (work: () => Promise<unknown>, done: string) => run(async () => {
    await work();
    setNotice(done);
    await load();
  });

  return <main className="wa-broadcast-page bs-page" dir={direction} aria-labelledby="status-page-title">
    <div className="wa-broadcast-inner bs-inner">
      <header className="wa-broadcast-header">
        <div>
          <button type="button" className="wa-broadcast-back" onClick={onClose}>
            {direction === 'rtl' ? <ArrowRight size={17} /> : <ArrowLeft size={17} />} {tr('المحادثات', 'Back to chats')}
          </button>
          <h1 id="status-page-title">{tr('حالة واتساب', 'WhatsApp Status')}</h1>
          <p>{tr('انشر عروضًا وإعلانات تصل لجهات اتصالك دون رسالة محادثة. تبقى الحالة ظاهرة 24 ساعة، ومن ألغوا الاشتراك مستبعدون دائمًا.', 'Post offers and announcements that reach your contacts without a chat message. A status stays visible for 24 hours; opted-out contacts are always excluded.')}</p>
        </div>
        <button type="button" className="wa-tool-button" disabled={busy} onClick={() => run(load)}><RefreshCw size={16} />{tr('تحديث', 'Refresh')}</button>
      </header>

      {error && <p className="wa-tool-error" role="alert">{error}</p>}
      {notice && <output className="wa-tool-note">{notice}</output>}

      <section className="wa-broadcast-panel bs-form" aria-labelledby="status-compose-title">
        <h2 id="status-compose-title">{tr('منشور جديد', 'New post')}</h2>
        <fieldset className="wa-broadcast-fields" disabled={busy}>
          <div className="wa-broadcast-pair">
            <label className="wa-tool-field">{tr('النوع', 'Kind')}
              <select value={kind} onChange={(e) => { const v = e.target.value; if (v === 'text' || v === 'image' || v === 'video') setKind(v); }}>
                <option value="text">{tr('نص', 'Text')}</option>
                <option value="image">{tr('صورة', 'Image')}</option>
                <option value="video">{tr('فيديو', 'Video')}</option>
              </select>
            </label>
            <label className="wa-tool-field">{tr('التوقيت', 'Timing')}
              <select value={scheduleMode} onChange={(e) => setScheduleMode(e.target.value === 'later' ? 'later' : 'now')}>
                <option value="now">{tr('الآن', 'Now')}</option>
                <option value="later">{tr('جدولة', 'Schedule')}</option>
              </select>
            </label>
          </div>
          <label className="wa-tool-field">{kind === 'text' ? tr('نص الحالة', 'Status text') : tr('التعليق', 'Caption')}
            <textarea dir="auto" rows={3} maxLength={kind === 'text' ? 700 : 1024} value={text} onChange={(e) => setText(e.target.value)} placeholder={tr('مثال: عرض نهاية الأسبوع — خصم على التشكيلة الجديدة', 'E.g. Weekend offer — discount on the new collection')} />
          </label>
          {kind !== 'text' && <label className="wa-tool-field">{tr('رابط الوسائط HTTPS', 'HTTPS media URL')}
            <input dir="ltr" type="url" value={mediaUrl} aria-invalid={!!mediaUrl.trim() && !isHttpsMediaUrl(mediaUrl) || undefined} onChange={(e) => setMediaUrl(e.target.value)} />
            {mediaUrl.trim() && !isHttpsMediaUrl(mediaUrl) && <small className="bs-field-error">{tr('أدخل رابط HTTPS صالحًا دون بيانات اعتماد.', 'Enter a valid HTTPS URL without credentials.')}</small>}
          </label>}
          {kind === 'text' && <div className="wa-broadcast-pair">
            <label className="wa-tool-field">{tr('لون الخلفية', 'Background color')}
              <input type="color" value={backgroundColor} onChange={(e) => setBackgroundColor(e.target.value)} />
            </label>
            <label className="wa-tool-field">{tr('الخط', 'Font')}
              <select value={font} onChange={(e) => setFont(Number(e.target.value))}>
                {[0, 1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{fontLabel(value, tr)}</option>)}
              </select>
            </label>
          </div>}
          {scheduleMode === 'later' && <label className="wa-tool-field">{tr('وقت النشر', 'Post at')}
            <input type="datetime-local" value={scheduleAt} onChange={(e) => setScheduleAt(e.target.value)} />
          </label>}
          <div className="wa-broadcast-pair">
            <label className="wa-tool-field">{tr('قطاع الجمهور: موضوع أو اسم', 'Segment: topic or name')}
              <input value={query} onChange={(e) => { setQuery(e.target.value); setAudienceCount(null); }} placeholder={tr('اتركه فارغًا لكل جهات الاتصال السابقة', 'Leave empty for all previous contacts')} />
            </label>
            <fieldset className="wa-tool-field wa-status-stages">
              <legend>{tr('المرحلة', 'Stage')}</legend>
              {STAGE_OPTIONS.map((stage) => <label key={stage} className="wa-broadcast-check">
                <input
                  type="checkbox"
                  checked={stages.includes(stage)}
                  onChange={(e) => { setStages((current) => e.target.checked ? [...current, stage] : current.filter((s) => s !== stage)); setAudienceCount(null); }}
                />
                {tr(STAGE_LABELS[stage].ar, STAGE_LABELS[stage].en)}
              </label>)}
            </fieldset>
          </div>
          <div className="bs-presets">
            <button type="button" className="wa-tool-button" disabled={busy} onClick={preview}><Users size={16} />{tr('معاينة الجمهور', 'Preview audience')}</button>
            {audienceCount !== null && <span className="wa-tool-note">{audienceCount} {tr('جهة اتصال', 'contacts')}</span>}
          </div>
        </fieldset>
        <div className="bs-footer">
          <button type="button" className="wa-tool-button wa-tool-primary" disabled={busy || !formValid} onClick={create}>
            <Send size={16} />{scheduleMode === 'now' ? tr('نشر الآن', 'Post now') : tr('جدولة النشر', 'Schedule post')}
          </button>
        </div>
      </section>

      <section className="wa-broadcast-panel" aria-labelledby="status-list-title">
        <h2 id="status-list-title">{tr('المنشورات', 'Posts')} <span className="wa-tool-note">{posts.length}</span></h2>
        {loading ? <output className="wa-tool-note">{tr('جارٍ التحميل…', 'Loading…')}</output>
          : posts.length === 0 ? <p className="bs-empty">{tr('لا توجد منشورات حالة بعد', 'No status posts yet')}</p>
          : <div className="bs-deliveries">{posts.map((post) => <article key={post.id} className="bs-form">
            <div className="bs-work-head">
              <strong dir="auto">{post.text.trim() ? post.text.slice(0, 80) : kindLabel(post.kind)}</strong>
              <span className="bs-status" data-status={post.status}>{statusLabel(post.status)}</span>
            </div>
            <p className="wa-tool-note">
              {kindLabel(post.kind)} · {post.status === 'posted'
                ? `${tr('تنتهي خلال', 'Expires in')} ${countdown(post.expiresAt, now, tr)} · ${date(post.postedAt)}`
                : `${tr('مجدولة', 'Scheduled')}: ${date(post.scheduledAt)}`}
              {post.failureReason && ` · ${post.failureReason}`}
            </p>
            <div className="bs-metrics">
              <div><strong>{post.stats.audienceCount}</strong><span>{tr('الجمهور', 'Audience')}</span></div>
              <div><strong>{post.stats.delivered}</strong><span>{tr('وصلت', 'Delivered')}</span></div>
              <div><strong>{post.stats.viewed}</strong><span>{tr('شوهدت', 'Viewed')}</span></div>
              <div><strong>{post.stats.audienceCount > 0 ? `${Math.round(post.stats.viewRate * 100)}%` : '—'}</strong><span>{tr('نسبة المشاهدة', 'View rate')}</span></div>
            </div>
            {post.status === 'uncertain' && <p className="wa-tool-error">{tr('نتيجة النشر غير مؤكدة بعد انقطاع. لن تُعاد تلقائيًا حتى لا تتكرر؛ أعد النشر يدويًا إن لم تظهر الحالة.', 'The posting outcome is uncertain after an interruption. It will not auto-replay (to avoid a duplicate); repost manually if the status is not visible.')}</p>}
            <div className="bs-presets">
              {post.status === 'scheduled' && <>
                <label className="wa-tool-field">{tr('إعادة جدولة', 'Reschedule')}
                  <input type="datetime-local" value={rescheduleAt[post.id] ?? ''} disabled={busy} onChange={(e) => setRescheduleAt((prev) => ({ ...prev, [post.id]: e.target.value }))} />
                </label>
                <button type="button" className="wa-tool-button" disabled={busy || !rescheduleAt[post.id]} onClick={() => act(() => api.rescheduleStatusPost(post.id, Date.parse(rescheduleAt[post.id] ?? '')), tr('تمت إعادة الجدولة.', 'Rescheduled.'))}><CalendarClock size={15} />{tr('إعادة جدولة', 'Reschedule')}</button>
                <button type="button" className="wa-tool-button" disabled={busy} onClick={() => act(() => api.cancelStatusPost(post.id), tr('تم الإلغاء.', 'Cancelled.'))}><X size={15} />{tr('إلغاء', 'Cancel')}</button>
              </>}
              {post.status === 'uncertain' && <button type="button" className="wa-tool-button wa-tool-primary" disabled={busy} onClick={() => act(() => api.repostStatusPost(post.id), tr('أُعيدت الجدولة للنشر.', 'Repost scheduled.'))}><RefreshCw size={15} />{tr('إعادة نشر', 'Repost')}</button>}
              {(post.status === 'posted' || post.status === 'expired') && <button type="button" className="wa-tool-button wa-tool-danger-outline" disabled={busy} onClick={() => setConfirmDelete(post)}><Trash2 size={15} />{tr('حذف', 'Delete')}</button>}
              {post.status === 'posted' && <span className="wa-tool-note"><Eye size={14} /> {post.stats.viewed} {tr('مشاهدة حتى الآن', 'views so far')}</span>}
            </div>
          </article>)}</div>}
      </section>
    </div>
    {confirmDelete && <ConfirmAction
      title={tr('حذف هذه الحالة؟', 'Delete this status?')}
      description={tr('سيتم حذف المنشور من واتساب فورًا ولا يمكن التراجع.', 'The post will be removed from WhatsApp immediately and cannot be undone.')}
      confirmLabel={tr('حذف', 'Delete')}
      onClose={() => setConfirmDelete(null)}
      onConfirm={() => { const post = confirmDelete; setConfirmDelete(null); void act(() => api.deleteStatusPost(post.id), tr('تم الحذف.', 'Deleted.')); }}
    />}
  </main>;
}
