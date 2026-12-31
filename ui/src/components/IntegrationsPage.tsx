import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import {
  integrationsApi, SpecRejected,
  type AuditEntry, type DraftDetail, type DraftSummary, type ImportError, type IntegrationSpecInput, type Revision,
  type RiskFinding, type ToolEffect, type Verification,
} from '../api/integrations';
import { useLocale } from '../locale-context';
import { confirmDialog } from './confirm';
import { McpConnectionsPanel } from './McpConnectionsPanel';
import { McpToolProfilesPanel } from './McpToolProfilesPanel';
import { EventWebhooksPanel } from './EventWebhooksPanel';

/**
 * #224: integration authoring. A draft moves through fixed stages: imported, risk reviewed, sandbox
 * verified, approved, active. Each step is the server's decision (#221, #222, #223); the page only
 * shows why a step is not open yet. Owner only: anyone else sees a denied view.
 */

type Tr = (ar: string, en: string) => string;

const REFUSALS: Record<string, [string, string]> = {
  VERIFICATION_MISSING: ['لازم الفحص الآمن ينجح على النسخة دي الأول.', 'Run a passing sandbox check on this exact version first.'],
  VERIFICATION_FAILED: ['آخر فحص آمن للنسخة دي فشل. صلّح المشكلة واعمل import تاني.', 'The last sandbox check of this version failed. Fix the problem and import again.'],
  RISK_BLOCKING: ['فيه مشكلة خطيرة في المراجعة بتمنع التفعيل.', 'A blocking risk finding prevents activation.'],
  NOT_APPROVED: ['لازم توافق على النسخة دي الأول.', 'Approve this version first.'],
  ALREADY_APPROVED: ['النسخة دي متوافق عليها بالفعل.', 'This version is already approved.'],
  DRAFT_SUPERSEDED: ['فيه نسخة أحدث من المسودة دي.', 'A newer version of this draft exists.'],
  REVOKED: ['النسخة دي اتلغت نهائيًا.', 'This version was revoked for good.'],
  ALREADY_ACTIVE: ['النسخة دي شغالة بالفعل.', 'This version is already active.'],
  NOT_ACTIVE: ['مفيش نسخة شغالة للـ integration دي.', 'No version of this integration is active.'],
  NO_ROLLBACK_TARGET: ['مفيش نسخة أقدم متوافق عليها ترجع لها.', 'There is no earlier approved version to roll back to.'],
  VERIFICATION_RUNNING: ['فيه فحص شغال للنسخة دي دلوقتي.', 'A check of this version is already running.'],
  OWNER_AUTH_REQUIRED: ['الخطوة دي للمالك بس.', 'Only the owner can take this step.'],
};

const CHECKS: Record<string, [string, string]> = {
  ok: ['تمام', 'Passed'],
  private_literal: ['عنوان داخلي أو خاص', 'Private or internal address'],
  internal_name: ['اسم host داخلي', 'Internal host name'],
  dns_private_address: ['الاسم بيوصل لعنوان داخلي', 'The name resolves to a private address'],
  dns_resolution_failed: ['الاسم ما اتحلّش', 'The name did not resolve'],
  redirect_blocked: ['العنوان بيحوّل لمكان تاني', 'The address redirects elsewhere'],
  endpoint_not_declared: ['endpoint مش متكتب في المسودة', 'Endpoint not declared in the draft'],
  timeout: ['ما ردّش في الوقت المسموح', 'No answer in time'],
  network_error: ['مشكلة في الشبكة', 'Network error'],
  output_too_large: ['الرد أكبر من الحد', 'Answer larger than the limit'],
  server_error: ['الخادم رد بخطأ', 'The server answered with an error'],
  breaker_open: ['اتوقف مؤقتًا بعد فشل متكرر', 'Paused after repeated failures'],
  too_many_endpoints: ['عدد الـ endpoints أكبر من الحد', 'Too many endpoints'],
  write_reached_transport: ['أداة الكتابة وصلت للشبكة', 'A write tool reached the network'],
};

const checkText = (tr: Tr, code: string): string => {
  const pair = CHECKS[code];
  return pair ? tr(pair[0], pair[1]) : code;
};

