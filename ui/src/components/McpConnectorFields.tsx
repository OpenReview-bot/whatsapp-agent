import { CheckCircle2 } from 'lucide-react';
import {
  asMcpApprovalPolicy,
  asMcpAuthMode,
  asMcpTransport,
  type McpApprovalPolicy,
  type McpAuthMode,
  type McpConnectorFieldSpec,
  type McpConnectorPreset,
  type McpTestResult,
  type McpTransportType,
  type SafeMcpConnectionSummary,
} from '../api/external-mcp';
import { useLocale } from '../locale-context';

const CATEGORY_LABELS: Record<McpConnectorPreset['category'], [string, string]> = {
  ecommerce: ['متاجر', 'E-commerce'],
  productivity: ['إنتاجية', 'Productivity'],
  crm: ['تطبيقات و CRM', 'Apps & CRM'],
  developer: ['تطوير', 'Developer'],
  custom: ['مخصص', 'Custom'],
};

const CLAUDE_JSON_PLACEHOLDER = `{
  "mcpServers": {
    "zapier": {
      "url": "https://mcp.zapier.com/api/v1/connect",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}`;

export function ApprovalPolicySelect({ value, onChange }: { value: McpApprovalPolicy; onChange: (next: McpApprovalPolicy) => void }) {
  const { tr } = useLocale();
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="font-medium">{tr('سياسة الموافقة (Copilot)', 'Approval policy (Copilot)')}</span>
      <select
        value={value}
        onChange={(e) => {
          const next = asMcpApprovalPolicy(e.target.value);
          if (next) onChange(next);
        }}
        className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm"
      >
        <option value="write_only">{tr('أدوات الكتابة فقط (موصى به)', 'Write actions only (Recommended)')}</option>
        <option value="always_ask">{tr('اسأل المالك دائمًا', 'Always ask owner')}</option>
        <option value="auto_approve">{tr('موافقة تلقائية (ما عدا الخطيرة)', 'Auto-approve (except destructive)')}</option>
      </select>
    </label>
  );
}

