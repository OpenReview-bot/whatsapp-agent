import { useEffect, useState } from 'react';
import { Loader2, Play, Plus, Wrench, X } from 'lucide-react';
import {
  asMcpForceMode,
  externalMcpApi,
  type DiscoveredMcpTool,
  type McpChatToolOverride,
  type McpForceMode,
  type McpRunResult,
} from '../api/external-mcp';
import { useLocale } from '../locale-context';

interface ChatMcpToolsControlProps {
  chatId?: string;
}

const MODE_LABELS: Record<McpForceMode, [string, string]> = {
  once: ['الرد القادم فقط', 'Next reply'],
  always: ['كل رد', 'Every reply'],
  prefer: ['تفضيل', 'Prefer'],
};

function OverridesList({
  overrides,
  busy,
  onRemove,
}: {
  overrides: McpChatToolOverride[];
  busy: boolean;
  onRemove: (name: string) => void;
}) {
  const { tr } = useLocale();
  if (overrides.length === 0) return null;
  return (
    <ul className="mb-2 flex flex-col gap-1">
      {overrides.map((item) => (
        <li key={item.namespacedName} className="flex items-center justify-between gap-2 rounded border border-[var(--border)] px-2 py-1 text-xs">
          <div className="min-w-0">
            <p className="truncate font-mono"><bdi dir="ltr">{item.namespacedName}</bdi></p>
            <p className="opacity-70">
              {tr(MODE_LABELS[item.mode][0], MODE_LABELS[item.mode][1])}
              {item.note ? ` · ${item.note}` : ''}
            </p>
          </div>
          <button type="button" disabled={busy} aria-label={tr(`إزالة ${item.namespacedName}`, `Remove ${item.namespacedName}`)} onClick={() => onRemove(item.namespacedName)} className="rounded p-1 hover:bg-black/5">
            <X size={13} />
          </button>
        </li>
      ))}
    </ul>
  );
}

function ToolActionForm({
  tools,
  selectedTool,
  mode,
  note,
  argsJson,
  busy,
  onSelectTool,
  onModeChange,
  onNoteChange,
  onArgsChange,
  onAddOverride,
  onRunNow,
}: {
  tools: DiscoveredMcpTool[];
  selectedTool: string;
  mode: McpForceMode;
  note: string;
  argsJson: string;
  busy: boolean;
  onSelectTool: (v: string) => void;
  onModeChange: (v: McpForceMode) => void;
  onNoteChange: (v: string) => void;
  onArgsChange: (v: string) => void;
  onAddOverride: () => void;
  onRunNow: () => void;
}) {
  const { tr } = useLocale();
  if (tools.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 text-xs">
      <select aria-label={tr('اختيار أداة MCP', 'Select MCP tool')} value={selectedTool} onChange={(e) => onSelectTool(e.target.value)} className="rounded border border-[var(--border)] bg-transparent px-2 py-1.5 text-xs">
        {tools.map((tool) => <option key={tool.namespacedName} value={tool.namespacedName}>{tool.serverName} · {tool.rawToolName}</option>)}
      </select>
      <div className="flex flex-wrap gap-1.5">
        <select aria-label={tr('وضع الإجبار', 'Force mode')} value={mode} onChange={(e) => { const next = asMcpForceMode(e.target.value); if (next) onModeChange(next); }} className="rounded border border-[var(--border)] bg-transparent px-2 py-1 text-xs">
          <option value="once">{tr('إجبار للرد القادم', 'Force next reply')}</option>
          <option value="always">{tr('إجبار في كل رد', 'Force every reply')}</option>
          <option value="prefer">{tr('تفضيل الأداة', 'Prefer tool')}</option>
        </select>
        <button type="button" disabled={busy || !selectedTool} onClick={onAddOverride} className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2.5 py-1 font-medium hover:bg-black/5">
          <Plus size={12} />{tr('تثبيت للوكيل', 'Force tool')}
        </button>
      </div>
      <input value={note} onChange={(e) => onNoteChange(e.target.value)} placeholder={tr('تعليمات اختيارية للوكيل…', 'Optional note for the agent…')} className="rounded border border-[var(--border)] bg-transparent px-2 py-1 text-xs" />
      <div className="flex flex-col gap-1">
        <textarea dir="ltr" rows={2} value={argsJson} onChange={(e) => onArgsChange(e.target.value)} aria-label={tr('معاملات JSON', 'Tool JSON arguments')} className="rounded border border-[var(--border)] bg-transparent px-2 py-1 font-mono text-[11px]" />
        <button type="button" disabled={busy || !selectedTool} onClick={onRunNow} className="inline-flex items-center justify-center gap-1 rounded bg-[#0f766e] px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50">
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}{tr('تشغيل وجلب الآن', 'Run & retrieve now')}
        </button>
      </div>
    </div>
  );
}

