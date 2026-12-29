import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ConversationSlaSettings, SlaFlags } from '../api/types';
import { useLocale } from '../locale-context';
import { RegistrySettingsGroup } from './RegistrySettingsGroup';

/** #899: owner configuration panel for the SLA escalation ladder. */
export function SlaSettingsPanel() {
  const { tr } = useLocale();
  const [settings, setSettings] = useState<ConversationSlaSettings | null>(null);
  const [flags, setFlags] = useState<SlaFlags | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api.getSlaSettings()
      .then((res) => {
        if (!active) return undefined;
        setSettings(res.settings);
        setFlags(res.flags);
        return undefined;
      })
      .catch(() => {
        if (active) setError(tr('تعذّر تحميل إعدادات SLA.', 'Could not load SLA settings.'));
      });
    return () => { active = false; };
  }, [tr]);

  const save = async (patch: Partial<ConversationSlaSettings>) => {
    if (!settings || busy) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const res = await api.updateSlaSettings(patch);
      setSettings(res.settings);
      setNotice(tr('تم حفظ إعدادات SLA.', 'SLA settings saved.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذّر حفظ إعدادات SLA.', 'Could not save SLA settings.'));
    } finally {
      setBusy(false);
    }
  };

  const sweepNow = async () => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const res = await api.runSlaSweep();
      const s = res.summary;
      setNotice(tr(
        `تم الفحص: ${s.evaluated} محادثة · ${s.breached} تجاوز · ${s.escalated} تصعيد`,
        `Swept ${s.evaluated} chat(s) · ${s.breached} breached · ${s.escalated} escalated`,
      ));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذّر تشغيل الفحص.', 'Could not run SLA sweep.'));
    } finally {
      setBusy(false);
    }
  };

  if (!settings) {
    return (
      <section className="wa-ps-general-section" aria-labelledby="wa-general-sla">
        <div className="wa-ps-section-intro">
          <h2 id="wa-general-sla">{tr('سلم التصعيد (SLA)', 'SLA escalation ladder')}</h2>
          <p>{error ?? tr('جارٍ تحميل الإعدادات…', 'Loading settings…')}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="wa-ps-general-section" aria-labelledby="wa-general-sla">
      <div className="wa-ps-section-intro">
        <h2 id="wa-general-sla">{tr('سلم التصعيد (SLA)', 'SLA escalation ladder')}</h2>
        <p>{tr('راقب المحادثات المعلّقة والمحوّلة لبشري دون إرسال رسائل تلقائية للعميل.', 'Watch held and handed-off chats without sending automatic messages to customers.')}</p>
      </div>
      <div className="wa-ps-general-row">
        <div className="wa-ps-general-copy">
          <label htmlFor="wa-sla-enabled">{tr('تفعيل متابعة SLA', 'Enable SLA monitoring')}</label>
          <p>{tr('ينبّهك أنت أو المسؤول عند تجاوز المهلة مع منع التكرار.', 'Notifies you or the assignee on deadline breach with deduplication and caps.')}</p>
        </div>
        <input
          id="wa-sla-enabled"
          type="checkbox"
          checked={settings.enabled}
          disabled={busy}
          onChange={(event) => void save({ enabled: event.target.checked })}
        />
      </div>
      <div className="wa-ps-general-row">
        <div className="wa-ps-general-copy">
          <label htmlFor="wa-sla-pickup">{tr('مهلة الاستلام / الرد الأول / التصعيد (دقيقة)', 'Pickup / First response / Escalation (min)')}</label>
          <p>{tr('التصعيد يبدأ من آخر رسالة للعميل ويتوقف فور ردّ بشري.', 'Escalation anchors to the customer message and pauses after a human reply.')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            id="wa-sla-pickup"
            type="number"
            min={0}
            aria-label={tr('مهلة الاستلام', 'Pickup minutes')}
            value={settings.pickupTargetMinutes}
            disabled={busy}
            onChange={(event) => setSettings({ ...settings, pickupTargetMinutes: Number(event.target.value) })}
            style={{ width: 72 }}
          />
          <input
            type="number"
            min={0}
            aria-label={tr('مهلة الرد الأول', 'First response minutes')}
            value={settings.firstResponseTargetMinutes}
            disabled={busy}
            onChange={(event) => setSettings({ ...settings, firstResponseTargetMinutes: Number(event.target.value) })}
            style={{ width: 72 }}
          />
          <input
            type="number"
            min={0}
            aria-label={tr('مهلة التصعيد', 'Escalation minutes')}
            value={settings.escalationTargetMinutes}
            disabled={busy}
            onChange={(event) => setSettings({ ...settings, escalationTargetMinutes: Number(event.target.value) })}
            style={{ width: 72 }}
          />
          <button
            type="button"
            className="wa-ps-button wa-ps-button-quiet"
            disabled={busy}
            onClick={() => void save({
              pickupTargetMinutes: settings.pickupTargetMinutes,
              firstResponseTargetMinutes: settings.firstResponseTargetMinutes,
              escalationTargetMinutes: settings.escalationTargetMinutes,
            })}
          >
            {tr('حفظ', 'Save')}
          </button>
        </div>
      </div>
      <div className="wa-ps-general-row">
        <div className="wa-ps-general-copy">
          <label htmlFor="wa-sla-autoresume">{tr('استئناف التلقائي عند الانتهاء (مغلق افتراضيًا)', 'Auto-resume autopilot on expiry (default off)')}</label>
          <p>
            {flags
              ? tr(
                `حالة العلم (${flags.flagName}): ${flags.envAutoResumeEnabled ? 'مفعّل' : 'مغلق'} · مفتاح الإيقاف: ${flags.envKillSwitchActive || settings.autoResumeKillSwitch ? 'نشط' : 'غير نشط'}`,
                `Flag (${flags.flagName}): ${flags.envAutoResumeEnabled ? 'ON' : 'OFF'} · Kill switch: ${flags.envKillSwitchActive || settings.autoResumeKillSwitch ? 'ACTIVE' : 'off'}`,
              )
              : ''}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <input
            id="wa-sla-autoresume"
            type="checkbox"
            checked={settings.autoResumeAutopilot}
            disabled={busy}
            onChange={(event) => void save({ autoResumeAutopilot: event.target.checked })}
          />
          <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy || !settings.enabled} onClick={() => void sweepNow()}>
            {tr('فحص الآن', 'Sweep now')}
          </button>
        </div>
      </div>
      <details className="wa-ps-general-row">
        <summary>{tr('كل إعدادات المتابعة', 'All tracking settings')}</summary>
        <RegistrySettingsGroup group="sla" />
      </details>
      {error && <p role="alert" className="wa-ps-error">{error}</p>}
      {notice && <output className="wa-ps-context-note">{notice}</output>}
    </section>
  );
}
