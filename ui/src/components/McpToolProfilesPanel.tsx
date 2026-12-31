import { useEffect, useState } from 'react';
import { mcpToolProfilesApi, type McpToolProfilesView } from '../api/mcp-tool-profiles';
import { useLocale } from '../locale-context';

/**
 * #1056 slice 3: which tool bundle the agent's own MCP server hands an outside host. The profile
 * is picked with MCP_TOOL_PROFILE in the environment of the standalone runner; this panel shows
 * the choice and what each bundle holds, and changes nothing.
 */
export function McpToolProfilesList({ view }: { view: McpToolProfilesView }) {
  const { tr } = useLocale();
  const describe: Record<McpToolProfilesView['profiles'][number]['name'], string> = {
    full: tr('كل الأدوات', 'Every tool'),
    core: tr('الشات والمسودات بس', 'Chats and drafts only'),
    support: tr('core + قراءة العملاء والـ CRM والمعرفة', 'Core plus reading contacts, CRM and knowledge'),
    sales: tr('core + الكتالوج والطلبات والـ pipeline', 'Core plus catalog, orders and pipeline'),
    readonly: tr('كل أداة بتقرا بس', 'Every read-only tool'),
  };
  return (
    <div className="flex flex-col gap-2">
      {view.invalid ? (
        <p role="alert" className="text-sm text-[var(--danger,#b91c1c)]">
          {tr('قيمة MCP_TOOL_PROFILE مش معروفة، فالـ MCP runner مش هيشتغل لحد ما تتصلح.', 'MCP_TOOL_PROFILE has an unknown value, so the MCP runner will not start until it is fixed.')}
        </p>
      ) : null}
      <ul className="flex flex-col gap-1 text-sm">
        {view.profiles.map((profile) => (
          <li key={profile.name} className="flex items-center justify-between gap-3 rounded-md border border-[var(--border)] px-3 py-1.5" aria-current={profile.name === view.selected ? 'true' : undefined}>
            <span>
              <span className="font-semibold">{profile.name}</span>
              <span className="opacity-70"> · {describe[profile.name]}</span>
            </span>
            <span className="tabular-nums">
              {tr(`${profile.toolCount} أداة`, `${profile.toolCount} tools`)}
              {profile.name === view.selected ? <span className="ms-2 font-semibold">{tr('(المختار)', '(selected)')}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-xs opacity-70">
        {tr(
          'الاختيار بيتعمل بـ MCP_TOOL_PROFILE في بيئة الـ MCP runner المستقل. الجلسة المتصلة بالـ runtime بتاخد أدواتها من الصلاحية اللي اتدّت لها.',
          'Set MCP_TOOL_PROFILE in the environment of the standalone MCP runner. A session attached to the runtime gets its tools from its attach grant.',
        )}
      </p>
    </div>
  );
}

export function McpToolProfilesPanel() {
  const { tr } = useLocale();
  const [view, setView] = useState<McpToolProfilesView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const next = await mcpToolProfilesApi.get(controller.signal);
        if (!controller.signal.aborted) setView(next);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, []);
  return (
    <section className="flex flex-col gap-2" aria-labelledby="wa-mcp-profiles">
      <h3 id="wa-mcp-profiles" className="font-semibold">{tr('أدوات الـ MCP اللي الـ agent بيديها', 'Tools the agent offers over MCP')}</h3>
      {view ? <McpToolProfilesList view={view} />
        : <p className="text-sm">{failed ? tr('معرفناش نحمّل الـ profiles.', 'Could not load the profiles.') : tr('بنحمّل…', 'Loading…')}</p>}
    </section>
  );
}
