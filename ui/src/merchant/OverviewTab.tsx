import type { Overview, Stats } from './api';
import { money } from './format';
import { Num } from './Num';
import type { MerchantStrings } from './strings';

export interface OverviewTabProps {
  t: MerchantStrings;
  overview: Overview;
  stats: Stats | null;
  notice: string | null;
  onRefreshCatalog: () => void;
  onConnectWhatsapp: () => void;
  onCreateTemplates: () => void;
  onReplyMode: (mode: 'copilot' | 'autopilot') => void;
}

function Step({ done, title, children }: { done: boolean; title: string; children?: React.ReactNode }) {
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="font-semibold">{done ? '✅' : '⏳'} {title}</p>
      {children ? <div className="mt-2 space-y-2 text-sm text-slate-600">{children}</div> : null}
    </li>
  );
}

function Card({ title, value, hint }: { title: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="text-sm text-slate-500">{title}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      {hint ? <p className="mt-1 text-xs text-slate-400">{hint}</p> : null}
    </div>
  );
}

export function OverviewTab({ t, overview, stats, notice, onRefreshCatalog, onConnectWhatsapp, onCreateTemplates, onReplyMode }: OverviewTabProps) {
  const { catalog, whatsapp, replyMode } = overview.onboarding;
  const quota = overview.quota;
  return (
    <section className="space-y-6">
      {notice ? <output className="block rounded-lg bg-sky-50 p-3 text-sm text-sky-800">{notice}</output> : null}
      <ol className="space-y-3">
        <Step done={catalog.state === 'ready'} title={catalog.state === 'ready' ? t.stepCatalog : t.stepCatalogPending}>
          <p><Num>{catalog.skuCount}</Num> {t.skuCount}</p>
          <button type="button" className="rounded-lg border px-3 py-1" onClick={onRefreshCatalog}>{t.refreshCatalog}</button>
        </Step>
        <Step done={whatsapp.ready} title={t.stepWhatsapp}>
          {whatsapp.ready
            ? <p className="text-emerald-700">{t.whatsappConnected}</p>
            : <button type="button" className="rounded-lg bg-emerald-600 px-3 py-1 text-white" onClick={onConnectWhatsapp}>{t.connectWhatsapp}</button>}
          {whatsapp.ready ? <button type="button" className="rounded-lg border px-3 py-1" onClick={onCreateTemplates}>{t.createTemplates}</button> : null}
          {whatsapp.templates.length > 0 ? (
            <ul aria-label={t.templateStatus}>
              {whatsapp.templates.map((template) => <li key={template.name}><span dir="ltr">{template.name}</span>: {template.status}</li>)}
            </ul>
          ) : null}
        </Step>
        <Step done={whatsapp.ready} title={t.stepReply}>
          <fieldset className="flex flex-wrap gap-3">
            <legend className="sr-only">{t.stepReply}</legend>
            {(['copilot', 'autopilot'] as const).map((mode) => (
              <label key={mode} className="flex items-center gap-2">
                <input type="radio" name="reply-mode" checked={replyMode === mode}
                  disabled={mode === 'autopilot' && !overview.plan.features.autopilot} onChange={() => onReplyMode(mode)} />
                {mode === 'copilot' ? t.modeCopilot : t.modeAutopilot}
              </label>
            ))}
          </fieldset>
        </Step>
      </ol>
      <div className="grid gap-3 sm:grid-cols-3">
        <Card title={t.recoveredCarts} hint={t.last30Days}
          value={stats ? <><Num>{money(stats.recoveredRevenueCents, stats.currency)}</Num> · <Num>{stats.recoveredCartsCount}</Num></> : '…'} />
        <Card title={t.confirmedCod} hint={t.last30Days}
          value={stats ? <><Num>{stats.codConfirmed}</Num> / <Num>{stats.codConfirmed + stats.codCancelled}</Num></> : '…'} />
        <Card title={t.quotaTitle}
          value={quota ? <><Num>{`${quota.remainingPercent}%`}</Num> <span className="text-sm font-normal">{t.quotaLeft}</span></> : '…'} />
      </div>
      {quota ? (
        <div aria-label={t.quotaTitle} className="h-2 overflow-hidden rounded-full bg-slate-200">
          <div className="h-full bg-emerald-500" style={{ width: `${quota.remainingPercent}%` }} />
        </div>
      ) : null}
    </section>
  );
}
