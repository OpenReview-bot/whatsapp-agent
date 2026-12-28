import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, Hand, RefreshCw, Scale, Users } from 'lucide-react';
import {
  assignmentApi,
  type AssignmentSettingsSnapshot,
  type AssignmentStrategy,
  type BlindQueueTicket,
} from '../api/assignment';
import type { ChatSummary } from '../api/types';
import { useLocale } from '../locale-context';

export interface AssignmentQueuePanelProps {
  initialSettings?: AssignmentSettingsSnapshot;
  initialQueue?: BlindQueueTicket[];
  onClaimed?: (chatId: string, chat?: ChatSummary) => void;
}

const STRATEGY_META: readonly {
  value: AssignmentStrategy;
  ar: string;
  en: string;
  hintAr: string;
  hintEn: string;
}[] = [
  {
    value: 'manual',
    ar: 'يدوي (افتراضي)',
    en: 'Manual (default)',
    hintAr: 'توزيع المحادثات يدويًا بدون إسناد تلقائي.',
    hintEn: 'Owner assigns conversations manually.',
  },
  {
    value: 'round_robin',
    ar: 'تدوير',
    en: 'Round robin',
    hintAr: 'الأقدم في آخر إسناد بين الأعضاء المتاحين.',
    hintEn: 'Oldest last-assigned among available members.',
  },
  {
    value: 'load_balanced',
    ar: 'موازن للحمل',
    en: 'Load balanced',
    hintAr: 'الأقل في عدد المحادثات المفتوحة المسندة.',
    hintEn: 'Fewest open assigned conversations.',
  },
  {
    value: 'pick_next',
    ar: 'طابور أعمى',
    en: 'Pick next',
    hintAr: 'استلام ذرّي بالترتيب بدون عرض بيانات العميل قبل الاستلام.',
    hintEn: 'Atomic FIFO claim with no contact details shown before claim.',
  },
];

function formatWait(waitMs: number, tr: (ar: string, en: string) => string): string {
  const minutes = Math.floor(Math.max(0, waitMs) / 60_000);
  if (minutes < 1) return tr('أقل من دقيقة', '<1m');
  if (minutes < 60) return tr(`${minutes} د`, `${minutes}m`);
  const hours = Math.floor(minutes / 60);
  return tr(`${hours} س`, `${hours}h`);
}

