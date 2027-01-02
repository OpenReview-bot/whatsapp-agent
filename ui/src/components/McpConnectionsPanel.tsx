import { useCallback, useEffect, useState } from 'react';
import { Plug, Plus, RefreshCw } from 'lucide-react';
import { ApiError } from '../api/client';
import {
  externalMcpApi,
  type DiscoveredMcpTool,
  type ExternalMcpSnapshot,
  type McpConnectorPreset,
  type McpCustomerLaneScope,
  type McpServerHealth,
  type SafeMcpConnectionSummary,
} from '../api/external-mcp';
import { useLocale } from '../locale-context';
import { confirmDialog } from './confirm';
import { McpConnectorDialog } from './McpConnectorDialog';
import { McpServerRow } from './McpServerRow';

export function QuickStartGrid({ onOpen }: { onOpen: (presetId?: string, mode?: 'form' | 'json') => void }) {
  const { tr } = useLocale();
  const cards: Array<{ id: string; title: string; subtitle: string; presetId?: string; mode?: 'form' | 'json' }> = [
    { id: 'zapier', title: 'Zapier MCP', subtitle: tr('سلة، زد، Shopify، Notion، +10,000 تطبيق', 'Salla, Zid, Shopify, Notion, 10,000+ apps'), presetId: 'zapier' },
    { id: 'composio', title: 'Composio', subtitle: tr('Gmail وCalendar وSlack وNotion وLinear عبر MCP', 'Gmail, Calendar, Slack, Notion, Linear over MCP'), presetId: 'composio' },
    { id: 'salla-partners', title: tr('Salla Partners MCP (OAuth 2.1)', 'Salla Partners MCP (OAuth 2.1)'), subtitle: tr('بوابة شركاء سلة (غير متجر Merchant API)', 'Partners Portal (distinct from Salla Store API)'), presetId: 'salla-partners' },
    { id: 'n8n', title: 'n8n MCP', subtitle: tr('Trigger مستضاف ذاتيًا + Header Auth', 'Self-hosted trigger + Header Auth'), presetId: 'n8n' },
    { id: 'make', title: 'Make MCP', subtitle: tr('سيناريوهات Make.com المباشرة', 'Make.com scenarios over HTTP'), presetId: 'make' },
    { id: 'json', title: tr('استيراد JSON مخصص', 'Custom / JSON'), subtitle: tr('صيغة mcpServers (HTTP / SSE / stdio)', 'mcpServers format (HTTP / SSE / stdio)'), mode: 'json' },
  ];
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
      {cards.map((card) => (
        <button key={card.id} type="button" onClick={() => onOpen(card.presetId, card.mode)} className="flex flex-col items-start rounded-lg border border-[var(--border)] px-3 py-2 text-start text-xs hover:bg-black/5">
          <span className="font-semibold">{card.title}</span>
          <span className="opacity-70">{card.subtitle}</span>
        </button>
      ))}
    </div>
  );
}

function useMcpConnectionsLoader() {
  const [state, setState] = useState<{ revision: number; snapshot: ExternalMcpSnapshot | null; presets: McpConnectorPreset[] }>({
    revision: -1, snapshot: null, presets: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([externalMcpApi.getSnapshot(controller.signal), externalMcpApi.getPresets(controller.signal)]).then(
      ([snapshot, presetRes]) => {
        if (!controller.signal.aborted) {
          setState({ revision, snapshot, presets: presetRes.presets });
          setError(null);
          setDenied(false);
        }
        return null;
      },
      (err: unknown) => {
        if (controller.signal.aborted) return null;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) setDenied(true);
        else setError(err instanceof Error ? err.message : 'Failed to load MCP connections.');
        return null;
      },
    );
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [reload]);

  return { state, error, setError, denied, reload };
}

