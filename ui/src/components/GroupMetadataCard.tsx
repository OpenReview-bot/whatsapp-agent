import { useEffect, useState } from 'react';
import { Link2, Lock, Megaphone, ShieldCheck, Timer, UserCheck, Users } from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { GroupMetadataDto } from '../api/types';
import { useLocale } from '../locale-context';

/**
 * #501 slice 1: the read-only group card in the cockpit. It mirrors the
 * durable group snapshot (subject, settings, roster size, this number's
 * role, invite generation) and never shows the invite code or link — invite
 * actions live on the owner REST/MCP surfaces, not in the thread view.
 */

type CardState =
  | { kind: 'unavailable' }
  | { kind: 'error' }
  | { kind: 'loaded'; group: GroupMetadataDto };

function roleLabel(role: GroupMetadataDto['selfRole'], tr: (ar: string, en: string) => string): string {
  switch (role) {
    case 'superadmin': return tr('مالك المجموعة', 'Group owner');
    case 'admin': return tr('مشرف', 'Admin');
    case 'member': return tr('عضو', 'Member');
    case 'not_participant': return tr('مش مشارك', 'Not a participant');
    default: return tr('عضو', 'Member');
  }
}

function ephemeralLabel(seconds: number, tr: (ar: string, en: string) => string): string {
  if (seconds >= 604800) return tr('رسائل مؤقتة: أسبوع', 'Disappearing: 7 days');
  if (seconds >= 86400) return tr('رسائل مؤقتة: يوم', 'Disappearing: 24 hours');
  if (seconds >= 3600) return tr('رسائل مؤقتة: ساعة', 'Disappearing: 1 hour');
  return tr('رسائل مؤقتة مفعّلة', 'Disappearing messages on');
}

export function GroupMetadataCard({ groupId }: { groupId: string }) {
  const { tr, language } = useLocale();
  // Keyed by groupId: a result for another group renders as loading, so the
  // effect never needs a synchronous reset.
  const [result, setResult] = useState<{ groupId: string; state: CardState } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api.getGroupMetadata(groupId, { signal: controller.signal })
      .then(({ group }) => setResult({ groupId, state: { kind: 'loaded', group } }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({
          groupId,
          state: error instanceof ApiError && error.status === 501 ? { kind: 'unavailable' } : { kind: 'error' },
        });
      });
    return () => controller.abort();
  }, [groupId]);

  const state: CardState | null = result?.groupId === groupId ? result.state : null;
  if (state === null) {
    return (
      <section className="wa-group-card" aria-label={tr('بيانات المجموعة', 'Group details')}>
        <p className="wa-group-card-note">{tr('جارٍ تحميل بيانات المجموعة…', 'Loading group details…')}</p>
      </section>
    );
  }
  if (state.kind === 'unavailable') {
    return (
      <section className="wa-group-card" aria-label={tr('بيانات المجموعة', 'Group details')}>
        <p className="wa-group-card-note">{tr('إدارة المجموعات غير متاحة على وسيلة النقل الحالية', 'Group administration is not available on the current transport')}</p>
      </section>
    );
  }
  if (state.kind === 'error') {
    return (
      <section className="wa-group-card" aria-label={tr('بيانات المجموعة', 'Group details')}>
        <p className="wa-group-card-note">{tr('تعذّر تحميل بيانات المجموعة دلوقتي', 'Group details could not be loaded right now')}</p>
      </section>
    );
  }

  const { group } = state;
  const adminCount = group.participants.filter((participant) => participant.role !== 'member').length;
  const updated = new Date(group.fetchedAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short',
  });
  return (
    <section className="wa-group-card" aria-label={tr('بيانات المجموعة', 'Group details')}>
      <div className="wa-group-card-head">
        <Users size={16} aria-hidden="true" />
        <strong dir="auto">{group.subject || tr('مجموعة من غير اسم', 'Untitled group')}</strong>
        <span className="wa-group-card-role">
          <ShieldCheck size={13} aria-hidden="true" />
          {roleLabel(group.selfRole, tr)}
        </span>
      </div>
      {group.description && <p className="wa-group-card-desc" dir="auto">{group.description}</p>}
      <ul className="wa-group-card-pills">
        <li>
          <Users size={13} aria-hidden="true" />
          {tr(`${group.participantCount} مشارك`, `${group.participantCount} participants`)}
          {adminCount > 0 && tr(` · ${adminCount} مشرف`, ` · ${adminCount} admins`)}
        </li>
        {group.announce && (
          <li><Megaphone size={13} aria-hidden="true" />{tr('المشرفون بس بيكتبوا', 'Only admins can post')}</li>
        )}
        {group.restrict && (
          <li><Lock size={13} aria-hidden="true" />{tr('المشرفون بس بيعدّلوا الإعدادات', 'Only admins edit settings')}</li>
        )}
        {group.joinApprovalMode && (
          <li><UserCheck size={13} aria-hidden="true" />{tr('الانضمام بموافقة', 'Join approval on')}</li>
        )}
        {group.ephemeralDuration !== undefined && group.ephemeralDuration > 0 && (
          <li><Timer size={13} aria-hidden="true" />{ephemeralLabel(group.ephemeralDuration, tr)}</li>
        )}
        <li>
          <Link2 size={13} aria-hidden="true" />
          {tr(`رابط الدعوة: جيل ${group.inviteGeneration}`, `Invite link: generation ${group.inviteGeneration}`)}
        </li>
      </ul>
      <p className="wa-group-card-note">
        {tr('آخر تحديث للبيانات: ', 'Metadata updated: ')}
        <bdi dir="ltr">{updated}</bdi>
      </p>
    </section>
  );
}