export function AssignmentQueuePanel({ initialSettings, initialQueue, onClaimed }: AssignmentQueuePanelProps) {
  const { tr } = useLocale();
  const [settings, setSettings] = useState<AssignmentSettingsSnapshot | null>(initialSettings ?? null);
  const [queue, setQueue] = useState<BlindQueueTicket[]>(initialQueue ?? []);
  const [assignee, setAssignee] = useState<string>('owner');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const requestGenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refresh = useCallback(async (options?: { preserveMessages?: boolean }) => {
    const gen = ++requestGenRef.current;
    if (!options?.preserveMessages) setError(null);
    try {
      const [nextSettings, nextQueue] = await Promise.all([
        assignmentApi.getSettings(),
        assignmentApi.getQueue(),
      ]);
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setSettings(nextSettings);
      setQueue(nextQueue);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (!options?.preserveMessages) {
        setError(err instanceof Error ? err.message : tr('تعذّر تحميل حالة الطابور.', 'Could not load queue state.'));
      }
    }
  }, [tr]);

  useEffect(() => {
    if (initialSettings && initialQueue) return () => undefined;
    const gen = ++requestGenRef.current;
    Promise.all([assignmentApi.getSettings(), assignmentApi.getQueue()])
      .then(([nextSettings, nextQueue]) => {
        if (!mountedRef.current || gen !== requestGenRef.current) return undefined;
        setSettings(nextSettings);
        setQueue(nextQueue);
        return undefined;
      })
      .catch((err) => {
        if (!mountedRef.current || gen !== requestGenRef.current) return undefined;
        setError(err instanceof Error ? err.message : tr('تعذّر تحميل حالة الطابور.', 'Could not load queue state.'));
        return undefined;
      });
    return () => { requestGenRef.current += 1; };
  }, [initialQueue, initialSettings, tr]);

  const handleStrategy = async (strategy: AssignmentStrategy) => {
    requestGenRef.current += 1;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await assignmentApi.setStrategy(strategy);
      if (!mountedRef.current) return;
      setSettings(updated);
      setNotice(tr('تم تحديث استراتيجية الإسناد.', 'Assignment strategy updated.'));
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : tr('تعذّر تحديث الاستراتيجية.', 'Could not update strategy.'));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleToggleOptOut = async (memberId: string, nextOptOut: boolean) => {
    requestGenRef.current += 1;
    setBusy(true);
    setError(null);
    try {
      await assignmentApi.setOptOut(memberId, nextOptOut);
      await refresh();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : tr('تعذّر تحديث التوافر.', 'Could not update availability.'));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleClaimNext = async () => {
    requestGenRef.current += 1;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const outcome = await assignmentApi.claimNext(assignee);
      if (!mountedRef.current) return;
      if (outcome.claimed && outcome.chatId) {
        setNotice(tr('تم استلام المحادثة التالية.', 'Claimed the next conversation.'));
        await refresh({ preserveMessages: true });
        if (mountedRef.current) onClaimed?.(outcome.chatId, outcome.chat);
      } else {
        setNotice(tr('لا توجد محادثات في الانتظار حاليًا.', 'No unassigned conversations waiting.'));
        await refresh({ preserveMessages: true });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : tr('تعذّر استلام المحادثة.', 'Could not claim conversation.'));
      await refresh({ preserveMessages: true });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const activeStrategy = settings?.strategy ?? 'manual';

  return (
    <div className="flex flex-col gap-4 px-3 py-3 text-[13px]" data-testid="assignment-queue-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
          <Scale size={15} aria-hidden="true" />
          {tr('استراتيجية الإسناد', 'Assignment strategy')}
        </span>
        <button
          type="button"
          className="wa-filter"
          onClick={() => void refresh()}
          disabled={busy}
          aria-label={tr('تحديث الطابور', 'Refresh queue')}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </div>

      <fieldset className="flex flex-wrap gap-1.5" style={{ minInlineSize: 0, border: 0, marginInline: 0, paddingInline: 0 }}>
        <legend className="sr-only">{tr('اختيار استراتيجية الإسناد', 'Choose assignment strategy')}</legend>
        {STRATEGY_META.map((option) => (
          <button
            key={option.value}
            type="button"
            data-strategy={option.value}
            className={'wa-filter ' + (activeStrategy === option.value ? 'is-active' : '')}
            aria-pressed={activeStrategy === option.value}
            disabled={busy}
            title={tr(option.hintAr, option.hintEn)}
            onClick={() => void handleStrategy(option.value)}
          >
            {tr(option.ar, option.en)}
          </button>
        ))}
      </fieldset>

      {error && <p className="text-[12px] text-red-700" role="alert">{error}</p>}
      {notice && <output className="text-[12px] text-foreground/80">{notice}</output>}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
            <Hand size={15} aria-hidden="true" />
            {tr('الطابور الأعمى (FIFO)', 'Blind queue (FIFO)')} ({queue.length})
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="wa-claim-assignee">{tr('المستلم', 'Claim as')}</label>
          <select
            id="wa-claim-assignee"
            className="wa-filter"
            value={assignee}
            onChange={(event) => setAssignee(event.target.value)}
            disabled={busy}
          >
            <option value="owner">{tr('أنا (المالك)', 'Me (Owner)')}</option>
            {(settings?.members ?? []).map((member) => (
              <option key={member.id} value={member.id} disabled={!member.active || member.optedOut}>
                {member.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="wa-filter is-active"
            disabled={busy || queue.length === 0}
            onClick={() => void handleClaimNext()}
          >
            {tr('استلام التالي', 'Claim next')}
          </button>
        </div>

        {queue.length === 0 ? (
          <p className="text-[12px] text-foreground/70">
            {tr('لا توجد محادثات بانتظار الاستلام.', 'No conversations waiting for claim.')}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5" aria-label={tr('تذاكر الطابور الأعمى', 'Blind queue tickets')}>
            {queue.map((item) => (
              <li
                key={item.ticketId}
                className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-2 text-[12px]"
              >
                <span className="font-medium text-foreground">
                  #{item.position} · {item.status === 'pending' ? tr('معلّقة', 'Pending') : tr('مفتوحة', 'Open')}
                  {item.isGroup ? ` · ${tr('مجموعة', 'Group')}` : ''}
                </span>
                <span className="inline-flex items-center gap-1 text-foreground/75">
                  <Clock size={12} aria-hidden="true" />
                  {formatWait(item.waitingMs, tr)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {settings && settings.members.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
            <Users size={15} aria-hidden="true" />
            {tr('توافر الفريق', 'Roster availability')}
          </span>
          <ul className="flex flex-col gap-1.5">
            {settings.members.map((member) => (
              <li
                key={member.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-2 text-[12px]"
              >
                <span className="flex flex-col">
                  <strong className="text-foreground">{member.name}</strong>
                  <span className="text-[11px] text-foreground/75">
                    {member.workStartHour}:00–{member.workEndHour}:00 · {tr(`${member.openAssignedCount} مفتوحة`, `${member.openAssignedCount} open`)}
                  </span>
                </span>
                <button
                  type="button"
                  className={'wa-filter ' + (member.optedOut ? '' : 'is-active')}
                  disabled={busy || !member.active}
                  aria-pressed={!member.optedOut}
                  onClick={() => void handleToggleOptOut(member.id, !member.optedOut)}
                >
                  {member.optedOut ? tr('موقوف', 'Opted out') : tr('متاح', 'Active')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