export function ChatMcpToolsControl({ chatId }: ChatMcpToolsControlProps) {
  const { tr } = useLocale();
  const [overrides, setOverrides] = useState<McpChatToolOverride[]>([]);
  const [tools, setTools] = useState<DiscoveredMcpTool[]>([]);
  const [selectedTool, setSelectedTool] = useState('');
  const [mode, setMode] = useState<McpForceMode>('once');
  const [note, setNote] = useState('');
  const [argsJson, setArgsJson] = useState('{}');
  const [busy, setBusy] = useState(false);
  const [runResult, setRunResult] = useState<McpRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!chatId) return undefined;
    const controller = new AbortController();
    void externalMcpApi.getChatTools(chatId, controller.signal).then(
      (res) => {
        if (controller.signal.aborted) return null;
        setOverrides(res.overrides); setTools(res.availableTools);
        setSelectedTool((prev) => prev || res.availableTools[0]?.namespacedName || ''); setError(null);
        return null;
      },
      () => null,
    );
    return () => controller.abort();
  }, [chatId]);

  if (!chatId || (tools.length === 0 && overrides.length === 0)) return null;

  const saveOverride = async (update: { upsert: McpChatToolOverride } | { remove: string }) => {
    setBusy(true); setError(null);
    try { const saved = await externalMcpApi.updateChatTool(chatId, update); setOverrides(saved.overrides); }
    catch (err) { setError(err instanceof Error ? err.message : tr('تعذّر تحديث أدوات المحادثة.', 'Failed to update chat tools.')); }
    finally { setBusy(false); }
  };

  const addOverride = async () => {
    if (!selectedTool) return;
    const entry: McpChatToolOverride = { namespacedName: selectedTool, mode };
    if (note.trim()) entry.note = note.trim();
    await saveOverride({ upsert: entry });
    setNote('');
  };

  const runNow = async () => {
    if (!selectedTool) return;
    let parsedArgs: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(argsJson || '{}');
      // A list, null or a bare value is not a set of named arguments; never run with them dropped.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        setError(tr('المعاملات لازم تكون JSON object.', 'Arguments must be a JSON object.'));
        return;
      }
      parsedArgs = Object.fromEntries(Object.entries(raw));
    } catch { setError(tr('صيغة JSON غير صحيحة.', 'Invalid JSON arguments.')); return; }
    setBusy(true); setError(null); setRunResult(null);
    try { setRunResult(await externalMcpApi.runChatTool(chatId, selectedTool, parsedArgs)); }
    catch (err) { setError(err instanceof Error ? err.message : tr('فشل تشغيل الأداة.', 'Tool execution failed.')); }
    finally { setBusy(false); }
  };

  return (
    <section className="wa-contact-section" aria-labelledby="chat-mcp-tools-heading">
      <div className="wa-contact-section-head">
        <h3 id="chat-mcp-tools-heading" className="inline-flex items-center gap-1.5 text-xs font-semibold">
          <Wrench size={14} aria-hidden="true" />{tr('أدوات MCP في المحادثة', 'MCP Tools for this chat')}
        </h3>
      </div>
      <OverridesList overrides={overrides} busy={busy} onRemove={(name) => void saveOverride({ remove: name })} />
      <ToolActionForm tools={tools} selectedTool={selectedTool} mode={mode} note={note} argsJson={argsJson} busy={busy} onSelectTool={setSelectedTool} onModeChange={setMode} onNoteChange={setNote} onArgsChange={setArgsJson} onAddOverride={() => void addOverride()} onRunNow={() => void runNow()} />
      {error && <p role="alert" className="mt-1.5 text-xs text-red-700">{error}</p>}
      {runResult && <pre dir="ltr" className="mt-2 max-h-40 overflow-auto rounded border border-[var(--border)] bg-black/5 p-2 text-[11px]">{runResult.ok ? JSON.stringify(runResult.content, null, 2) : (runResult.error ?? 'Error')}</pre>}
    </section>
  );
}
