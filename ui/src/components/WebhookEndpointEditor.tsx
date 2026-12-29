import { useState } from 'react';
import type {
  NormalizedEventType,
  SafeWebhookEndpointSummary,
  WebhookEventRule,
  WebhookEventRulesMap,
  WebhookSourcePreset,
} from '../api/inbound-webhooks';
import { useLocale } from '../locale-context';

const EDITABLE_EVENTS: Array<{ key: NormalizedEventType; labelAr: string; labelEn: string }> = [
  { key: 'order.created', labelAr: 'تأكيد الطلب والدفع عند الاستلام', labelEn: 'Order Confirmation / COD Verification' },
  { key: 'cart.abandoned', labelAr: 'استرجاع السلات المتروكة', labelEn: 'Abandoned Cart Recovery' },
  { key: 'order.shipped', labelAr: 'تحديث الشحن والتتبع', labelEn: 'Order Shipped / Tracking' },
];

const EMPTY_RULE: WebhookEventRule = {
  enabled: true,
  delaySeconds: 0,
  mode: 'template',
  templateAr: '',
  templateEn: '',
  codConfirmEnabled: true,
};

function TemplateTextPair({
  labelAr,
  labelEn,
  valueAr,
  valueEn,
  onChangeAr,
  onChangeEn,
}: {
  labelAr: string;
  labelEn: string;
  valueAr: string;
  valueEn: string;
  onChangeAr: (value: string) => void;
  onChangeEn: (value: string) => void;
}) {
  return (
    <div className="grid gap-2 md:grid-cols-2">
      <label className="flex flex-col gap-1 text-xs">
        <span>{labelAr}</span>
        <textarea dir="rtl" rows={3} value={valueAr} onChange={(e) => onChangeAr(e.target.value)} className="rounded border border-[var(--border)] p-2 text-sm" />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span>{labelEn}</span>
        <textarea dir="ltr" rows={3} value={valueEn} onChange={(e) => onChangeEn(e.target.value)} className="rounded border border-[var(--border)] p-2 text-sm" />
      </label>
    </div>
  );
}

function EventRuleControls({
  eventKey,
  rule,
  onChange,
}: {
  eventKey: NormalizedEventType;
  rule: WebhookEventRule;
  onChange: (next: WebhookEventRule) => void;
}) {
  const { tr } = useLocale();
  return (
    <div className="flex flex-wrap items-center gap-4 text-sm">
      <label className="flex items-center gap-1.5">
        <input type="checkbox" checked={rule.enabled} onChange={(e) => onChange({ ...rule, enabled: e.target.checked })} />
        {tr('مفعّل', 'Enabled')}
      </label>
      <label className="flex items-center gap-1.5">
        <span>{tr('التأخير (ثانية)', 'Delay (sec)')}</span>
        <input
          type="number"
          min={0}
          max={604800}
          value={rule.delaySeconds}
          onChange={(e) => onChange({ ...rule, delaySeconds: Math.max(0, Number(e.target.value) || 0) })}
          className="w-24 rounded border border-[var(--border)] px-2 py-1 text-sm"
        />
      </label>
      <label className="flex items-center gap-1.5">
        <span>{tr('الوضع', 'Mode')}</span>
        <select value={rule.mode} onChange={(e) => onChange({ ...rule, mode: e.target.value === 'ai_draft' ? 'ai_draft' : 'template' })} className="rounded border border-[var(--border)] px-2 py-1 text-sm">
          <option value="template">{tr('قالب مباشر', 'Template')}</option>
          <option value="ai_draft">{tr('صياغة ذكية بالذكاء الاصطناعي', 'AI Personalized Draft')}</option>
        </select>
      </label>
      {eventKey === 'order.created' && (
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={rule.codConfirmEnabled !== false} onChange={(e) => onChange({ ...rule, codConfirmEnabled: e.target.checked })} />
          {tr('تأكيد الدفع عند الاستلام (COD)', 'COD Verification')}
        </label>
      )}
    </div>
  );
}

function EventRuleFields({
  eventKey,
  label,
  rule,
  onChange,
}: {
  eventKey: NormalizedEventType;
  label: string;
  rule: WebhookEventRule;
  onChange: (next: WebhookEventRule) => void;
}) {
  const { tr } = useLocale();
  return (
    <fieldset className="flex flex-col gap-2 rounded-md border border-[var(--border)] p-3">
      <legend className="px-1 text-sm font-semibold">{label}</legend>
      <EventRuleControls eventKey={eventKey} rule={rule} onChange={onChange} />
      <TemplateTextPair
        labelAr={tr('قالب العربية', 'Arabic Template')}
        labelEn={tr('قالب الإنجليزية', 'English Template')}
        valueAr={rule.templateAr}
        valueEn={rule.templateEn}
        onChangeAr={(templateAr) => onChange({ ...rule, templateAr })}
        onChangeEn={(templateEn) => onChange({ ...rule, templateEn })}
      />
      {eventKey === 'order.created' && rule.codConfirmEnabled !== false && (
        <TemplateTextPair
          labelAr={tr('قالب الدفع عند الاستلام (عربي)', 'COD Template (AR)')}
          labelEn={tr('قالب الدفع عند الاستلام (إنجليزي)', 'COD Template (EN)')}
          valueAr={rule.codTemplateAr ?? ''}
          valueEn={rule.codTemplateEn ?? ''}
          onChangeAr={(codTemplateAr) => onChange({ ...rule, codTemplateAr })}
          onChangeEn={(codTemplateEn) => onChange({ ...rule, codTemplateEn })}
        />
      )}
    </fieldset>
  );
}

