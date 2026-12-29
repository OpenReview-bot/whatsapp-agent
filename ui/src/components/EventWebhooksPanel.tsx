import { useCallback, useEffect, useState } from 'react';
import {
  inboundWebhooksApi,
  type NormalizedEventType,
  type OutboundEventJob,
  type SafeWebhookEndpointSummary,
  type WebhookEventRulesMap,
  type WebhookQueueStats,
  type WebhookSourcePreset,
} from '../api/inbound-webhooks';
import { useLocale } from '../locale-context';
import { WebhookEndpointEditor } from './WebhookEndpointEditor';

const STATUS_BADGE: Record<string, string> = {
  pending: 'bg-amber-100 text-amber-900',
  processing: 'bg-sky-100 text-sky-900',
  sent: 'bg-emerald-100 text-emerald-900',
  cancelled: 'bg-slate-200 text-slate-800',
  failed: 'bg-rose-100 text-rose-900',
};

const EMPTY_PRESETS: WebhookSourcePreset[] = [];
const EMPTY_ENDPOINTS: SafeWebhookEndpointSummary[] = [];
const EMPTY_JOBS: OutboundEventJob[] = [];
const EMPTY_STATS: WebhookQueueStats = { pending: 0, processing: 0, sent: 0, cancelled: 0, failed: 0, total: 0 };

function parseSimulatedEventType(value: string): NormalizedEventType {
  if (value === 'cart.abandoned') return 'cart.abandoned';
  if (value === 'order.shipped') return 'order.shipped';
  return 'order.created';
}

function WebhookPresetGrid({ presets, busy, onCreate }: { presets: WebhookSourcePreset[]; busy: boolean; onCreate: (preset: WebhookSourcePreset) => void }) {
  const { tr, language } = useLocale();
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-base font-semibold">{tr('إضافة رابط Webhook جديد', 'Add a Webhook Trigger')}</h2>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={busy}
            onClick={() => onCreate(preset)}
            className="flex flex-col items-start gap-1 rounded-md border border-[var(--border)] p-3 text-start transition-colors hover:border-[#0f766e] disabled:opacity-60"
          >
            <span className="text-sm font-semibold">{language === 'ar' ? preset.nameAr : preset.nameEn}</span>
            <span className="text-xs opacity-80">{language === 'ar' ? preset.descriptionAr : preset.descriptionEn}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function EndpointRow({
  ep,
  confirmDeleteId,
  onEdit,
  onToggle,
  onRotate,
  onSimulate,
  onAskDelete,
  onConfirmDelete,
}: {
  ep: SafeWebhookEndpointSummary;
  confirmDeleteId: string | null;
  onEdit: () => void;
  onToggle: () => void;
  onRotate: () => void;
  onSimulate: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const { tr } = useLocale();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[var(--border)] p-3 text-sm">
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <strong dir="auto">{ep.name}</strong>
          <span className="rounded bg-black/5 px-2 py-0.5 text-xs">{ep.sourceType}</span>
          <span className={`rounded px-2 py-0.5 text-xs ${ep.enabled ? 'bg-emerald-100 text-emerald-900' : 'bg-slate-200 text-slate-800'}`}>
            {ep.enabled ? tr('مفعّل', 'Enabled') : tr('معطّل', 'Disabled')}
          </span>
        </div>
        <span dir="ltr" className="text-xs opacity-75">/api/webhooks/inbound/{ep.maskedSecretToken}{ep.tokenSuffix}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onEdit} className="rounded border border-[var(--border)] px-2.5 py-1 text-xs">{tr('القوالب', 'Templates')}</button>
        <button type="button" onClick={onToggle} className="rounded border border-[var(--border)] px-2.5 py-1 text-xs">{ep.enabled ? tr('إيقاف', 'Disable') : tr('تفعيل', 'Enable')}</button>
        <button type="button" onClick={onRotate} className="rounded border border-[var(--border)] px-2.5 py-1 text-xs">{tr('تجديد الرابط', 'Rotate URL')}</button>
        <button type="button" onClick={onSimulate} className="rounded bg-[#0f766e] px-2.5 py-1 text-xs font-medium text-white">{tr('إرسال طلب تجريبي', 'Send Test Order')}</button>
        {confirmDeleteId === ep.id ? (
          <button type="button" onClick={onConfirmDelete} className="rounded bg-rose-700 px-2.5 py-1 text-xs text-white">{tr('تأكيد الحذف', 'Confirm delete')}</button>
        ) : (
          <button type="button" onClick={onAskDelete} className="rounded border border-[var(--border)] px-2.5 py-1 text-xs">{tr('حذف', 'Delete')}</button>
        )}
      </div>
    </div>
  );
}

