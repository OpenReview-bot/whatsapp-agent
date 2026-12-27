import { ChevronDown, ChevronRight, ExternalLink, RefreshCw, Trash2, Unplug, Wrench } from 'lucide-react';
import {
  asMcpCustomerLaneScope,
  type DiscoveredMcpTool,
  type McpApprovalPolicy,
  type McpCustomerLaneScope,
  type McpServerHealth,
  type SafeMcpConnectionSummary,
} from '../api/external-mcp';
import { useLocale } from '../locale-context';

const STATUS_META: Record<McpServerHealth['status'], { ar: string; en: string; dot: string }> = {
  connected: { ar: 'متصل', en: 'Connected', dot: 'bg-emerald-600' },
  connecting: { ar: 'جارٍ الاتصال', en: 'Connecting', dot: 'bg-amber-500' },
  reconnecting: { ar: 'يعيد الاتصال', en: 'Reconnecting', dot: 'bg-amber-500' },
  needs_oauth: { ar: 'محتاج OAuth', en: 'Needs OAuth', dot: 'bg-blue-600' },
  disconnected: { ar: 'غير متصل', en: 'Disconnected', dot: 'bg-slate-400' },
  error: { ar: 'خطأ', en: 'Error', dot: 'bg-red-600' },
  disabled: { ar: 'متوقف', en: 'Disabled', dot: 'bg-slate-400' },
};

const POLICY_LABELS: Record<McpApprovalPolicy, [string, string]> = {
  always_ask: ['موافقة دائمة', 'Always ask'],
  write_only: ['الكتابة فقط', 'Write only'],
  auto_approve: ['تلقائي', 'Auto approve'],
};

function ServerToolsList({ tools, stored, onPolicyChange }: { tools: DiscoveredMcpTool[]; stored?: SafeMcpConnectionSummary; onPolicyChange: (tool: DiscoveredMcpTool, scope: McpCustomerLaneScope) => void }) {
  const { tr } = useLocale();
  if (tools.length === 0) return <p className="text-xs opacity-70">{tr('مفيش أدوات مكتشفة حاليًا.', 'No tools discovered yet.')}</p>;
  return (
    <>
      {tools.map((tool) => {
        const scopeValue: McpCustomerLaneScope =
          tool.customerLaneScope === 'public_catalog' || tool.customerLaneScope === 'chat_scoped' || tool.customerLaneScope === 'approval' || tool.customerLaneScope === 'excluded'
            ? tool.customerLaneScope
            : 'approval';
        return (
          <div key={tool.namespacedName} className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs">
            <div className="min-w-0 flex-1">
              <p className="font-mono font-medium"><bdi dir="ltr">{tool.rawToolName}</bdi></p>
              <p className="truncate opacity-70">{tool.description}</p>
            </div>
            {stored && (
              <select aria-label={tr(`سياسة أداة ${tool.rawToolName}`, `Policy for ${tool.rawToolName}`)} value={scopeValue} onChange={(e) => { const next = asMcpCustomerLaneScope(e.target.value); if (next) onPolicyChange(tool, next); }} className="rounded border border-[var(--border)] bg-transparent px-2 py-1 text-xs">
                <option value="public_catalog">{tr('تلقائي للعملاء — كتالوج عام', 'Auto — Public catalog')}</option>
                <option value="chat_scoped">{tr('تلقائي للعملاء — نطاق المحادثة', 'Auto — Chat scoped')}</option>
                <option value="approval">{tr('بموافقة المالك', 'Ask owner approval')}</option>
                <option value="excluded">{tr('للمالك فقط (مخفي عن العميل)', 'Owner-only (excluded)')}</option>
              </select>
            )}
          </div>
        );
      })}
    </>
  );
}

