import type { Dispatch, FormEvent, RefObject, SetStateAction } from 'react';
import { useLocale } from '../../locale-context';
import { MAX_MEMBER_CONTEXT, type RosterMember } from './ceo-command-data';
import { validExecutivePhone } from './executive-validation';

export interface CeoTeamRosterProps {
  roster: RosterMember[];
  memberName: string; setMemberName: Dispatch<SetStateAction<string>>;
  memberRole: string; setMemberRole: Dispatch<SetStateAction<string>>;
  memberPhone: string; setMemberPhone: Dispatch<SetStateAction<string>>;
  memberContext: string; setMemberContext: Dispatch<SetStateAction<string>>;
  editingMemberId: string | null;
  memberNameRef: RefObject<HTMLInputElement | null>;
  saving: boolean;
  handleAddRoster: (e: FormEvent) => Promise<void>;
  startEditMember: (member: RosterMember) => void;
  cancelEditMember: () => void;
  handleDeleteRoster: (id: string) => Promise<void>;
}

/** The team roster section: the add or edit member form and the member list. */
export function CeoTeamRoster({
  roster, memberName, setMemberName, memberRole, setMemberRole, memberPhone, setMemberPhone,
  memberContext, setMemberContext, editingMemberId, memberNameRef, saving,
  handleAddRoster, startEditMember, cancelEditMember, handleDeleteRoster,
}: CeoTeamRosterProps) {
  const { tr } = useLocale();
  return (
    <div className="tc-section flex flex-col gap-3">
      <h3 className="text-base font-semibold">{tr('دليل الفريق (Team Roster)', 'Team Roster')} ({roster.length})</h3>
      <form onSubmit={(e) => void handleAddRoster(e)} className="tc-form">
        <label className="flex flex-col gap-1 text-sm"><span>{tr('اسم العضو', 'Member name')}</span><input ref={memberNameRef} type="text" value={memberName} onChange={(e) => setMemberName(e.target.value)} aria-label={tr('اسم العضو', 'Member name')} placeholder={tr('الاسم', 'Name')} disabled={saving} className="min-h-10 w-36 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" /></label>
        <label className="flex flex-col gap-1 text-sm"><span>{tr('الدور', 'Role')}</span><input type="text" value={memberRole} onChange={(e) => setMemberRole(e.target.value)} aria-label={tr('الدور', 'Role')} placeholder={tr('الدور', 'Role')} disabled={saving} className="min-h-10 w-36 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" /></label>
        <label className="flex flex-col gap-1 text-sm"><span>{tr('رقم العضو', 'Member phone')}</span><input type="tel" dir="ltr" value={memberPhone} aria-invalid={!!memberPhone.trim() && !validExecutivePhone(memberPhone) || undefined} onChange={(e) => setMemberPhone(e.target.value)} aria-label={tr('رقم العضو', 'Member phone')} placeholder="+20…" disabled={saving} className="min-h-10 w-40 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" /></label>
        <label className="tc-member-context flex flex-col gap-1 text-sm">
          <span>{tr('مين هو ومسؤول عن إيه', 'Who they are and what they own')}</span>
          <textarea value={memberContext} onChange={(e) => setMemberContext(e.target.value)} maxLength={MAX_MEMBER_CONTEXT} rows={3} dir="auto" disabled={saving}
            placeholder={tr('مثال: مسؤول الـ media buying لكل العملاء، بيتابع الـ campaigns على Meta و TikTok، وبيرجعله أي حاجة تخص الـ budget أو الـ ads.', 'e.g. Owns media buying for all clients, runs Meta and TikTok campaigns; anything about budgets or ads goes to them.')}
            className="rounded-md border border-[var(--wa-border)] bg-transparent px-3 py-2 text-sm" />
          <small className="text-[var(--wa-text-muted)]">{tr('يحيى بيستخدم الوصف ده عشان يعرف يوجّه الشغل والمتابعات للشخص الصح.', 'Yahya uses this to send work and follow-ups to the right person.')} <bdi>{memberContext.length}/{MAX_MEMBER_CONTEXT}</bdi></small>
        </label>
        <button type="submit" disabled={saving || !memberName.trim() || !validExecutivePhone(memberPhone)} className="min-h-10 rounded-md border border-[var(--wa-border)] px-3 text-sm font-medium">
          {editingMemberId ? tr('حفظ التعديلات', 'Save changes') : tr('إضافة عضو', 'Add Member')}
        </button>
        {editingMemberId && <button type="button" onClick={cancelEditMember} disabled={saving} className="min-h-10 rounded-md px-3 text-sm">{tr('إلغاء التعديل', 'Cancel edit')}</button>}
      </form>
      {memberPhone.trim() && !validExecutivePhone(memberPhone) && <p className="tc-danger text-sm">{tr('أدخل الرقم بكود الدولة، مثلاً +201xxxxxxxxx.', 'Enter the number with its country code, e.g. +201xxxxxxxxx.')}</p>}
      {roster.length === 0 ? <p className="tc-state">{tr('لم تتم إضافة أعضاء بعد.', 'No roster members yet.')}</p> : (
        <ul className="tc-roster-list">
          {roster.map((m) => (
            <li key={m.id} className="tc-roster-row">
              <span className="font-medium">{m.name}</span>
              <span className="text-[var(--wa-text-muted)]">({m.role})</span>
              <span dir="ltr" className="text-[var(--wa-text-muted)]">{m.phone}</span>
              <span className="tc-roster-actions">
                <button type="button" onClick={() => startEditMember(m)} disabled={saving} aria-label={tr('تعديل ', 'Edit ') + m.name} className="tc-remove">{tr('تعديل','Edit')}</button>
                <button type="button" onClick={() => void handleDeleteRoster(m.id)} disabled={saving} aria-label={tr('إزالة ', 'Remove ') + m.name} className="tc-danger tc-remove">{tr('إزالة','Remove')}</button>
              </span>
              {m.context
                ? <p className="tc-roster-context" dir="auto">{m.context}</p>
                : <p className="tc-roster-context tc-roster-context-empty">{tr('مفيش وصف لمسؤولياته لسه، اضغط تعديل وضيفه.', 'No responsibilities described yet; use Edit to add them.')}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
