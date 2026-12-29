import { useState } from 'react';
import { Loader2, ShieldCheck } from 'lucide-react';
import {
  externalMcpApi,
  type McpApprovalPolicy,
  type McpAuthMode,
  type McpConnectorPreset,
  type McpTestResult,
  type McpTransportType,
  type SafeMcpConnectionSummary,
  type UpsertMcpServerPayload,
} from '../api/external-mcp';
import { useLocale } from '../locale-context';
import { ConnectorCredentialFields, JsonPasteForm, PresetPickerGrid } from './McpConnectorFields';
import { ToolDialog } from './ToolDialog';

interface McpConnectorDialogProps {
  presets: McpConnectorPreset[];
  editing?: SafeMcpConnectionSummary | null;
  initialPresetId?: string;
  initialMode?: 'form' | 'json';
  onClose: () => void;
  onSaved: () => void;
}

/** One argument per line keeps spaces inside an argument, such as a path with a space. */
function splitArgLines(raw: string | undefined): string[] | undefined {
  const args = (raw ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  return args.length > 0 ? args : undefined;
}

/** Saved non-secret connector settings (region, store URL); masked secrets stay blank. */
function savedConnectorFields(editing: SafeMcpConnectionSummary): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(editing.maskedConfig?.connectorConfig ?? {})) {
    if (value && !value.includes('••••')) out[key] = value;
  }
  return out;
}

/** A saved connection with no preset opens on the custom preset that matches its transport. */
function fallbackPresetId(editing: SafeMcpConnectionSummary | null | undefined): string | undefined {
  if (!editing || editing.presetId) return editing?.presetId;
  return editing.transport === 'stdio' ? 'custom-stdio' : 'custom-http';
}