const refusalText = (tr: Tr, error: unknown): string => {
  const pair = error instanceof ApiError && error.code ? REFUSALS[error.code] : undefined;
  if (pair) return tr(pair[0], pair[1]);
  return tr('الخطوة ما اتنفذتش. جرّب تاني.', 'That step did not go through. Try again.');
};

export function RiskList({ risk }: { risk: readonly RiskFinding[] }) {
  const { tr } = useLocale();
  if (risk.length === 0) return <p className="text-sm">{tr('مفيش ملاحظات في المراجعة.', 'The review found nothing.')}</p>;
  const label = (severity: RiskFinding['severity']) => severity === 'blocking' ? tr('بتمنع التفعيل', 'Blocks activation')
    : severity === 'warning' ? tr('تحذير', 'Warning') : tr('معلومة', 'Info');
  return <ul className="flex flex-col gap-1">
    {risk.map(finding => <li key={`${finding.path}:${finding.code}:${finding.message}`} className="text-sm">
      <strong>{label(finding.severity)}</strong>: <bdi dir="ltr">{finding.path}</bdi> · <span dir="auto">{finding.message}</span>
    </li>)}
  </ul>;
}

export function SandboxResult({ verification }: { verification: Verification | null }) {
  const { tr } = useLocale();
  if (!verification) return <p className="text-sm">{tr('لسه ما اتعملش فحص آمن للنسخة دي.', 'No sandbox check has run for this version yet.')}</p>;
  const passed = verification.verdict === 'passed';
  return <div className="flex flex-col gap-2">
    <p role={passed ? undefined : 'alert'} className="text-sm font-medium">
      {passed ? tr('الفحص الآمن نجح.', 'The sandbox check passed.') : tr('الفحص الآمن فشل. التفعيل مقفول لحد ما تنجح نسخة.', 'The sandbox check failed. Activation stays closed until a version passes.')}
    </p>
    <ul className="flex flex-col gap-1">
      {verification.checks.map(check => <li key={`${check.kind}:${check.subject}:${check.code}`} className="text-sm">
        <span aria-hidden="true">{check.passed ? '✓' : '✗'}</span>{' '}
        <bdi dir="ltr">{check.subject}</bdi>: {checkText(tr, check.code)}
        {check.status !== undefined && <> (<span dir="ltr">HTTP {check.status}</span>)</>}
      </li>)}
    </ul>
  </div>;
}

type StageState = 'done' | 'current' | 'blocked' | 'pending';

export function StageList({ draft, verification, revision }: { draft: DraftDetail; verification: Verification | null; revision: Revision | null }) {
  const { tr } = useLocale();
  const verified = verification?.verdict === 'passed';
  const revoked = revision?.state === 'revoked';
  const stages: Array<{ key: string; label: string; state: StageState; note?: string }> = [
    { key: 'imported', label: tr('Import', 'Imported'), state: 'done' },
    { key: 'review', label: tr('مراجعة المخاطر', 'Risk review'), state: draft.blocked ? 'blocked' : 'done',
      note: draft.blocked ? tr('فيه مشكلة بتمنع التفعيل', 'A finding blocks activation') : undefined },
    { key: 'sandbox', label: tr('الفحص الآمن', 'Sandbox check'), state: verified ? 'done' : verification ? 'blocked' : 'current' },
    { key: 'approval', label: tr('الموافقة', 'Approval'), state: revision ? 'done' : 'pending' },
    { key: 'active', label: tr('التفعيل', 'Active'), state: revoked ? 'blocked' : revision?.state === 'active' ? 'done' : 'pending',
      note: revoked ? tr('اتلغت نهائيًا', 'Revoked for good') : revision?.state === 'inactive' ? tr('اتوقفت لصالح نسخة تانية', 'Replaced by another version') : undefined },
  ];
  const stateText = (state: StageState) => state === 'done' ? tr('خلصت', 'Done') : state === 'blocked' ? tr('متوقفة', 'Stopped')
    : state === 'current' ? tr('الخطوة الجاية', 'Next step') : tr('لسه', 'Not yet');
  return <ol className="flex flex-col gap-1" aria-label={tr('مراحل النسخة', 'Version stages')}>
    {stages.map((stage, index) => <li key={stage.key} className="text-sm" aria-current={stage.state === 'current' ? 'step' : undefined}>
      {index + 1}. <strong>{stage.label}</strong>: {stateText(stage.state)}{stage.note ? ` · ${stage.note}` : ''}
    </li>)}
  </ol>;
}