export function PresetPickerGrid({ presets, selectedPresetId, onSelect }: { presets: McpConnectorPreset[]; selectedPresetId: string; onSelect: (preset: McpConnectorPreset) => void }) {
  const { tr } = useLocale();
  return (
    <section className="mb-4">
      <p className="mb-2 text-xs font-medium opacity-80">{tr('اختار المنصة أو البروتوكول', 'Choose a platform or protocol')}</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {presets.map((item) => {
          const active = item.id === selectedPresetId;
          const cat = CATEGORY_LABELS[item.category];
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(item)}
              className={`flex flex-col items-start rounded-lg border px-3 py-2 text-start text-xs transition ${
                active ? 'border-[var(--accent,#0f766e)] bg-black/5 font-semibold' : 'border-[var(--border)] hover:bg-black/5'
              }`}
            >
              <span>{tr(item.nameAr, item.nameEn)}</span>
              <span className="mt-0.5 opacity-65">{tr(cat[0], cat[1])}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function JsonPasteForm({
  approvalPolicy,
  onApprovalPolicyChange,
  jsonPayload,
  onJsonChange,
  error,
}: {
  approvalPolicy: McpApprovalPolicy;
  onApprovalPolicyChange: (next: McpApprovalPolicy) => void;
  jsonPayload: string;
  onJsonChange: (next: string) => void;
  error: string | null;
}) {
  const { tr } = useLocale();
  return (
    <div className="flex flex-col gap-3">
      <ApprovalPolicySelect value={approvalPolicy} onChange={onApprovalPolicyChange} />
      <label className="flex flex-col gap-1 text-xs">
        <span className="font-medium">{tr('إعدادات mcpServers بصيغة Claude Desktop JSON', 'Claude Desktop mcpServers JSON config')}</span>
        <textarea
          dir="ltr"
          rows={9}
          value={jsonPayload}
          onChange={(e) => onJsonChange(e.target.value)}
          placeholder={CLAUDE_JSON_PLACEHOLDER}
          className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-2 font-mono text-xs"
        />
      </label>
      {error && <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>}
    </div>
  );
}

function PresetFieldInput({
  field,
  value,
  editing,
  onChange,
}: {
  field: McpConnectorFieldSpec;
  value: string;
  editing?: SafeMcpConnectionSummary | null;
  onChange: (value: string) => void;
}) {
  const { tr } = useLocale();
  const placeholder = editing?.hasSecrets && field.secret
    ? tr('محفوظ بأمان (••••••••) — سيبه فاضي للإبقاء عليه', 'Saved securely (••••••••) — leave blank to keep')
    : field.placeholder;
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="font-medium">{tr(field.labelAr, field.labelEn)}</span>
      {field.kind === 'select' ? (
        <select value={value || field.options?.[0]?.value || ''} onChange={(e) => onChange(e.target.value)} className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm">
          {(field.options ?? []).map((opt) => (
            <option key={opt.value} value={opt.value}>{tr(opt.labelAr, opt.labelEn)}</option>
          ))}
        </select>
      ) : field.target === 'args' ? (
        // One argument per line, so an argument with a space (a path, a phrase) stays one argument.
        <textarea dir="ltr" rows={3} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder?.split(' ').join('\n')} className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm" />
      ) : (
        <input
          type={field.kind === 'password' ? 'password' : 'text'}
          dir="ltr"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm"
        />
      )}
      {(field.helpAr || field.helpEn) && <span className="opacity-70">{tr(field.helpAr ?? '', field.helpEn ?? '')}</span>}
    </label>
  );
}

function PresetOperatorNotice({ preset }: { preset?: McpConnectorPreset }) {
  const { tr } = useLocale();
  if (!preset) return null;
  return (
    <>
      <p className="text-xs opacity-80">{tr(preset.descriptionAr, preset.descriptionEn)}</p>
      {preset.id === 'salla-partners' && (
        <p className="rounded-md border border-[var(--border)] bg-black/5 px-3 py-2 text-xs leading-relaxed">
          {tr(
            'ملاحظة: Salla Partners MCP (OAuth 2.1) يربطك ببوابة شركاء سلة لإدارة التطبيقات والأحداث والـ Snippets والصلاحيات والشحن والإعدادات، وهو يكمّل موصّل متجر سلة (Merchant API) المدمج. تأكد من ضبط PUBLIC_BASE_URL لاستقبال OAuth callback في السحابة، مع إعادة مصادقة الجلسة تقريبًا كل 14 يومًا.',
            'Note: Salla Partners MCP (OAuth 2.1) connects to the Salla Partners Portal (apps, events, snippets, scopes, shipping, and settings), complementing the built-in Salla Store (Merchant API) connector. Ensure PUBLIC_BASE_URL is configured for cloud OAuth callbacks; sessions refresh/re-auth roughly every 14 days.',
          )}
        </p>
      )}
    </>
  );
}

export function ConnectorCredentialFields(props: {
  preset?: McpConnectorPreset;
  editing?: SafeMcpConnectionSummary | null;
  name: string;
  setName: (v: string) => void;
  transport: McpTransportType;
  setTransport: (v: McpTransportType) => void;
  authMode: McpAuthMode;
  setAuthMode: (v: McpAuthMode) => void;
  approvalPolicy: McpApprovalPolicy;
  setApprovalPolicy: (v: McpApprovalPolicy) => void;
  fieldValues: Record<string, string>;
  setFieldValue: (key: string, value: string) => void;
  extraHeaders: string;
  setExtraHeaders: (v: string) => void;
  error: string | null;
  testResult: McpTestResult | null;
}) {
  const { tr } = useLocale();
  const { preset, editing, transport, authMode } = props;
  const visibleFields = (preset?.fields ?? []).filter((field) => {
    if (transport === 'builtin' && field.target === 'url') return false;
    if (transport !== 'builtin' && field.target === 'connectorConfig') return false;
    if (transport === 'stdio' && (field.target === 'url' || field.target === 'bearerToken' || field.target === 'header')) return false;
    return true;
  });
  // A remote bearer connection needs a token field even when the preset's own credential field
  // only applies to its builtin transport (Salla, WooCommerce over streamable-http).
  const needsBearerField = transport !== 'stdio' && transport !== 'builtin' && authMode === 'bearer'
    && !visibleFields.some((field) => field.target === 'bearerToken');
  const fields: McpConnectorFieldSpec[] = needsBearerField
    ? [...visibleFields, { key: 'bearerToken', labelAr: 'Bearer Token', labelEn: 'Bearer token', kind: 'password', secret: true, target: 'bearerToken' }]
    : visibleFields;
  return (
    <div className="flex flex-col gap-3">
      <PresetOperatorNotice preset={preset} />
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">{tr('اسم الاتصال (فريد)', 'Connection name (unique)')}</span>
          <input dir="ltr" value={props.name} onChange={(e) => props.setName(e.target.value)} placeholder="zapier" className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">{tr('طريقة النقل', 'Transport')}</span>
          <select value={transport} onChange={(e) => { const n = asMcpTransport(e.target.value); if (n) props.setTransport(n); }} className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm">
            {(preset?.supportedTransports ?? ['streamable-http', 'sse', 'stdio', 'builtin']).map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {transport !== 'stdio' && (
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium">{tr('طريقة المصادقة', 'Authentication mode')}</span>
            <select value={authMode} onChange={(e) => { const n = asMcpAuthMode(e.target.value); if (n) props.setAuthMode(n); }} className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-sm">
              {(preset?.supportedAuthModes ?? ['none', 'bearer', 'headers', 'oauth2']).map((m) => (
                <option key={m} value={m}>{m === 'oauth2' ? (preset?.id === 'salla-partners' ? 'OAuth 2.1 (PKCE)' : 'OAuth 2.0 (PKCE)') : m === 'bearer' ? 'Bearer Token' : m === 'headers' ? 'API Key / Headers' : tr('بدون مصادقة', 'None')}</option>
              ))}
            </select>
          </label>
        )}
        <ApprovalPolicySelect value={props.approvalPolicy} onChange={props.setApprovalPolicy} />
      </div>
      {fields.map((field) => (
        <PresetFieldInput key={field.key} field={field} value={props.fieldValues[field.key] ?? ''} editing={editing} onChange={(v) => props.setFieldValue(field.key, v)} />
      ))}
      {transport !== 'stdio' && transport !== 'builtin' && authMode === 'headers' && (
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">{tr('Headers إضافية (Header: Value في كل سطر)', 'Extra headers (Header: Value per line)')}</span>
          <textarea dir="ltr" rows={2} value={props.extraHeaders} onChange={(e) => props.setExtraHeaders(e.target.value)} placeholder="x-api-key: ..." className="rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1.5 text-xs" />
        </label>
      )}
      {props.error && <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">{props.error}</p>}
      {props.testResult && (
        <output className="flex items-start gap-2 rounded-md border border-[var(--border)] px-3 py-2 text-xs">
          <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
          <span>{props.testResult.ok ? tr(`الاتصال نجح! تم اكتشاف ${props.testResult.tools.length} أداة و ${props.testResult.resources.length} مصدر.`, `Connection succeeded! Discovered ${props.testResult.tools.length} tool(s) and ${props.testResult.resources.length} resource(s).`) : (props.testResult.error ?? tr('فشل الاختبار.', 'Test failed.'))}</span>
        </output>
      )}
    </div>
  );
}