function McpServersList({
  snapshot,
  busyId,
  expanded,
  onToggleExpand,
  onEdit,
  onDelete,
  onRunAction,
  onSyncNotice,
}: {
  snapshot: ExternalMcpSnapshot;
  busyId: string | null;
  expanded: Record<string, boolean>;
  onToggleExpand: (name: string) => void;
  onEdit: (stored: SafeMcpConnectionSummary) => void;
  onDelete: (server: McpServerHealth) => void;
  onRunAction: (id: string, fn: () => Promise<unknown>) => void;
  onSyncNotice: (msg: string) => void;
}) {
  const { tr } = useLocale();
  if (snapshot.servers.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed border-[var(--border)] p-5 text-sm">
        <div className="flex items-center gap-2 font-medium"><Plug size={16} aria-hidden="true" />{tr('مفيش اتصالات MCP مفعّلة حاليًا.', 'No MCP connections configured yet.')}</div>
        <p className="text-xs opacity-75">{tr('اضغط على أي قالب أعلاه لربط متجرك أو أدوات العمل وتشغيل الاسترجاع التلقائي داخل واتساب.', 'Click any preset above to link your store or workspace apps for live WhatsApp retrieval.')}</p>
      </div>
    );
  }
  const storedById = new Map((snapshot.storedServers ?? []).map((s) => [s.id, s]));
  const storedByName = new Map((snapshot.storedServers ?? []).map((s) => [s.name, s]));
  const toolsByServer = new Map<string, DiscoveredMcpTool[]>();
  for (const tool of snapshot.tools ?? []) {
    const list = toolsByServer.get(tool.serverName) ?? [];
    list.push(tool);
    toolsByServer.set(tool.serverName, list);
  }
  return (
    <div className="flex flex-col divide-y divide-[var(--border)] border-y border-[var(--border)]">
      {snapshot.servers.map((server) => {
        const targetId = server.id ?? server.name;
        const stored = (server.id ? storedById.get(server.id) : undefined) ?? storedByName.get(server.name);
        return (
          <McpServerRow
            key={targetId}
            server={server}
            stored={stored}
            tools={toolsByServer.get(server.name) ?? []}
            expanded={Boolean(expanded[server.name])}
            busy={busyId === targetId}
            onToggleExpand={() => onToggleExpand(server.name)}
            onTestSync={() => onRunAction(targetId, async () => {
              const res = await externalMcpApi.testExistingServer(targetId);
              onSyncNotice(res.ok ? tr(`تمت مزامنة ${server.name}: ${res.toolNames.length} أداة متاحة.`, `Synced ${server.name}: ${res.toolNames.length} tool(s) discovered.`) : (res.error ?? tr('فشل اختبار الاتصال.', 'Test failed.')));
            })}
            onToggleEnabled={() => stored && onRunAction(stored.id, () => externalMcpApi.patchServer(stored.id, { enabled: !stored.enabled }))}
            onReconnect={() => onRunAction(targetId, () => externalMcpApi.reconnectServer(targetId))}
            onDisconnect={() => onRunAction(targetId, () => externalMcpApi.disconnectServer(targetId))}
            onOAuth={() => onRunAction(targetId, async () => {
              const { authorizeUrl } = await externalMcpApi.startOAuth(targetId);
              window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
            })}
            onEdit={() => stored && onEdit(stored)}
            onDelete={() => onDelete(server)}
            onPolicyChange={(tool: DiscoveredMcpTool, scope: McpCustomerLaneScope) => onRunAction(`${targetId}:${tool.rawToolName}`, () => externalMcpApi.updateToolPolicy(targetId, tool.rawToolName, {
              risk: tool.risk,
              requiresHumanApproval: scope === 'approval' || (tool.risk === 'mutating' && scope !== 'public_catalog' && scope !== 'chat_scoped'),
              customerLaneScope: scope,
            }))}
          />
        );
      })}
    </div>
  );
}

