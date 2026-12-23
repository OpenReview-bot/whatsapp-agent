import {
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { useLocale } from '../../locale-context';
import { isRecord, PREFIX, parseRoster, type RosterMember } from './ceo-command-data';
import { confirmDialog } from '../confirm';
import { validExecutivePhone } from './executive-validation';

export interface CeoRosterEditorDeps {
  tr: ReturnType<typeof useLocale>['tr'];
  setRoster: Dispatch<SetStateAction<RosterMember[]>>;
  loading: boolean;
  loadFailed: boolean;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  lockRef: MutableRefObject<boolean>;
}

/** The team roster add, edit and delete state for the CEO command panel. */
export function useCeoRosterEditor({
  tr, setRoster, loading, loadFailed, setSaving, setError, setNotice, lockRef,
}: CeoRosterEditorDeps) {
  const [memberName, setMemberName] = useState('');
  const [memberRole, setMemberRole] = useState('');
  const [memberPhone, setMemberPhone] = useState('');
  const [memberContext, setMemberContext] = useState('');
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const memberNameRef = useRef<HTMLInputElement>(null);

  const handleAddRoster = async (e: FormEvent) => {
    e.preventDefault();
    if (!memberName.trim() || !validExecutivePhone(memberPhone)) return;
    if (lockRef.current || loading || loadFailed) return;
    lockRef.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/roster`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(editingMemberId ? { id: editingMemberId } : {}),
          name: memberName.trim(), role: memberRole.trim() || 'team', phone: memberPhone.trim(), context: memberContext.trim(),
        }),
      });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(isRecord(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
      if (!isRecord(data) || !Array.isArray(data.roster) || !isRecord(data.member)) throw new Error(tr('تعذر تأكيد إضافة العضو', 'Member save could not be confirmed'));
      setRoster(parseRoster(data.roster));
      setMemberName('');
      setMemberRole('');
      setMemberPhone('');
      setMemberContext('');
      setNotice(editingMemberId ? tr('تم تحديث بيانات العضو.', 'Team member updated.') : tr('تمت إضافة العضو لدليل الفريق.', 'Team member saved.'));
      setEditingMemberId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر حفظ العضو.', 'Failed to save member.'));
    } finally {
      lockRef.current = false;
      setSaving(false);
    }
  };

  const startEditMember = (member: RosterMember) => {
    setEditingMemberId(member.id);
    setMemberName(member.name);
    setMemberRole(member.role);
    setMemberPhone(member.phone);
    setMemberContext(member.context);
    setNotice(null);
    setError(null);
    memberNameRef.current?.focus();
  };
  const cancelEditMember = () => {
    setEditingMemberId(null);
    setMemberName('');
    setMemberRole('');
    setMemberPhone('');
    setMemberContext('');
  };

  const handleDeleteRoster = async (id: string) => {
    if (lockRef.current || !(await confirmDialog({ title: tr('إزالة هذا العضو من الدليل؟','Remove this member from the roster?'), confirmLabel: tr('إزالة','Remove'), tone: 'danger' }))) return;
    if (lockRef.current || loading || loadFailed) return;
    lockRef.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/roster/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok || !isRecord(data) || data.ok !== true || !Array.isArray(data.roster)) throw new Error(tr('تعذر تنفيذ الإجراء', 'Action failed'));
      setRoster(parseRoster(data.roster));
      setNotice(tr('تم حذف العضو.', 'Member removed.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر تنفيذ الإجراء', 'Action failed'));
    } finally {
      lockRef.current = false;
      setSaving(false);
    }
  };

  return {
    memberName, setMemberName, memberRole, setMemberRole, memberPhone, setMemberPhone,
    memberContext, setMemberContext, editingMemberId, memberNameRef,
    handleAddRoster, startEditMember, cancelEditMember, handleDeleteRoster,
  };
}
