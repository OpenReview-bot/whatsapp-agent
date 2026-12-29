import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { GroupAntiForwardConfig, GroupAntiForwardFlag, GroupAntiForwardRule } from '../api/types';
import { useLocale } from '../locale-context';

function parseList(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean))].slice(0, 100);
}

/**
 * #961: group anti-forward guard settings + owner-review flags. Flag-only:
 * a forwarded-newsletter post in an opted-in group becomes a review item
 * here; nothing is deleted, no sender is muted, and nothing is sent.
 */
export function GroupAntiForwardSettings({ config, onChange }: {
  config: GroupAntiForwardConfig;
  onChange: (patch: Partial<GroupAntiForwardConfig>) => void;
}) {
  const { tr, language } = useLocale();
  const [flags, setFlags] = useState<GroupAntiForwardFlag[]>([]);
  const [flagsError, setFlagsError] = useState('');
  const [busyFlag, setBusyFlag] = useState('');

  // Stable row keys so editing a group id never remounts its inputs.
  const [rowKeys, setRowKeys] = useState<string[]>(() => config.groups.map(() => crypto.randomUUID()));

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const data = await api.getGroupAntiForwardFlags('open');
        if (mounted) { setFlags(data.flags); setFlagsError(''); }
      } catch {
        if (mounted) setFlagsError(tr('تعذر تحميل البلاغات دلوقتي.', 'Could not load flags right now.'));
      }
    };
    void load();
    return () => { mounted = false; };
  }, [tr]);

  const setRule = (index: number, patch: Partial<GroupAntiForwardRule>) => {
    onChange({ groups: config.groups.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)) });
  };
  const resolve = async (flag: GroupAntiForwardFlag, resolution: 'dismissed' | 'exempted_sender' | 'exempted_channel') => {
    setBusyFlag(flag.id);
    try {
      if (resolution !== 'dismissed') {
        // The exemption rides the persona settings save; resolving records the verdict now.
        onChange({
          groups: config.groups.map((rule) => {
            if (rule.groupId !== flag.chatId) return rule;
            if (resolution === 'exempted_sender' && !rule.exemptSenders.includes(flag.sender)) {
              return { ...rule, exemptSenders: [...rule.exemptSenders, flag.sender] };
            }
            if (resolution === 'exempted_channel' && flag.newsletterJid &&
                !rule.exemptChannels.includes(flag.newsletterJid)) {
              return { ...rule, exemptChannels: [...rule.exemptChannels, flag.newsletterJid] };
            }
            return rule;
          }),
        });
      }
      await api.resolveGroupAntiForwardFlag(flag.id, resolution);
      setFlags((previous) => previous.filter((entry) => entry.id !== flag.id));
    } catch {
      setFlagsError(tr('تعذر حسم البلاغ، جرّب تاني.', 'Could not resolve the flag; try again.'));
    } finally {
      setBusyFlag('');
    }
  };

  const when = (timestamp: number) =>
    new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp);

  return (
    <section className="wa-ps-card">
      <div className="wa-ps-card-head"><div>
        <h2>{tr('حارس إعادة التوجيه في المجموعات', 'Group anti-forward guard')}</h2>
        <p>{tr('منشورات القنوات المعاد توجيهها في المجموعات المفعّلة بتتحول لبلاغات تراجعها بنفسك. مفيش حذف ولا كتم ولا رسائل بتتبعت. مقفول افتراضياً.', 'Forwarded newsletter posts in opted-in groups become review flags for you. Nothing is deleted, muted, or sent. Off by default.')}</p>
      </div></div>
      <div className="wa-ps-section-body">
        <label className="wa-ps-switch-row" htmlFor="wa-ps-anti-forward" aria-labelledby="wa-ps-anti-forward-label">
          <span>
            <strong id="wa-ps-anti-forward-label">{tr('تفعيل الحارس', 'Enable the guard')}</strong>
            <small>{tr('إيقافه بيرجع السلوك الحالي فوراً، وكل مجموعة لازم تتفعّل لوحدها تحت', 'Turning it off restores current behavior immediately; each group opts in below')}</small>
          </span>
          <input id="wa-ps-anti-forward" type="checkbox" role="switch" aria-checked={config.enabled}
            checked={config.enabled} onChange={(event) => onChange({ enabled: event.target.checked })} />
        </label>
        {config.groups.map((rule, index) => (
          <fieldset className="wa-ps-field" key={rowKeys[index] ?? rule.groupId}>
            <legend>{tr(`مجموعة ${index + 1}`, `Group ${index + 1}`)}</legend>
            <label className="wa-ps-field"><span>{tr('معرّف المجموعة', 'Group id')}</span>
              <input dir="ltr" type="text" value={rule.groupId} placeholder="120363000000000001@g.us"
                onChange={(event) => setRule(index, { groupId: event.target.value.trim() })} /></label>
            <label className="wa-ps-field"><span>{tr('الوضع', 'Mode')}</span>
              <select value={rule.mode}
                onChange={(event) => setRule(index, { mode: event.target.value === 'sales-guard' ? 'sales-guard' : 'flag' })}>
                <option value="flag">{tr('بلّغ عن كل منشور قناة معاد توجيهه', 'Flag every forwarded newsletter post')}</option>
                <option value="sales-guard">{tr('بلّغ بس لو فيه إشارات بيع مجمعة (سعر + دعوة للشراء مثلاً)', 'Flag only with a sales-signal combination (e.g. price + call to action)')}</option>
              </select></label>
            <label className="wa-ps-field"><span>{tr('مرسلون مستثنون (أرقام أو JID، مفصولة بمسافة)', 'Exempt senders (numbers or JIDs, space-separated)')}</span>
              <input dir="ltr" type="text" value={rule.exemptSenders.join(' ')}
                onChange={(event) => setRule(index, { exemptSenders: parseList(event.target.value) })} /></label>
            <label className="wa-ps-field"><span>{tr('قنوات مستثناة (JID القناة، مفصولة بمسافة)', 'Exempt channels (newsletter JIDs, space-separated)')}</span>
              <input dir="ltr" type="text" value={rule.exemptChannels.join(' ')}
                onChange={(event) => setRule(index, { exemptChannels: parseList(event.target.value) })} /></label>
            <button type="button" onClick={() => {
              setRowKeys((keys) => keys.filter((_, i) => i !== index));
              onChange({ groups: config.groups.filter((_, i) => i !== index) });
            }}>
              {tr('إلغاء تفعيل المجموعة دي', 'Remove this group')}
            </button>
          </fieldset>
        ))}
        <button type="button" disabled={config.groups.length >= 100}
          onClick={() => {
            setRowKeys((keys) => [...keys, crypto.randomUUID()]);
            onChange({ groups: [...config.groups, { groupId: '', mode: 'flag', exemptSenders: [], exemptChannels: [] }] });
          }}>
          {tr('تفعيل مجموعة', 'Opt in a group')}
        </button>
        <div className="wa-ps-call-list">
          <h4>{tr('بلاغات مستنية مراجعتك', 'Flags awaiting your review')} ({flags.length})</h4>
          {flagsError && <p className="wa-ps-call-empty">{flagsError}</p>}
          {!flagsError && flags.length === 0 && (
            <p className="wa-ps-call-empty">{tr('مفيش بلاغات مفتوحة.', 'No open flags.')}</p>
          )}
          <ul className="wa-ps-call-list">
            {flags.map((flag) => (
              <li className="wa-ps-call-row" key={flag.id}>
                <span>
                  <strong dir="auto">{flag.newsletterName ?? flag.newsletterJid ?? tr('قناة', 'Newsletter')}</strong>
                  {' · '}<span dir="ltr">{flag.chatId}</span>
                  {' · '}{flag.mode === 'sales-guard'
                    ? tr(`إشارات بيع: ${flag.signals.join(', ')}`, `Sales signals: ${flag.signals.join(', ')}`)
                    : tr('منشور قناة معاد توجيهه', 'Forwarded newsletter post')}
                  {' · '}{when(flag.createdAt)}
                </span>
                <span>
                  <button type="button" disabled={busyFlag === flag.id}
                    onClick={() => void resolve(flag, 'dismissed')}>{tr('تجاهل', 'Dismiss')}</button>
                  <button type="button" disabled={busyFlag === flag.id}
                    onClick={() => void resolve(flag, 'exempted_sender')}>{tr('استثناء المرسل', 'Exempt sender')}</button>
                  {flag.newsletterJid && (
                    <button type="button" disabled={busyFlag === flag.id}
                      onClick={() => void resolve(flag, 'exempted_channel')}>{tr('استثناء القناة', 'Exempt channel')}</button>
                  )}
                </span>
              </li>
            ))}
          </ul>
          <small>{tr('الاستثناء بيتحفظ مع حفظ الإعدادات؛ حسم البلاغ بيتم فوراً.', 'Exemptions save with the settings; resolving a flag is immediate.')}</small>
        </div>
      </div>
    </section>
  );
}
