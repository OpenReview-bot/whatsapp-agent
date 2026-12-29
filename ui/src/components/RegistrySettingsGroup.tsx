import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { settingsRegistryApi, type RegistrySettingView } from '../api/settings-registry';
import { useLocale } from '../locale-context';

const UNIT: Record<string, [string, string]> = { minutes: ['دقيقة', 'min'], seconds: ['ثانية', 'sec'], count: ['', ''], percent: ['%', '%'] };

/**
 * #928: one settings group drawn from the registry's metadata alone: label, type, bounds and unit,
 * the current value, where it comes from, and whether the install has locked it.
 */
export function RegistrySettingsGroup({ group, initialSettings }: { group: string; initialSettings?: RegistrySettingView[] }) {
  const { tr } = useLocale();
  const [settings, setSettings] = useState<RegistrySettingView[] | null>(initialSettings?.filter((item) => item.group === group) ?? null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialSettings) return undefined;
    let live = true;
    const fetchSettings = async () => {
      try {
        const result = await settingsRegistryApi.list();
        if (live) setSettings(result.settings.filter((item) => item.group === group));
      } catch {
        if (live) setError(tr('تعذّر تحميل الإعدادات', 'Could not load settings'));
      }
    };
    void fetchSettings();
    return () => { live = false; };
  }, [group, initialSettings, tr]);

  const write = async (key: string, value: number | boolean | string) => {
    setBusyKey(key);
    setError('');
    try {
      const { setting } = await settingsRegistryApi.write(key, value);
      setSettings((current) => current?.map((item) => (item.key === key ? setting : item)) ?? current);
      setDrafts(({ [key]: _saved, ...rest }) => rest);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : tr('تعذّر حفظ الإعداد', 'Could not save the setting'));
    } finally {
      setBusyKey(null);
    }
  };

  if (!settings) return <p className="wa-ps-context-note">{error || tr('جارٍ التحميل…', 'Loading…')}</p>;
  return (
    <div className="wa-ps-registry-group">
      {settings.map((item) => {
        const disabled = item.locked || !item.writable || busyKey === item.key;
        const id = `wa-setting-${item.key.replace(/\W/g, '-')}`;
        return (
          <div key={item.key} className="wa-ps-general-row" data-source={item.source}>
            <div className="wa-ps-general-copy">
              <label htmlFor={id}>{tr(item.label.ar, item.label.en)}{item.locked && <> <Lock size={12} aria-label={tr('مقفول من التركيب', 'Locked by the install')} /></>}</label>
              <p>{item.locked
                ? tr('القيمة دي متحددة من التركيب ومش بتتغير من هنا.', 'This value is set by the install and cannot be changed here.')
                : item.source === 'default' ? tr('القيمة الافتراضية', 'Default value') : tr('قيمتك', 'Your value')}</p>
            </div>
            {item.type === 'boolean' ? (
              <input id={id} type="checkbox" checked={item.value} disabled={disabled} onChange={(event) => void write(item.key, event.target.checked)} />
            ) : item.type === 'enum' ? (
              <select id={id} value={item.value} disabled={disabled} onChange={(event) => void write(item.key, event.target.value)}>
                {item.options.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            ) : (
              <span>
                <input id={id} type="number" min={item.min} max={item.max} step={item.integer ? 1 : 'any'} disabled={disabled}
                  value={drafts[item.key] ?? String(item.value)}
                  onChange={(event) => setDrafts((current) => ({ ...current, [item.key]: event.target.value }))}
                  onBlur={() => { const draft = drafts[item.key]; if (draft !== undefined && Number(draft) !== item.value) void write(item.key, Number(draft)); }}
                  style={{ width: 88 }} />
                {item.unit && UNIT[item.unit] && <> {tr(UNIT[item.unit]?.[0] ?? '', UNIT[item.unit]?.[1] ?? '')}</>}
              </span>
            )}
          </div>
        );
      })}
      {error && <p role="alert" className="wa-ps-error">{error}</p>}
    </div>
  );
}