interface ToolRow { key: number; name: string; effect: ToolEffect; endpoint: string }
let toolRowKey = 0;
const newToolRow = (): ToolRow => ({ key: ++toolRowKey, name: '', effect: 'read', endpoint: '' });
const lines = (text: string) => text.split(/[\n,]/).map(line => line.trim()).filter(Boolean);
const endpointRef = (url: string) => (url.startsWith('endpoint:') ? url : `endpoint:${url}`);

/** #224 D2: a schema-shaped form that builds a version 1 spec; the server import stays the only parser. */
export function ImportPanel({ onImported }: { onImported: (draftId: string) => void }) {
  const { tr } = useLocale();
  const [mode, setMode] = useState<'form' | 'paste'>('form');
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [endpoints, setEndpoints] = useState('');
  const [secrets, setSecrets] = useState('');
  const [capabilities, setCapabilities] = useState('');
  const [tools, setTools] = useState<ToolRow[]>(() => [newToolRow()]);
  const [pasted, setPasted] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<ImportError[]>([]);
  const [failure, setFailure] = useState<string | null>(null);

  const buildSpec = (): IntegrationSpecInput => ({
    manifestVersion: 1,
    id: id.trim(),
    name: name.trim(),
    ...(description.trim() ? { description: description.trim() } : {}),
    capabilities: lines(capabilities).map(value => (value.startsWith('capability:') ? value : `capability:${value}`)),
    secrets: lines(secrets).map(value => (value.startsWith('secret:') ? value : `secret:${value}`)),
    endpoints: lines(endpoints).map(url => ({ ref: endpointRef(url) })),
    tools: tools.filter(tool => tool.name.trim()).map(tool => {
      const endpoint = tool.endpoint.trim();
      return endpoint ? { name: tool.name.trim(), effect: tool.effect, endpoint: endpointRef(endpoint) } : { name: tool.name.trim(), effect: tool.effect };
    }),
  });

  const submit = async () => {
    setBusy(true);
    setErrors([]);
    setFailure(null);
    try {
      const result = await integrationsApi.importSpec(mode === 'form' ? buildSpec() : pasted);
      onImported(result.draft.id);
    } catch (error) {
      if (error instanceof SpecRejected) setErrors(error.errors);
      else setFailure(refusalText(tr, error));
    } finally {
      setBusy(false);
    }
  };

  const setTool = (key: number, patch: Partial<Omit<ToolRow, 'key'>>) => setTools(rows => rows.map(row => (row.key === key
    ? { key, name: patch.name ?? row.name, effect: patch.effect ?? row.effect, endpoint: patch.endpoint ?? row.endpoint }
    : row)));

  return <section className="flex flex-col gap-3" aria-labelledby="wa-int-import">
    <h3 id="wa-int-import" className="font-semibold">{tr('Import مسودة جديدة', 'Import a new draft')}</h3>
    <fieldset className="flex gap-2">
      <legend className="sr-only">{tr('طريقة الإدخال', 'Input method')}</legend>
      <button type="button" aria-pressed={mode === 'form'} onClick={() => setMode('form')}>{tr('فورم', 'Form')}</button>
      <button type="button" aria-pressed={mode === 'paste'} onClick={() => setMode('paste')}>{tr('لصق spec', 'Paste a spec')}</button>
    </fieldset>
    {mode === 'form' ? <div className="grid gap-2 sm:grid-cols-2">
      <label className="flex flex-col gap-1"><span>{tr('المعرّف', 'Integration id')}</span><input dir="ltr" value={id} onChange={e => setId(e.target.value)} placeholder="acme-crm" /></label>
      <label className="flex flex-col gap-1"><span>{tr('الاسم', 'Name')}</span><input dir="auto" value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="flex flex-col gap-1 sm:col-span-2"><span>{tr('الوصف', 'Description')}</span><textarea dir="auto" rows={2} value={description} onChange={e => setDescription(e.target.value)} /></label>
      <label className="flex flex-col gap-1"><span>{tr('الـ endpoints (واحد في كل سطر)', 'Endpoints (one per line)')}</span><textarea dir="ltr" rows={3} value={endpoints} onChange={e => setEndpoints(e.target.value)} placeholder="https://api.example.com/v1" /></label>
      <label className="flex flex-col gap-1"><span>{tr('أسماء الـ secrets', 'Secret names')}</span><textarea dir="ltr" rows={3} value={secrets} onChange={e => setSecrets(e.target.value)} placeholder="ACME_API_KEY" /></label>
      <label className="flex flex-col gap-1 sm:col-span-2"><span>{tr('الـ capabilities', 'Capabilities')}</span><input dir="ltr" value={capabilities} onChange={e => setCapabilities(e.target.value)} placeholder="knowledge" /></label>
      <fieldset className="flex flex-col gap-2 sm:col-span-2">
        <legend>{tr('الأدوات', 'Tools')}</legend>
        {tools.map(tool => <div key={tool.key} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1"><span>{tr('اسم الأداة', 'Tool name')}</span><input dir="ltr" value={tool.name} onChange={e => setTool(tool.key, { name: e.target.value })} /></label>
          <label className="flex flex-col gap-1"><span>{tr('النوع', 'Effect')}</span>
            <select value={tool.effect} onChange={e => { const effect = (['read', 'write', 'destructive'] as const).find(value => value === e.target.value); if (effect) setTool(tool.key, { effect }); }}>
              <option value="read">{tr('قراءة', 'Read')}</option>
              <option value="write">{tr('كتابة', 'Write')}</option>
              <option value="destructive">{tr('حذف أو تغيير خطير', 'Destructive')}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1"><span>{tr('الـ endpoint', 'Endpoint')}</span><input dir="ltr" value={tool.endpoint} onChange={e => setTool(tool.key, { endpoint: e.target.value })} /></label>
          {tools.length > 1 && <button type="button" onClick={() => setTools(rows => rows.filter(row => row.key !== tool.key))}>{tr('شيل الأداة', 'Remove tool')}</button>}
        </div>)}
        <button type="button" onClick={() => setTools(rows => [...rows, newToolRow()])}>{tr('أضف أداة', 'Add a tool')}</button>
      </fieldset>
    </div> : <label className="flex flex-col gap-1"><span>{tr('الـ spec بصيغة JSON', 'The spec as JSON')}</span><textarea dir="ltr" rows={10} value={pasted} onChange={e => setPasted(e.target.value)} /></label>}
    <p className="text-sm">{tr('الـ import مش بيكلّم أي شبكة ومش بيشغّل حاجة. المسودة بتتراجع وبتتفحص قبل أي تفعيل.', 'Importing reaches no network and runs nothing. The draft is reviewed and checked before any activation.')}</p>
    {errors.length > 0 && <div role="alert" className="flex flex-col gap-1">
      <p className="font-medium">{tr('الـ spec فيه مشاكل:', 'The spec has problems:')}</p>
      <ul>{errors.map(error => <li key={`${error.path}:${error.code}:${error.message}`} className="text-sm"><bdi dir="ltr">{error.path || '(spec)'}</bdi>: <span dir="ltr">{error.code}</span> · {error.message}</li>)}</ul>
    </div>}
    {failure && <p role="alert" className="text-sm">{failure}</p>}
    <div><button type="button" disabled={busy} onClick={() => void submit()}>{tr('Import المسودة', 'Import the draft')}</button></div>
  </section>;
}

