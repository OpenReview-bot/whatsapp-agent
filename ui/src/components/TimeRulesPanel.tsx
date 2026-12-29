import { useEffect, useState, type FormEvent } from 'react';
import {
  CONTACT_STAGES, SALES_STAGES, timeRulesApi,
  type TimeActionInput, type TimeConditionInput, type TimeRuleView,
} from '../api/time-rules';
import { useLocale } from '../locale-context';
import {
  CONTACT_STAGE_LABELS, SALES_STAGE_LABELS, describeAction, describeCondition, isContactStage, isSalesStage, pair,
} from './time-rules-labels';

type ConditionType = TimeConditionInput['type'];
type ActionType = TimeActionInput['type'];

const emptyForm = { name: '', conditionType: 'no_customer_message' as ConditionType, salesStage: 'closing', amount: '7', actionType: 'notify_owner' as ActionType, actionValue: '', contactStage: 'lead', enabled: false };

function buildRule(form: typeof emptyForm): { condition: TimeConditionInput; action: TimeActionInput } | undefined {
  const amount = Number(form.amount);
  if (!Number.isInteger(amount) || amount < 1) return undefined;
  const condition: TimeConditionInput | undefined = form.conditionType === 'deal_stage_age'
    ? (isSalesStage(form.salesStage) ? { type: 'deal_stage_age', stage: form.salesStage, hours: amount } : undefined)
    : { type: form.conditionType, days: amount };
  const value = form.actionValue.trim();
  let action: TimeActionInput | undefined;
  if (form.actionType === 'notify_owner') action = value ? { type: 'notify_owner', title: value } : undefined;
  else if (form.actionType === 'add_tag') action = value ? { type: 'add_tag', tagName: value } : undefined;
  else action = isContactStage(form.contactStage) ? { type: 'set_stage', stage: form.contactStage } : undefined;
  return condition && action ? { condition, action } : undefined;
}

/**
 * #926: the owner's time rules. A rule watches how long something has been true for a contact and
 * then does one internal step: a notice for the owner, a tag or a contact stage. No rule messages a
 * customer, and a new rule stays off until the owner turns it on.
 */