function TestOrderBar({
  simPhone,
  simEvent,
  simCod,
  onPhoneChange,
  onEventChange,
  onCodChange,
}: {
  simPhone: string;
  simEvent: NormalizedEventType;
  simCod: boolean;
  onPhoneChange: (v: string) => void;
  onEventChange: (v: NormalizedEventType) => void;
  onCodChange: (v: boolean) => void;
}) {
  const { tr } = useLocale();
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-[var(--border)] p-3 text-xs">
      <span className="font-semibold">{tr('بيانات الطلب التجريبي:', 'Test Order Target:')}</span>
      <input type="text" dir="ltr" value={simPhone} onChange={(e) => onPhoneChange(e.target.value)} placeholder="0551234567" className="w-40 rounded border border-[var(--border)] px-2 py-1 text-sm" />
      <select value={simEvent} onChange={(e) => onEventChange(parseSimulatedEventType(e.target.value))} className="rounded border border-[var(--border)] px-2 py-1 text-sm">
        <option value="order.created">order.created</option>
        <option value="cart.abandoned">cart.abandoned</option>
        <option value="order.shipped">order.shipped</option>
      </select>
      <label className="flex items-center gap-1.5 text-sm">
        <input type="checkbox" checked={simCod} onChange={(e) => onCodChange(e.target.checked)} />
        COD
      </label>
    </div>
  );
}

function RevealedUrlBanner({ endpointName, fullUrl, onHide }: { endpointName: string; fullUrl: string; onHide: () => void }) {
  const { tr } = useLocale();
  return (
    <div className="flex flex-col gap-1 rounded-md border border-[#0f766e] p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <strong>{tr('انسخ رابط الاستقبال الآن (يُعرض مرة واحدة):', 'Copy this Webhook URL now (shown once):')} {endpointName}</strong>
        <button type="button" onClick={onHide} className="text-xs underline">{tr('إخفاء', 'Hide')}</button>
      </div>
      <code dir="ltr" className="break-all rounded bg-black/5 p-2 text-xs">{fullUrl}</code>
    </div>
  );
}