function buildConnectorPayload(input: {
  editing?: SafeMcpConnectionSummary | null;
  preset?: McpConnectorPreset;
  name: string;
  transport: McpTransportType;
  authMode: McpAuthMode;
  approvalPolicy: McpApprovalPolicy;
  fieldValues: Record<string, string>;
  extraHeaders: string;
}): UpsertMcpServerPayload {
  const headers: Record<string, string> = {};
  const connectorConfig: Record<string, string> = {};
  let url = input.fieldValues.url?.trim() || undefined;
  let command = input.fieldValues.command?.trim() || undefined;
  let args = splitArgLines(input.fieldValues.args);
  let bearerToken = input.fieldValues.bearerToken?.trim() || undefined;

  for (const field of input.preset?.fields ?? []) {
    const val = input.fieldValues[field.key]?.trim();
    if (!val) continue;
    if (field.target === 'url') url = val;
    else if (field.target === 'command') command = val;
    else if (field.target === 'args') args = splitArgLines(val);
    else if (field.target === 'bearerToken') bearerToken = val;
    else if (field.target === 'header' && field.headerName) headers[field.headerName] = val;
    else if (field.target === 'connectorConfig') connectorConfig[field.key] = val;
  }
  // Typed only in headers mode; a value left over from another preset or mode is never sent.
  for (const line of input.authMode === 'headers' ? input.extraHeaders.split('\n') : []) {
    const idx = line.indexOf(':');
    if (idx > 0 && line.slice(0, idx).trim() && line.slice(idx + 1).trim()) {
      headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  const hasSecrets = Boolean(bearerToken || Object.keys(headers).length > 0 || Object.keys(connectorConfig).length > 0);
  const payload: UpsertMcpServerPayload = {
    name: input.name.trim(), presetId: input.preset?.id, transport: input.transport,
    authMode: input.authMode, approvalPolicy: input.approvalPolicy, enabled: true,
    // A stdio edit that clears every argument sends [] so PATCH clears them; undefined would keep them.
    url, command, args: args ?? (input.editing && input.transport === 'stdio' ? [] : undefined),
    defaultRisk: 'mutating', toolPolicies: input.editing?.toolPolicies ?? input.preset?.defaultToolPolicies,
  };
  if (input.editing) payload.id = input.editing.id;
  if (hasSecrets) {
    payload.secrets = {};
    if (bearerToken) payload.secrets.bearerToken = bearerToken;
    if (Object.keys(headers).length > 0) payload.secrets.headers = headers;
    if (Object.keys(connectorConfig).length > 0) payload.secrets.connectorConfig = connectorConfig;
  }
  return payload;
}

export function McpConnectorDialog({ presets, editing, initialPresetId, initialMode = 'form', onClose, onSaved }: McpConnectorDialogProps) {
  const { tr } = useLocale();
  const preferredPreset = presets.find((p) => p.id === (fallbackPresetId(editing) ?? initialPresetId)) ?? presets[0];
  const [inputMode, setInputMode] = useState<'form' | 'json'>(editing ? 'form' : initialMode);
  const [selectedPresetId, setSelectedPresetId] = useState(fallbackPresetId(editing) ?? preferredPreset?.id ?? 'custom-http');
  const [name, setName] = useState(editing?.name ?? (initialPresetId && preferredPreset ? preferredPreset.id : ''));
  const [transport, setTransport] = useState<McpTransportType>(editing?.transport ?? preferredPreset?.defaultTransport ?? 'streamable-http');
  const [authMode, setAuthMode] = useState<McpAuthMode>(editing?.authMode ?? preferredPreset?.defaultAuthMode ?? 'bearer');
  const [approvalPolicy, setApprovalPolicy] = useState<McpApprovalPolicy>(editing?.approvalPolicy ?? 'write_only');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => {
    if (editing) {
      const init: Record<string, string> = savedConnectorFields(editing);
      if (editing.url) init.url = editing.url;
      if (editing.command) init.command = editing.command;
      if (editing.args?.length) init.args = editing.args.join('\n');
      return init;
    }
    return preferredPreset?.defaultUrl ? { url: preferredPreset.defaultUrl } : {};
  });
  const [extraHeaders, setExtraHeaders] = useState('');
  const [jsonPayload, setJsonPayload] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<McpTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preset = presets.find((p) => p.id === selectedPresetId);
  const currentPayload = () => buildConnectorPayload({ editing, preset, name, transport, authMode, approvalPolicy, fieldValues, extraHeaders });

  const choosePreset = (next: McpConnectorPreset) => {
    setSelectedPresetId(next.id); setTransport(next.defaultTransport); setAuthMode(next.defaultAuthMode);
    if (!name.trim()) setName(next.id);
    setFieldValues(next.defaultUrl ? { url: next.defaultUrl } : {}); setExtraHeaders(''); setTestResult(null); setError(null);
  };

  const runTest = async () => {
    setTesting(true); setError(null); setTestResult(null);
    try { setTestResult(await externalMcpApi.testServer(currentPayload())); }
    catch (err) { setError(err instanceof Error ? err.message : tr('فشل اختبار الاتصال.', 'Connection test failed.')); }
    finally { setTesting(false); }
  };

  const save = async () => {
    setSaving(true); setError(null);
    try {
      if (inputMode === 'json') { await externalMcpApi.importClaudeDesktopJson(jsonPayload, approvalPolicy); onSaved(); onClose(); return; }
      // PATCH keeps what this dialog does not show (working directory, timeouts).
      const saved = editing ? await externalMcpApi.patchServer(editing.id, currentPayload()) : await externalMcpApi.createServer(currentPayload());
      if (authMode === 'oauth2' && saved.health.status === 'needs_oauth') {
        try { const started = await externalMcpApi.startOAuth(saved.summary.id); window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer'); }
        catch (oauthErr) {
          // Saved, but OAuth did not start: keep the dialog open so the owner can read why.
          setError(oauthErr instanceof Error ? oauthErr.message : tr('تعذّر بدء OAuth.', 'Could not start OAuth.'));
          onSaved();
          return;
        }
      }
      onSaved(); onClose();
    } catch (err) { setError(err instanceof Error ? err.message : tr('تعذّر حفظ الاتصال.', 'Could not save connection.')); }
    finally { setSaving(false); }
  };

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <span className="inline-flex items-center gap-1 text-xs opacity-70"><ShieldCheck size={14} aria-hidden="true" />{tr('SSRF Guard + DNS Pinning مفعّل', 'SSRF guard & DNS pinning enabled')}</span>
      <div className="flex items-center gap-2">
        {inputMode === 'form' && <button type="button" disabled={testing || !name.trim()} onClick={() => void runTest()} className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] px-3 py-1.5 text-xs font-medium hover:bg-black/5 disabled:opacity-50">{testing && <Loader2 size={13} className="animate-spin" />}{tr('اختبار الاتصال', 'Test connection')}</button>}
        <button type="button" disabled={saving || (inputMode === 'json' ? !jsonPayload.trim() : !name.trim())} onClick={() => void save()} className="inline-flex items-center gap-1.5 rounded-md bg-[#0f766e] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50">{saving && <Loader2 size={13} className="animate-spin" />}{inputMode === 'json' ? tr('استيراد واتصال', 'Import & connect') : authMode === 'oauth2' && !editing ? tr('حفظ وبدء OAuth', 'Save & connect OAuth') : tr('حفظ وتفعيل', 'Save & connect')}</button>
      </div>
    </div>
  );

  return (
    <ToolDialog title={editing ? tr('تعديل اتصال MCP', 'Edit MCP Connection') : tr('ربط MCP أو أداة جديدة', 'Connect MCP or Tool')} description={tr('البيانات السرية بتتشفّر بـ AES-256-GCM قبل الحفظ وبتظهر مخفية (••••••••).', 'Secrets are AES-256-GCM encrypted at rest and masked (••••••••).')} onClose={onClose} footer={footer} wide busy={saving}>
      {!editing && (
        <div className="mb-3 flex gap-2 border-b border-[var(--border)] pb-2">
          <button type="button" aria-pressed={inputMode === 'form'} onClick={() => setInputMode('form')} className={`rounded-md px-3 py-1 text-xs font-medium ${inputMode === 'form' ? 'bg-[#0f766e] text-white' : 'border border-[var(--border)] hover:bg-black/5'}`}>{tr('قالب جاهز / فورم', 'Preset / Form')}</button>
          <button type="button" aria-pressed={inputMode === 'json'} onClick={() => setInputMode('json')} className={`rounded-md px-3 py-1 text-xs font-medium ${inputMode === 'json' ? 'bg-[#0f766e] text-white' : 'border border-[var(--border)] hover:bg-black/5'}`}>{tr('لصق JSON (mcpServers)', 'Paste mcpServers JSON')}</button>
        </div>
      )}
      {inputMode === 'json' ? (
        <JsonPasteForm approvalPolicy={approvalPolicy} onApprovalPolicyChange={setApprovalPolicy} jsonPayload={jsonPayload} onJsonChange={setJsonPayload} error={error} />
      ) : (
        <>
          {!editing && <PresetPickerGrid presets={presets} selectedPresetId={selectedPresetId} onSelect={choosePreset} />}
          <ConnectorCredentialFields preset={preset} editing={editing} name={name} setName={setName} transport={transport} setTransport={setTransport} authMode={authMode} setAuthMode={setAuthMode} approvalPolicy={approvalPolicy} setApprovalPolicy={setApprovalPolicy} fieldValues={fieldValues} setFieldValue={(k, v) => setFieldValues((prev) => ({ ...prev, [k]: v }))} extraHeaders={extraHeaders} setExtraHeaders={setExtraHeaders} error={error} testResult={testResult} />
        </>
      )}
    </ToolDialog>
  );
}