function ServerRowActions(props: {
  server: McpServerHealth;
  stored?: SafeMcpConnectionSummary;
  busy: boolean;
  onTestSync: () => void;
  onToggleEnabled: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
  onOAuth: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { tr } = useLocale();
  const { server, stored, busy } = props;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      {server.status === 'needs_oauth' && stored && (
        <button type="button" disabled={busy} onClick={props.onOAuth} className="inline-flex items-center gap-1 rounded border border-blue-400 px-2.5 py-1 text-blue-700 hover:bg-blue-50"><ExternalLink size={12} />{tr('توثيق OAuth', 'Authorize OAuth')}</button>
      )}
      {stored && (
        <button type="button" disabled={busy} onClick={props.onTestSync} className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2.5 py-1 hover:bg-black/5"><RefreshCw size={12} />{tr('اختبار ومزامنة الأدوات', 'Test & Sync Tools')}</button>
      )}
      {stored && (
        <button type="button" disabled={busy} onClick={props.onToggleEnabled} className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2.5 py-1 hover:bg-black/5">{stored.enabled ? tr('تعطيل', 'Disable') : tr('تفعيل', 'Enable')}</button>
      )}
      <button type="button" disabled={busy} onClick={props.onReconnect} className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2.5 py-1 hover:bg-black/5"><RefreshCw size={12} />{tr('إعادة اتصال', 'Reconnect')}</button>
      {server.status === 'connected' && (
        <button type="button" disabled={busy} onClick={props.onDisconnect} className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2.5 py-1 hover:bg-black/5"><Unplug size={12} />{tr('فصل', 'Disconnect')}</button>
      )}
      {stored && (
        <>
          <button type="button" onClick={props.onEdit} className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2.5 py-1 hover:bg-black/5"><Wrench size={12} />{tr('تعديل', 'Edit')}</button>
          <button type="button" disabled={busy} onClick={props.onDelete} aria-label={tr(`حذف ${server.name}`, `Delete ${server.name}`)} className="inline-flex items-center rounded border border-red-200 px-2 py-1 text-red-700 hover:bg-red-50"><Trash2 size={12} /></button>
        </>
      )}
    </div>
  );
}

export function McpServerRow(props: {
  server: McpServerHealth;
  stored?: SafeMcpConnectionSummary;
  tools: DiscoveredMcpTool[];
  expanded: boolean;
  busy: boolean;
  onToggleExpand: () => void;
  onTestSync: () => void;
  onToggleEnabled: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
  onOAuth: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onPolicyChange: (tool: DiscoveredMcpTool, scope: McpCustomerLaneScope) => void;
}) {
  const { tr } = useLocale();
  const { server, stored } = props;
  const meta = STATUS_META[server.status];
  return (
    <div className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button type="button" onClick={props.onToggleExpand} aria-expanded={props.expanded} aria-label={tr(`عرض أدوات ${server.name}`, `Toggle tools for ${server.name}`)} className="rounded p-0.5 hover:bg-black/5">
            {props.expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>
          <span className={`inline-block h-2.5 w-2.5 rounded-full ${meta.dot}`} aria-hidden="true" />
          <div>
            <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
              <bdi dir="ltr">{server.name}</bdi>
              <span className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] font-normal">{server.transport}</span>
              {server.presetId && <span className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] font-normal">{server.presetId}</span>}
              {server.approvalPolicy && <span className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] font-normal">{tr(POLICY_LABELS[server.approvalPolicy][0], POLICY_LABELS[server.approvalPolicy][1])}</span>}
              <span className="text-xs font-normal opacity-75">{tr(meta.ar, meta.en)}</span>
            </div>
            <p className="text-xs opacity-70">
              {server.toolCount} {tr('أداة', 'tools')} · {server.resourceCount ?? 0} {tr('مصدر', 'resources')}
              {stored?.hasSecrets ? ' · ••••••••' : ''}
              {server.lastError ? ` · ${server.lastError}` : ''}
            </p>
          </div>
        </div>
        <ServerRowActions
          server={server} stored={stored} busy={props.busy}
          onTestSync={props.onTestSync} onToggleEnabled={props.onToggleEnabled}
          onReconnect={props.onReconnect} onDisconnect={props.onDisconnect}
          onOAuth={props.onOAuth} onEdit={props.onEdit} onDelete={props.onDelete}
        />
      </div>
      {props.expanded && (
        <div className="ms-7 mt-1 flex flex-col gap-1.5 border-s border-[var(--border)] ps-3">
          <ServerToolsList tools={props.tools} stored={stored} onPolicyChange={props.onPolicyChange} />
        </div>
      )}
    </div>
  );
}