function OutboundQueueTable({
  jobs,
  stats,
  onRetry,
  onCancel,
  onRefresh,
}: {
  jobs: OutboundEventJob[];
  stats: WebhookQueueStats;
  onRetry: (jobId: string) => void;
  onCancel: (jobId: string) => void;
  onRefresh: () => void;
}) {
  const { tr } = useLocale();
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">
          {tr('طابور الإرسال الصادر', 'Outbound Event Queue')} ({stats.pending} {tr('معلّق', 'pending')} · {stats.sent} {tr('مرسل', 'sent')} · {stats.failed} {tr('فشل', 'failed')})
        </h2>
        <button type="button" onClick={onRefresh} className="rounded border border-[var(--border)] px-2.5 py-1 text-xs">{tr('تحديث', 'Refresh')}</button>
      </div>
      {jobs.length === 0 ? (
        <p className="text-sm opacity-80">{tr('لا توجد أحداث في الطابور بعد.', 'No queued webhook deliveries yet.')}</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-[var(--border)]">
          <table className="w-full text-start text-xs">
            <thead className="border-b border-[var(--border)] bg-black/5">
              <tr>
                <th className="p-2 text-start">{tr('الحالة', 'Status')}</th>
                <th className="p-2 text-start">{tr('الحدث', 'Event')}</th>
                <th className="p-2 text-start">{tr('الرقم', 'Phone')}</th>
                <th className="p-2 text-start">{tr('مفتاح منع التكرار', 'Idempotency Key')}</th>
                <th className="p-2 text-start">{tr('محاولات', 'Tries')}</th>
                <th className="p-2 text-start">{tr('إجراء', 'Actions')}</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id} className="border-b border-[var(--border)] last:border-b-0">
                  <td className="p-2"><span className={`rounded px-2 py-0.5 font-medium ${STATUS_BADGE[job.status] ?? 'bg-slate-100'}`}>{job.status}</span></td>
                  <td className="p-2 font-medium">{job.eventType}</td>
                  <td className="p-2" dir="ltr">{job.phoneE164}</td>
                  <td className="p-2 max-w-[16rem] truncate" dir="ltr" title={job.idempotencyKey}>{job.idempotencyKey}</td>
                  <td className="p-2">{job.attempts}</td>
                  <td className="p-2">
                    <div className="flex gap-2">
                      {(job.status === 'failed' || job.status === 'cancelled') && <button type="button" onClick={() => onRetry(job.id)} className="underline">{tr('إعادة', 'Retry')}</button>}
                      {(job.status === 'pending' || job.status === 'failed') && <button type="button" onClick={() => onCancel(job.id)} className="underline">{tr('إلغاء', 'Cancel')}</button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ConfiguredEndpointsSection({
  endpoints,
  confirmDeleteId,
  simPhone,
  simEvent,
  simCod,
  onSimPhone,
  onSimEvent,
  onSimCod,
  onEdit,
  onToggle,
  onRotate,
  onSimulate,
  onAskDelete,
  onConfirmDelete,
}: {
  endpoints: SafeWebhookEndpointSummary[];
  confirmDeleteId: string | null;
  simPhone: string;
  simEvent: NormalizedEventType;
  simCod: boolean;
  onSimPhone: (v: string) => void;
  onSimEvent: (v: NormalizedEventType) => void;
  onSimCod: (v: boolean) => void;
  onEdit: (id: string) => void;
  onToggle: (ep: SafeWebhookEndpointSummary) => void;
  onRotate: (ep: SafeWebhookEndpointSummary) => void;
  onSimulate: (ep: SafeWebhookEndpointSummary) => void;
  onAskDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-base font-semibold">{tr('روابط الاستقبال النشطة', 'Configured Endpoints')} ({endpoints.length})</h2>
      {endpoints.length === 0 ? (
        <p className="text-sm opacity-80">{tr('اختر منصة من الأعلى لإنشاء أول رابط Webhook.', 'Choose a preset above to create your first webhook endpoint.')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {endpoints.map((ep) => (
            <EndpointRow
              key={ep.id}
              ep={ep}
              confirmDeleteId={confirmDeleteId}
              onEdit={() => onEdit(ep.id)}
              onToggle={() => onToggle(ep)}
              onRotate={() => onRotate(ep)}
              onSimulate={() => onSimulate(ep)}
              onAskDelete={() => onAskDelete(ep.id)}
              onConfirmDelete={() => onConfirmDelete(ep.id)}
            />
          ))}
          <TestOrderBar simPhone={simPhone} simEvent={simEvent} simCod={simCod} onPhoneChange={onSimPhone} onEventChange={onSimEvent} onCodChange={onSimCod} />
        </div>
      )}
    </section>
  );
}

function useEventWebhooksState(defaults: {
  initialPresets: WebhookSourcePreset[];
  initialEndpoints: SafeWebhookEndpointSummary[];
  initialJobs: OutboundEventJob[];
  initialStats: WebhookQueueStats;
}) {
  const { tr } = useLocale();
  const [presets, setPresets] = useState(defaults.initialPresets);
  const [endpoints, setEndpoints] = useState(defaults.initialEndpoints);
  const [jobs, setJobs] = useState(defaults.initialJobs);
  const [stats, setStats] = useState(defaults.initialStats);
  const [loading, setLoading] = useState(defaults.initialEndpoints.length === 0 && defaults.initialPresets.length === 0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [revealedUrl, setRevealedUrl] = useState<{ endpointName: string; path: string } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [epRes, qRes] = await Promise.all([inboundWebhooksApi.list(), inboundWebhooksApi.listQueue(50)]);
      setEndpoints(epRes.endpoints);
      setPresets(epRes.presets);
      setStats(qRes.stats);
      setJobs(qRes.jobs);
    } catch {
      setNotice(tr('تعذر تحميل إعدادات ويب هوك الأحداث.', 'Unable to load event webhooks.'));
    } finally {
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    let active = true;
    void Promise.all([inboundWebhooksApi.list(), inboundWebhooksApi.listQueue(50)])
      .then(([epRes, qRes]) => {
        if (!active) return undefined;
        setEndpoints(epRes.endpoints);
        setPresets(epRes.presets);
        setStats(qRes.stats);
        setJobs(qRes.jobs);
        return undefined;
      })
      .catch(() => {
        if (active) setNotice(tr('تعذر تحميل إعدادات ويب هوك الأحداث.', 'Unable to load event webhooks.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [tr]);

  const runAction = async (fn: () => Promise<void>, errMsg: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
    } catch {
      setNotice(errMsg);
    } finally {
      setBusy(false);
    }
  };

  return {
    presets, endpoints, jobs, stats, loading, busy, notice, setNotice,
    revealedUrl, setRevealedUrl, editingId, setEditingId, confirmDeleteId, setConfirmDeleteId,
    loadAll, runAction,
  };
}

export function EventWebhooksPanel({
  initialPresets = EMPTY_PRESETS,
  initialEndpoints = EMPTY_ENDPOINTS,
  initialJobs = EMPTY_JOBS,
  initialStats = EMPTY_STATS,
}: {
  initialPresets?: WebhookSourcePreset[];
  initialEndpoints?: SafeWebhookEndpointSummary[];
  initialJobs?: OutboundEventJob[];
  initialStats?: WebhookQueueStats;
} = {}) {
  const { tr } = useLocale();
  const s = useEventWebhooksState({ initialPresets, initialEndpoints, initialJobs, initialStats });
  const [simPhone, setSimPhone] = useState('');
  const [simEvent, setSimEvent] = useState<NormalizedEventType>('order.created');
  const [simCod, setSimCod] = useState(true);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const editingEndpoint = s.endpoints.find((ep) => ep.id === s.editingId);
  const editingPreset = editingEndpoint ? s.presets.find((p) => p.id === editingEndpoint.sourceType) : undefined;

  const createPreset = (preset: WebhookSourcePreset) =>
    void s.runAction(async () => {
      const created = await inboundWebhooksApi.create({ name: `${preset.nameEn} Store`, sourceType: preset.id });
      s.setRevealedUrl({ endpointName: created.endpoint.name, path: created.webhookPath });
      s.setEditingId(created.endpoint.id);
      await s.loadAll();
    }, tr('تعذر إنشاء الـ Webhook.', 'Could not create webhook endpoint.'));

  const saveEditor = (id: string, patch: { name: string; hmacSecret?: string; eventRules: WebhookEventRulesMap }) =>
    void s.runAction(async () => {
      await inboundWebhooksApi.update(id, patch);
      s.setNotice(tr('تم حفظ القوالب والإعدادات.', 'Templates and settings saved.'));
      s.setEditingId(null);
      await s.loadAll();
    }, tr('تعذر حفظ التغييرات.', 'Could not save changes.'));

  const simulateOrder = (ep: SafeWebhookEndpointSummary) => {
    if (!simPhone.trim()) { s.setNotice(tr('أدخل رقم هاتف تجريبي أولاً.', 'Enter a test phone number first.')); return; }
    void s.runAction(async () => {
      const res = await inboundWebhooksApi.simulate(ep.id, { phone: simPhone.trim(), eventType: simEvent, isCashOnDelivery: simCod });
      s.setNotice(tr(`تمت إضافة طلب تجريبي (${res.jobId ?? 'ok'}).`, `Test order queued (${res.jobId ?? 'ok'}).`));
      await s.loadAll();
    }, tr('تأكد من صحة رقم الهاتف.', 'Check the test phone number.'));
  };

  return (
    <div className="flex flex-col gap-5">
      {s.notice && <output className="block rounded-md border border-[var(--border)] bg-black/5 px-3 py-2 text-sm">{s.notice}</output>}
      {s.revealedUrl && <RevealedUrlBanner endpointName={s.revealedUrl.endpointName} fullUrl={`${origin}${s.revealedUrl.path}`} onHide={() => s.setRevealedUrl(null)} />}
      <WebhookPresetGrid presets={s.presets} busy={s.busy} onCreate={createPreset} />
      {s.loading ? <output className="text-sm">{tr('جارٍ التحميل…', 'Loading…')}</output> : (
        <ConfiguredEndpointsSection
          endpoints={s.endpoints} confirmDeleteId={s.confirmDeleteId}
          simPhone={simPhone} simEvent={simEvent} simCod={simCod}
          onSimPhone={setSimPhone} onSimEvent={setSimEvent} onSimCod={setSimCod}
          onEdit={(id) => s.setEditingId(id)}
          onToggle={(ep) => void s.runAction(async () => { await inboundWebhooksApi.update(ep.id, { enabled: !ep.enabled }); await s.loadAll(); }, tr('تعذر التحديث.', 'Update failed.'))}
          onRotate={(ep) => void s.runAction(async () => { const r = await inboundWebhooksApi.rotateToken(ep.id); s.setRevealedUrl({ endpointName: ep.name, path: r.webhookPath }); await s.loadAll(); }, tr('تعذر تجديد الرابط.', 'Rotate failed.'))}
          onSimulate={simulateOrder}
          onAskDelete={(id) => s.setConfirmDeleteId(id)}
          onConfirmDelete={(id) => void s.runAction(async () => { await inboundWebhooksApi.remove(id); s.setConfirmDeleteId(null); await s.loadAll(); }, tr('تعذر الحذف.', 'Delete failed.'))}
        />
      )}
      {editingEndpoint && (
        <WebhookEndpointEditor key={editingEndpoint.id} endpoint={editingEndpoint} preset={editingPreset} busy={s.busy} onSave={(patch) => saveEditor(editingEndpoint.id, patch)} onClose={() => s.setEditingId(null)} />
      )}
      <OutboundQueueTable jobs={s.jobs} stats={s.stats} onRetry={(id) => void inboundWebhooksApi.retryJob(id).then(s.loadAll)} onCancel={(id) => void inboundWebhooksApi.cancelJob(id).then(s.loadAll)} onRefresh={() => void s.loadAll()} />
    </div>
  );
}