export function TimeRulesPanel() {
  const { tr } = useLocale();
  const [rules, setRules] = useState<TimeRuleView[]>([]);
  const [maxRules, setMaxRules] = useState(0);
  const [form, setForm] = useState(emptyForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const fetchRules = async () => {
      try {
        const data = await timeRulesApi.list(controller.signal);
        if (controller.signal.aborted) return;
        setRules(data.rules);
        setMaxRules(data.maxRules);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void fetchRules();
    return () => controller.abort();
  }, []);

  const run = async (step: () => Promise<(current: TimeRuleView[]) => TimeRuleView[]>) => {
    setBusy(true);
    setError('');
    try { const change = await step(); setRules(change); } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildRule(form);
    if (!form.name.trim() || !built) {
      setError(tr('اكتب اسم القاعدة ورقم صحيح وقيمة للإجراء', 'Give the rule a name, a whole number and a value for the action'));
      return;
    }
    void run(async () => {
      const rule = await timeRulesApi.create({ name: form.name.trim(), enabled: form.enabled, condition: built.condition, actions: [built.action] });
      setForm(emptyForm);
      return (current) => [...current, rule];
    });
  };

  const field = <K extends keyof typeof emptyForm>(key: K, value: (typeof emptyForm)[K]) => setForm((current) => ({ ...current, [key]: value }));

  return <section className="crm-integration" aria-label={tr('قواعد الوقت', 'Time rules')}>
    <div className="crm-section-heading"><div>
      <h3>{tr('قواعد الوقت', 'Time rules')}</h3>
      <p>{tr('القاعدة بتتفحص كل 15 دقيقة لما تكون شغالة على السيرفر، وبتعمل خطوة داخلية بس. ما فيش قاعدة بتبعت رسالة للعميل.',
        'Rules are checked every 15 minutes when time rules are on for this install, and only take internal steps. No rule messages a customer.')}</p>
    </div></div>
    {error && <p className="bb-error" role="alert">{error}</p>}
    {rules.length === 0
      ? <p>{tr('مفيش قواعد لسه.', 'No rules yet.')}</p>
      : <ul className="crm-list">{rules.map((rule) => <li key={rule.id}>
        <strong>{rule.name}</strong> · {rule.enabled ? tr('شغالة', 'On') : tr('مقفولة', 'Off')}
        <div>{describeCondition(rule.condition, tr)}</div>
        <div>{rule.actions.map((action) => describeAction(action, tr)).join(' · ')}</div>
        <button type="button" className="bb-button" disabled={busy} onClick={() => void run(async () => {
          const saved = await timeRulesApi.setEnabled(rule, !rule.enabled);
          return (current) => current.map((item) => (item.id === saved.id ? saved : item));
        })}>
          {rule.enabled ? tr('اقفلها', 'Turn off') : tr('شغّلها', 'Turn on')}
        </button>{' '}
        <button type="button" className="bb-button" disabled={busy} onClick={() => void run(async () => {
          await timeRulesApi.remove(rule.id);
          return (current) => current.filter((item) => item.id !== rule.id);
        })}>{tr('امسح', 'Delete')}</button>
      </li>)}</ul>}
    {rules.length < maxRules && <form onSubmit={submit} className="crm-form">
      <label>{tr('اسم القاعدة', 'Rule name')}<input value={form.name} maxLength={80} onChange={(e) => field('name', e.target.value)} /></label>
      <label>{tr('لما', 'When')}<select value={form.conditionType} onChange={(e) => field('conditionType', e.target.value === 'deal_stage_age' || e.target.value === 'no_purchase' ? e.target.value : 'no_customer_message')}>
        <option value="no_customer_message">{tr('العميل ما بعتش رسالة من كام يوم', 'No customer message for N days')}</option>
        <option value="no_purchase">{tr('ما فيش شراء من كام يوم', 'No purchase for N days')}</option>
        <option value="deal_stage_age">{tr('صفقة واقفة في مرحلة كام ساعة', 'A deal in one stage for N hours')}</option>
      </select></label>
      {form.conditionType === 'deal_stage_age' && <label>{tr('المرحلة', 'Stage')}<select value={form.salesStage} onChange={(e) => field('salesStage', e.target.value)}>
        {SALES_STAGES.map((stage) => <option key={stage} value={stage}>{pair(SALES_STAGE_LABELS, stage, tr)}</option>)}
      </select></label>}
      <label>{form.conditionType === 'deal_stage_age' ? tr('عدد الساعات', 'Hours') : tr('عدد الأيام', 'Days')}
        <input type="number" min={1} value={form.amount} onChange={(e) => field('amount', e.target.value)} /></label>
      <label>{tr('اعمل', 'Then')}<select value={form.actionType} onChange={(e) => field('actionType', e.target.value === 'add_tag' || e.target.value === 'set_stage' ? e.target.value : 'notify_owner')}>
        <option value="notify_owner">{tr('نبّهني', 'Tell me')}</option>
        <option value="add_tag">{tr('أضف وسم', 'Add a tag')}</option>
        <option value="set_stage">{tr('غيّر مرحلة العميل', 'Move the contact to a stage')}</option>
      </select></label>
      {form.actionType === 'set_stage'
        ? <label>{tr('المرحلة الجديدة', 'New stage')}<select value={form.contactStage} onChange={(e) => field('contactStage', e.target.value)}>
          {CONTACT_STAGES.map((stage) => <option key={stage} value={stage}>{pair(CONTACT_STAGE_LABELS, stage, tr)}</option>)}
        </select></label>
        : <label>{form.actionType === 'notify_owner' ? tr('نص التنبيه', 'Notice text') : tr('اسم الوسم', 'Tag name')}
          <input value={form.actionValue} maxLength={form.actionType === 'notify_owner' ? 140 : 40} onChange={(e) => field('actionValue', e.target.value)} /></label>}
      <label><input type="checkbox" checked={form.enabled} onChange={(e) => field('enabled', e.target.checked)} /> {tr('شغّلها على طول', 'Turn it on now')}</label>
      <button type="submit" className="bb-button" disabled={busy}>{tr('احفظ القاعدة', 'Save rule')}</button>
    </form>}
  </section>;
}