function DraftView({ draftId, onChanged }: { draftId: string; onChanged: () => void }) {
  const { tr, language } = useLocale();
  const [revisionKey, setRevisionKey] = useState(0);
  const key = `${draftId}:${revisionKey}`;
  const [state, setState] = useState<{ key: string; draft: DraftDetail | null; verification: Verification | null; revision: Revision | null; audit: AuditEntry[]; failed: boolean }>({ key: '', draft: null, verification: null, revision: null, audit: [], failed: false });
  const current = state.key === key ? state : null;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const work = useRef<AbortController | null>(null);
  useEffect(() => () => work.current?.abort(), []);

  useEffect(() => {
    const c = new AbortController();
    const run = async () => {
      try {
        const detail = await integrationsApi.getDraft(draftId, c.signal);
        const life = await integrationsApi.lifecycle(detail.draft.integrationId, c.signal);
        if (!c.signal.aborted) setState({ key, draft: detail.draft, verification: detail.latestVerification, revision: detail.revision, audit: life.audit, failed: false });
      } catch {
        if (!c.signal.aborted) setState({ key, draft: null, verification: null, revision: null, audit: [], failed: true });
      }
    };
    void run();
    return () => c.abort();
  }, [draftId, key]);

  const act = async (run: (signal: AbortSignal) => Promise<unknown>, done: string) => {
    if (work.current) return;
    const c = new AbortController();
    work.current = c;
    setBusy(true);
    setMessage(null);
    try {
      await run(c.signal);
      if (c.signal.aborted) return;
      setMessage({ tone: 'ok', text: done });
      setRevisionKey(n => n + 1);
      onChanged();
    } catch (error) {
      if (!c.signal.aborted) setMessage({ tone: 'error', text: refusalText(tr, error) });
    } finally {
      if (work.current === c) { work.current = null; if (!c.signal.aborted) setBusy(false); }
    }
  };

  if (current?.failed) return <p role="alert" className="text-sm">{tr('المسودة مش متاحة دلوقتي.', 'This draft is unavailable right now.')}</p>;
  if (!current?.draft) return <output className="block text-sm">{tr('جارٍ التحميل…', 'Loading…')}</output>;
  const { draft, verification, revision, audit } = current;
  const verified = verification?.verdict === 'passed';
  const when = (ms: number) => new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
  const activateReason = !revision ? tr('وافق على النسخة الأول.', 'Approve this version first.')
    : revision.state === 'revoked' ? tr('النسخة دي اتلغت.', 'This version is revoked.')
    : revision.state === 'active' ? tr('النسخة دي شغالة.', 'This version is active.')
    : !verified ? tr('محتاج فحص آمن ناجح للنسخة دي.', 'Needs a passing sandbox check of this version.')
    : draft.blocked ? tr('فيه مشكلة في المراجعة بتمنع التفعيل.', 'A blocking finding prevents activation.') : null;

  const revoke = async () => {
    if (!reason.trim() || !(await confirmDialog({
      title: tr('إلغاء النسخة دي نهائيًا؟', 'Revoke this version for good?'),
      description: tr('النسخة الملغية مش هتشتغل تاني أبدًا، ولو كانت شغالة أدواتها هتقف فورًا.', 'A revoked version never runs again; if it is active, its tools stop at once.'),
      confirmLabel: tr('إلغاء نهائي', 'Revoke'), tone: 'danger',
    }))) return;
    await act(signal => integrationsApi.revoke(draft.id, reason, signal), tr('اتلغت النسخة.', 'The version was revoked.'));
    setReason('');
  };

  return <article className="flex flex-col gap-4" aria-labelledby={`wa-int-${draft.id}`}>
    <header>
      <h3 id={`wa-int-${draft.id}`} className="text-lg font-semibold"><bdi dir="auto">{draft.manifest.name}</bdi></h3>
      <p className="text-sm"><bdi dir="ltr">{draft.integrationId}</bdi> · {tr('نسخة', 'Version')} {draft.revision}{draft.state === 'superseded' ? ` · ${tr('فيه نسخة أحدث', 'A newer version exists')}` : ''}</p>
    </header>
    {message && <p role={message.tone === 'error' ? 'alert' : 'status'} className="text-sm">{message.text}</p>}
    <StageList draft={draft} verification={verification} revision={revision} />
    <section aria-labelledby={`wa-int-risk-${draft.id}`} className="flex flex-col gap-2">
      <h4 id={`wa-int-risk-${draft.id}`} className="font-medium">{tr('مراجعة المخاطر', 'Risk review')}</h4>
      <RiskList risk={draft.risk} />
    </section>
    <section aria-labelledby={`wa-int-sandbox-${draft.id}`} className="flex flex-col gap-2">
      <h4 id={`wa-int-sandbox-${draft.id}`} className="font-medium">{tr('الفحص الآمن', 'Sandbox check')}</h4>
      <SandboxResult verification={verification} />
      {draft.state === 'current' && <div><button type="button" disabled={busy} onClick={() => void act(signal => integrationsApi.verify(draft.id, signal), tr('خلص الفحص.', 'The check finished.'))}>{verification ? tr('اعمل الفحص تاني', 'Run the check again') : tr('اعمل الفحص الآمن', 'Run the sandbox check')}</button></div>}
    </section>
    <section aria-labelledby={`wa-int-actions-${draft.id}`} className="flex flex-col gap-2">
      <h4 id={`wa-int-actions-${draft.id}`} className="font-medium">{tr('الموافقة والتفعيل', 'Approval and activation')}</h4>
      <div className="flex flex-wrap gap-2">
        {!revision && draft.state === 'current' && <button type="button" disabled={busy} onClick={() => void act(signal => integrationsApi.approve(draft.id, signal), tr('اتوافق على النسخة.', 'The version is approved.'))}>{tr('وافق على النسخة دي', 'Approve this version')}</button>}
        <button type="button" disabled={busy || activateReason !== null} aria-describedby={activateReason ? `wa-int-activate-why-${draft.id}` : undefined}
          onClick={() => void act(signal => integrationsApi.activate(draft.id, signal), tr('النسخة اتفعلت.', 'The version is active.'))}>{tr('فعّل النسخة دي', 'Activate this version')}</button>
        {revision?.state === 'active' && <button type="button" disabled={busy} onClick={() => void act(signal => integrationsApi.rollback(draft.integrationId, signal), tr('رجعت للنسخة المتوافق عليها اللي قبلها.', 'Rolled back to the previous approved version.'))}>{tr('ارجع للنسخة اللي قبلها', 'Roll back')}</button>}
      </div>
      {activateReason && <p id={`wa-int-activate-why-${draft.id}`} className="text-sm">{activateReason}</p>}
      {revision && revision.state !== 'revoked' && <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1"><span>{tr('سبب الإلغاء', 'Reason to revoke')}</span><input dir="auto" value={reason} maxLength={500} onChange={e => setReason(e.target.value)} /></label>
        <button type="button" disabled={busy || !reason.trim()} onClick={() => void revoke()}>{tr('ألغي النسخة نهائيًا', 'Revoke for good')}</button>
      </div>}
    </section>
    {audit.length > 0 && <section aria-labelledby={`wa-int-audit-${draft.id}`} className="flex flex-col gap-2">
      <h4 id={`wa-int-audit-${draft.id}`} className="font-medium">{tr('السجل', 'History')}</h4>
      <ol className="flex flex-col gap-1">
        {audit.map(entry => <li key={entry.id} className="text-sm"><time dateTime={new Date(entry.at).toISOString()}>{when(entry.at)}</time> · <span dir="ltr">{entry.action}</span>{entry.detail ? ` · ${entry.detail}` : ''}</li>)}
      </ol>
    </section>}
  </article>;
}