function EndpointIdentityFields({
  name,
  hmacSecret,
  hasHmacSecret,
  signatureHeader,
  onNameChange,
  onHmacChange,
}: {
  name: string;
  hmacSecret: string;
  hasHmacSecret: boolean;
  signatureHeader?: string;
  onNameChange: (v: string) => void;
  onHmacChange: (v: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <label className="flex flex-col gap-1 text-sm">
        <span>{tr('الاسم', 'Endpoint Name')}</span>
        <input type="text" value={name} onChange={(e) => onNameChange(e.target.value)} className="rounded border border-[var(--border)] px-2.5 py-1.5 text-sm" />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span>
          {tr('مفتاح التوقيع HMAC (اختياري)', 'HMAC Signing Secret (optional)')}
          {signatureHeader ? ` · ${signatureHeader}` : ''}
        </span>
        <input
          type="password"
          value={hmacSecret}
          placeholder={hasHmacSecret ? '••••••••' : tr('اتركه فارغاً بدون تغيير', 'Leave blank to keep unchanged')}
          onChange={(e) => onHmacChange(e.target.value)}
          className="rounded border border-[var(--border)] px-2.5 py-1.5 text-sm"
        />
      </label>
    </div>
  );
}

function SamplePayloadPreview({ preset }: { preset?: WebhookSourcePreset }) {
  const { tr } = useLocale();
  if (!preset) return null;
  return (
    <details className="rounded border border-[var(--border)] p-2 text-xs">
      <summary className="cursor-pointer font-medium">
        {tr('معاينة JSON التجريبي', 'Sample JSON Payload Preview')} ({preset.nameEn})
      </summary>
      <pre dir="ltr" className="mt-2 overflow-x-auto rounded bg-black/5 p-2 text-xs">
        {JSON.stringify(preset.samplePayload, null, 2)}
      </pre>
    </details>
  );
}

export function WebhookEndpointEditor({
  endpoint,
  preset,
  busy,
  onSave,
  onClose,
}: {
  endpoint: SafeWebhookEndpointSummary;
  preset?: WebhookSourcePreset;
  busy: boolean;
  onSave: (patch: { name: string; hmacSecret?: string; eventRules: WebhookEventRulesMap }) => void;
  onClose: () => void;
}) {
  const { tr } = useLocale();
  const [name, setName] = useState(endpoint.name);
  const [hmacSecret, setHmacSecret] = useState('');
  const [rules, setRules] = useState<WebhookEventRulesMap>(() => ({ ...endpoint.eventRules }));

  const handleSubmit = () => {
    const patch: { name: string; hmacSecret?: string; eventRules: WebhookEventRulesMap } = {
      name: name.trim() || endpoint.name,
      eventRules: rules,
    };
    if (hmacSecret.trim()) patch.hmacSecret = hmacSecret.trim();
    onSave(patch);
  };

  return (
    <section className="flex flex-col gap-3 rounded-md border border-[var(--border)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">
          {tr('إعدادات الـ Webhook وقوالب الرسائل', 'Webhook Settings & Templates')}: <bdi dir="auto">{endpoint.name}</bdi>
        </h3>
        <button type="button" onClick={onClose} className="rounded border border-[var(--border)] px-3 py-1 text-sm">
          {tr('إغلاق', 'Close')}
        </button>
      </div>
      <EndpointIdentityFields
        name={name}
        hmacSecret={hmacSecret}
        hasHmacSecret={endpoint.hasHmacSecret}
        signatureHeader={preset?.signatureHeader}
        onNameChange={setName}
        onHmacChange={setHmacSecret}
      />
      <p className="text-xs opacity-80">
        {tr('المتغيرات المتاحة:', 'Variables:')}{' '}
        <code dir="ltr">{'{{customerName}} {{referenceNumber}} {{totalAmount}} {{currency}} {{itemsSummary}} {{checkoutOrTrackingUrl}}'}</code>
      </p>
      <div className="flex flex-col gap-3">
        {EDITABLE_EVENTS.map((item) => (
          <EventRuleFields
            key={item.key}
            eventKey={item.key}
            label={tr(item.labelAr, item.labelEn)}
            rule={rules[item.key] ?? EMPTY_RULE}
            onChange={(next) => setRules((prev) => ({ ...prev, [item.key]: next }))}
          />
        ))}
      </div>
      <SamplePayloadPreview preset={preset} />
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={handleSubmit} className="rounded-md bg-[#0f766e] px-4 py-1.5 text-sm font-medium text-white disabled:opacity-60">
          {tr('حفظ التغييرات', 'Save changes')}
        </button>
      </div>
    </section>
  );
}
