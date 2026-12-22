import { useEffect, useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { teamCoordinatorReadApi, type TeamMemberPage } from '../../api/team-coordinator';
import { TEAM_MODES, TEAM_RISKS, teamRuntimeApi, type TeamMode, type TeamRisk, type TeamRuntimeControlsPatch, type TeamRuntimeControlsView } from '../../api/team-runtime';
import { confirmDialog } from '../confirm';

const MODE_LABELS: Record<TeamMode, [string, string]> = {
  shadow: ['تجربة بدون إرسال', 'Shadow (no sending)'],
  copilot: ['مساعد بموافقتك', 'Copilot (your approval)'],
  autopilot: ['تلقائي', 'Autopilot'],
  paused: ['موقوف', 'Paused'],
};
const RISK_LABELS: Record<TeamRisk, [string, string]> = {
  standard: ['عادي', 'Standard'],
  sensitive: ['حساس', 'Sensitive'],
  employment: ['شؤون توظيف', 'Employment'],
};

/**
 * #260 slice 4: the owner's view of the facts the team delivery fence reads for one project.
 * Defaults are closed (shadow, sensitive, no release, no escalation, nobody opted in). Changing a
 * control records a decision only; the fence still checks enrollment, grants and approval per send.
 */
export function TeamRuntimeControlsPanel({ projectId }: { projectId: string }) {
  const { tr, language } = useLocale();
  const [revision, setRevision] = useState(0);
  const key = `${projectId}:${revision}`;
  const [state, setState] = useState<{ key: string; controls: TeamRuntimeControlsView | null; members: TeamMemberPage | null; failed: boolean }>({ key: '', controls: null, members: null, failed: false });
  const current = state.key === key ? state : null;
  const controls = current?.controls ?? null;
  const members = current?.members ?? null;
  const failed = current?.failed ?? false;
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const c = new AbortController();
    const run = async () => {
      try {
        const [loaded, roster] = await Promise.all([
          teamRuntimeApi.getControls(projectId, c.signal),
          teamCoordinatorReadApi.listMembers(projectId, { signal: c.signal }),
        ]);
        if (!c.signal.aborted) setState({ key, controls: loaded, members: roster, failed: false });
      } catch {
        if (!c.signal.aborted) setState({ key, controls: null, members: null, failed: true });
      }
    };
    void run();
    return () => c.abort();
  }, [projectId, key]);

  const run = async (work: (signal: AbortSignal) => Promise<TeamRuntimeControlsView | void>) => {
    if (mutation.current) return;
    const c = new AbortController();
    mutation.current = c;
    setSaving(true);
    setSaveFailed(false);
    try {
      const next = await work(c.signal);
      if (c.signal.aborted) return;
      if (next) setState(prev => ({ ...prev, key, controls: next }));
      else setRevision(n => n + 1);
    } catch {
      if (!c.signal.aborted) setSaveFailed(true);
    } finally {
      if (mutation.current === c) { mutation.current = null; if (!c.signal.aborted) setSaving(false); }
    }
  };
  const update = (patch: TeamRuntimeControlsPatch) => run(signal => teamRuntimeApi.updateControls(projectId, patch, signal));
  const changeMode = async (mode: TeamMode) => {
    if (mode === 'autopilot' && !(await confirmDialog({
      title: tr('تشغيل الإرسال التلقائي؟', 'Turn on autopilot?'),
      description: tr('الرسائل المعتمدة ممكن تتبعت من غير ما تراجع كل واحدة، طالما باقي الشروط متحققة.', 'Approved messages may send without reviewing each one, as long as every other check passes.'),
      confirmLabel: tr('تشغيل', 'Turn on'), tone: 'danger',
    }))) return;
    await update({ projectMode: mode });
  };
  const toggleOptIn = (memberId: string, optedIn: boolean) => run(signal => teamRuntimeApi.setOptIn(projectId, memberId, optedIn, signal));

  const when = (value: number | null) => value === null ? null
    : new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(value);
  const activeMembers = members?.members.filter(member => !member.revoked) ?? [];
  const optedIn = new Set(controls?.optedInMemberIds ?? []);

  return <section className="tc-section flex flex-col gap-3" aria-labelledby={`tc-runtime-${projectId}`}>
    <div className="tc-executive-toolbar">
      <h3 id={`tc-runtime-${projectId}`}>{tr('إعدادات إرسال رسائل الفريق', 'Team message delivery controls')}</h3>
      <button type="button" className="tc-secondary" disabled={saving || (!controls && !failed)} onClick={() => setRevision(n => n + 1)}>{tr('تحديث', 'Refresh')}</button>
    </div>
    <p className="text-sm text-[var(--text-muted)]">{tr('كل مشروع بيبدأ مقفول: تجربة بدون إرسال، ومحدش موافق على استقبال رسائل. التغيير هنا قرار بس، وكل رسالة لسه بتتراجع وقت الإرسال.', 'Every project starts closed: shadow mode and nobody opted in. A change here records a decision; each message is still checked when it sends.')}</p>
    {saveFailed && <p className="tc-state" role="alert">{tr('التغيير ما اتحفظش. جرّب تاني.', 'The change was not saved. Try again.')}</p>}
    {failed ? <p className="tc-state" role="alert">{tr('الإعدادات مش متاحة دلوقتي أو مش عندك صلاحية تديرها.', 'Controls are unavailable or you cannot manage this project.')}</p>
      : !controls ? <output className="tc-state block">{tr('جارٍ التحميل…', 'Loading…')}</output>
      : <>
        <div className="tc-runtime-grid grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span>{tr('طريقة التشغيل', 'Mode')}</span>
            <select value={controls.projectMode} disabled={saving} onChange={event => { const mode = TEAM_MODES.find(item => item === event.target.value); if (mode) void changeMode(mode); }}>
              {TEAM_MODES.map(mode => <option key={mode} value={mode}>{tr(...MODE_LABELS[mode])}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>{tr('درجة الحساسية', 'Risk level')}</span>
            <select value={controls.risk} disabled={saving} onChange={event => { const risk = TEAM_RISKS.find(item => item === event.target.value); if (risk) void update({ risk }); }}>
              {TEAM_RISKS.map(risk => <option key={risk} value={risk}>{tr(...RISK_LABELS[risk])}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={controls.paused} disabled={saving} onChange={event => void update({ paused: event.target.checked })}/>
            <span>{tr('إيقاف مؤقت لكل رسائل المشروع', 'Pause every message for this project')}</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={controls.releaseApprovedAt !== null} disabled={saving} onChange={event => void update({ releaseApproved: event.target.checked })}/>
            <span>{tr('موافقة على بدء الإرسال الفعلي', 'Approve live release')}{controls.releaseApprovedAt !== null && <> · <time dateTime={new Date(controls.releaseApprovedAt).toISOString()}>{when(controls.releaseApprovedAt)}</time></>}</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={controls.humanEscalationReady} disabled={saving} onChange={event => void update({ humanEscalationReady: event.target.checked })}/>
            <span>{tr('فيه شخص جاهز يستلم التصعيد', 'A person is ready to take escalations')}</span>
          </label>
        </div>
        {controls.updatedAt !== null && <p className="text-sm text-[var(--text-muted)]">{tr('آخر تعديل', 'Last changed')} <time dateTime={new Date(controls.updatedAt).toISOString()}>{when(controls.updatedAt)}</time></p>}
        <h4>{tr('مين وافق يستقبل رسائل الفريق', 'Who agreed to receive team messages')}</h4>
        {activeMembers.length === 0 ? <p className="tc-state">{tr('مفيش أعضاء مسجلين نشطين في الصفحة دي.', 'No active enrolled members on this page.')}</p>
          : <ul className="tc-roster-list">{activeMembers.map(member => <li className="tc-roster-row" key={member.memberId}>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={optedIn.has(member.memberId)} disabled={saving} onChange={event => void toggleOptIn(member.memberId, event.target.checked)}/>
              <bdi>{member.memberId}</bdi>
            </label>
          </li>)}</ul>}
        {members?.nextCursor && <p className="text-sm text-[var(--text-muted)]">{tr('فيه أعضاء أكتر. اعرضهم من تبويب الفريق.', 'More members exist. See them in the Team tab.')}</p>}
      </>}
  </section>;
}