export function McpConnectionsPanel() {
  const { tr, direction } = useLocale();
  const { state, error, setError, denied, reload } = useMcpConnectionsLoader();
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<{ open: boolean; presetId?: string; mode: 'form' | 'json'; editing: SafeMcpConnectionSummary | null }>({
    open: false, mode: 'form', editing: null,
  });

  if (denied) {
    return <p role="alert" className="text-sm">{tr('الصفحة دي للمالك بس. ادخل بحساب المالك عشان تدير اتصالات MCP.', 'This panel is for the owner only. Sign in as the owner to manage MCP connections.')}</p>;
  }

  const runAction = (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    void fn()
      .then(() => {
        reload();
        return null;
      }, (err: unknown) => {
        setError(err instanceof Error ? err.message : tr('العملية ما تمت.', 'Action failed.'));
        return null;
      })
      .finally(() => setBusyId(null));
  };

  const handleDelete = (server: McpServerHealth) => {
    void confirmDialog({
      title: tr(`حذف اتصال ${server.name}؟`, `Remove connection ${server.name}?`),
      description: tr('هيتم فصل الاتصال وحذف بياناته المشفّرة نهائيًا.', 'This disconnects the server and permanently deletes its encrypted credentials.'),
      confirmLabel: tr('حذف', 'Delete'),
      tone: 'danger',
    }).then((confirmed) => {
      if (confirmed) runAction(server.id ?? server.name, () => externalMcpApi.deleteServer(server.id ?? server.name));
      return null;
    });
  };

  const openNew = (presetId?: string, mode: 'form' | 'json' = 'form') => setDialog({ open: true, presetId, mode, editing: null });

  return (
    <section dir={direction} className="flex flex-col gap-4" aria-labelledby="mcp-connections-heading">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
        <div>
          <h2 id="mcp-connections-heading" className="text-base font-semibold">{tr('اتصالات MCP والأدوات الخارجية', 'MCP & External Tool Connections')}</h2>
          <p className="text-xs opacity-75">{tr('اربط Zapier MCP أو Salla Partners MCP (OAuth 2.1) أو n8n MCP أو Make أو Notion، أو موصّلات المتاجر المدمجة (متجر سلة Merchant API، زد، Shopify، WooCommerce، Amazon)، أو الصق JSON.', 'Connect Zapier MCP, Salla Partners MCP (OAuth 2.1), n8n MCP, Make, Notion, built-in store connectors (Salla Store Merchant API, Zid, Shopify, WooCommerce, Amazon), or paste Claude Desktop JSON.')}</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={reload} className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] px-3 py-1.5 text-xs font-medium hover:bg-black/5"><RefreshCw size={14} aria-hidden="true" />{tr('تحديث', 'Refresh')}</button>
          <button type="button" onClick={() => openNew()} className="inline-flex items-center gap-1.5 rounded-md bg-[#0f766e] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"><Plus size={14} aria-hidden="true" />{tr('ربط أداة / MCP', 'Connect tool / MCP')}</button>
        </div>
      </div>
      <QuickStartGrid onOpen={openNew} />
      {syncNotice && <output className="block rounded-md border border-[var(--border)] px-3 py-2 text-xs">{syncNotice}</output>}
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
      {!state.snapshot ? (
        <output className="block text-sm opacity-75">{tr('جارٍ تحميل الاتصالات…', 'Loading connections…')}</output>
      ) : (
        <McpServersList
          snapshot={state.snapshot} busyId={busyId} expanded={expanded}
          onToggleExpand={(name) => setExpanded((prev) => ({ ...prev, [name]: !prev[name] }))}
          onEdit={(stored) => setDialog({ open: true, mode: 'form', editing: stored })}
          onDelete={handleDelete} onRunAction={runAction} onSyncNotice={setSyncNotice}
        />
      )}
      {/* The dialog seeds its fields from the chosen preset once, so it waits for the presets. */}
      {dialog.open && state.snapshot && (
        <McpConnectorDialog key={`${dialog.editing?.id ?? 'new'}:${dialog.presetId ?? ''}:${dialog.mode}`} presets={state.presets} editing={dialog.editing} initialPresetId={dialog.presetId} initialMode={dialog.mode} onClose={() => setDialog((d) => ({ ...d, open: false }))} onSaved={reload} />
      )}
    </section>
  );
}
