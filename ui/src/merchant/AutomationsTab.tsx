import type { AutomationSettings, Automations } from './api';
import type { MerchantStrings } from './strings';

export interface AutomationsTabProps {
  t: MerchantStrings;
  automations: Automations;
  onSave: (change: Partial<AutomationSettings>) => void;
}

function Toggle({ label, on, locked, t, onChange }: { label: string; on: boolean; locked: boolean; t: MerchantStrings; onChange: (on: boolean) => void }) {
  return (
    <label className="flex items-center justify-between gap-3">
      <span className="font-semibold">{label}</span>
      <span className="flex items-center gap-2 text-sm">
        {locked ? <span className="text-slate-400">{t.upgradeNeeded}</span> : null}
        <input type="checkbox" checked={on} disabled={locked && !on} onChange={(event) => onChange(event.target.checked)} />
        {on ? t.enabled : t.disabled}
      </span>
    </label>
  );
}

function Bubble({ text }: { text: string }) {
  return <p className="max-w-sm rounded-2xl rounded-ss-none bg-emerald-50 p-3 text-sm">{text}</p>;
}

export function AutomationsTab({ t, automations, onSave }: AutomationsTabProps) {
  const { settings, allowed } = automations;
  const delays: Array<[number, string]> = [[30, t.delay30], [45, t.delay45], [120, t.delay120]];
  return (
    <section className="space-y-4">
      <div className="space-y-3 rounded-xl border bg-white p-4">
        <Toggle label={t.cartRecovery} on={settings.cartRecoveryEnabled} locked={!allowed.cartRecovery} t={t}
          onChange={(on) => onSave({ cartRecoveryEnabled: on })} />
        <label className="block text-sm">
          {t.cartDelay}
          <select className="ms-2 rounded border px-2 py-1" value={settings.cartDelayMinutes}
            onChange={(event) => onSave({ cartDelayMinutes: Number(event.target.value) })}>
            {delays.map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}
          </select>
        </label>
        <label className="block text-sm">
          {t.minCart}
          <input type="number" min={0} dir="ltr" className="merchant-num ms-2 w-28 rounded border px-2 py-1 tabular-nums"
            defaultValue={settings.cartMinTotalCents / 100}
            onBlur={(event) => onSave({ cartMinTotalCents: Math.max(0, Math.round(Number(event.target.value) * 100)) })} />
        </label>
        <Bubble text={t.previewCart} />
      </div>
      <div className="space-y-3 rounded-xl border bg-white p-4">
        <Toggle label={t.codConfirmation} on={settings.codConfirmationEnabled} locked={!allowed.codConfirmation} t={t}
          onChange={(on) => onSave({ codConfirmationEnabled: on })} />
        <p className="text-sm text-slate-600">{t.codCancelAction}</p>
        <Bubble text={t.previewCod} />
      </div>
    </section>
  );
}