/** Shown in place of the page when the server refuses (not the owner) or cannot answer. */
export function IntegrationsNotice({ phase, onRetry }: { phase: 'denied' | 'unavailable'; onRetry?: () => void }) {
  const { tr } = useLocale();
  if (phase === 'denied') return <p role="alert">{tr('الصفحة دي للمالك بس. ادخل بحساب المالك عشان تشوف الـ integrations.', 'This page is for the owner only. Sign in as the owner to manage integrations.')}</p>;
  return <p role="alert">{tr('الـ integrations مش متاحة دلوقتي.', 'Integrations are unavailable right now.')}{onRetry && <> <button type="button" onClick={onRetry}>{tr('إعادة المحاولة', 'Retry')}</button></>}</p>;
}

export function IntegrationsPage({ onClose }: { onClose?: () => void }) {
  const { tr, language, direction } = useLocale();
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ revision: number; items: DraftSummary[] | null; phase: 'ready' | 'denied' | 'unavailable' }>({ revision: -1, items: null, phase: 'ready' });
  const current = state.revision === revision ? state : null;
  const [selected, setSelected] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [activeTab, setActiveTab] = useState<'mcp' | 'webhooks' | 'manifests'>('mcp');
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => {
    const c = new AbortController();
    const run = async () => {
      try {
        const page = await integrationsApi.listDrafts(0, c.signal);
        if (!c.signal.aborted) setState({ revision, items: page.items, phase: 'ready' });
      } catch (error) {
        if (!c.signal.aborted) setState({ revision, items: null, phase: error instanceof ApiError && (error.status === 401 || error.status === 403) ? 'denied' : 'unavailable' });
      }
    };
    void run();
    return () => c.abort();
  }, [revision]);

  return <main lang={language} dir={direction} className="flex flex-col gap-4 p-4">
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h1 className="text-xl font-semibold">{tr('الـ Integrations', 'Integrations')}</h1>
        <p className="text-sm">{tr('اعمل import لـ integration، راجعها، افحصها بأمان، وبعدين وافق وفعّل نسخة محددة. تقدر تلغي أو ترجع في أي وقت.', 'Import an integration, review it, check it safely, then approve and activate an exact version. You can revoke or roll back at any time.')}</p>
      </div>
      {onClose && <button type="button" onClick={onClose}>{tr('العودة للدردشات', 'Back to chats')}</button>}
    </header>
    <div role="tablist" aria-label={tr('أقسام التكاملات', 'Integration sections')} className="flex flex-wrap gap-2 border-b border-[var(--border)] pb-2">
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'mcp'}
        onClick={() => setActiveTab('mcp')}
        className={`rounded-md px-3 py-1.5 text-sm font-medium ${activeTab === 'mcp' ? 'bg-[#0f766e] text-white' : 'hover:bg-black/5'}`}
      >
        {tr('اتصالات MCP والأدوات', 'MCP Connections')}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'webhooks'}
        onClick={() => setActiveTab('webhooks')}
        className={`rounded-md px-3 py-1.5 text-sm font-medium ${activeTab === 'webhooks' ? 'bg-[#0f766e] text-white' : 'hover:bg-black/5'}`}
      >
        {tr('ويب هوك الأحداث', 'Event Webhooks')}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'manifests'}
        onClick={() => setActiveTab('manifests')}
        className={`rounded-md px-3 py-1.5 text-sm font-medium ${activeTab === 'manifests' ? 'bg-[#0f766e] text-white' : 'hover:bg-black/5'}`}
      >
        {tr('مسودات HTTP Manifest', 'HTTP Manifests')}
      </button>
    </div>
    {activeTab === 'mcp' ? (
      <>
        <McpConnectionsPanel />
        <McpToolProfilesPanel />
      </>
    ) : activeTab === 'webhooks' ? (
      <EventWebhooksPanel />
    ) : current?.phase === 'denied' || current?.phase === 'unavailable' ? <IntegrationsNotice phase={current.phase} onRetry={refresh} />
      : !current?.items ? <output className="block">{tr('جارٍ التحميل…', 'Loading…')}</output>
      : <div className="grid gap-4 md:grid-cols-[minmax(14rem,1fr)_3fr]">
        <nav aria-label={tr('المسودات', 'Drafts')} className="flex flex-col gap-2">
          <button type="button" aria-expanded={importing} onClick={() => setImporting(open => !open)}>{tr('Import مسودة جديدة', 'Import a new draft')}</button>
          {current.items.length === 0 ? <p className="text-sm">{tr('مفيش مسودات لسه.', 'No drafts yet.')}</p>
            : <ul className="flex flex-col gap-1">{current.items.map(item => <li key={item.id}>
              <button type="button" aria-current={selected === item.id ? 'true' : undefined} onClick={() => { setSelected(item.id); setImporting(false); }}>
                <bdi dir="auto">{item.name}</bdi> · {tr('نسخة', 'v')}{item.revision}{item.blocked ? ` · ${tr('فيها مشكلة', 'blocked')}` : ''}
              </button>
            </li>)}</ul>}
        </nav>
        <div>
          {importing ? <ImportPanel onImported={(draftId) => { setImporting(false); setSelected(draftId); refresh(); }} />
            : selected ? <DraftView key={selected} draftId={selected} onChanged={refresh} />
            : <p className="text-sm">{tr('اختار مسودة أو اعمل import لمسودة جديدة.', 'Choose a draft or import a new one.')}</p>}
        </div>
      </div>}
  </main>;
}
