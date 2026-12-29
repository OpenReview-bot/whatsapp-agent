import { useCallback, useEffect, useState } from 'react';
import { ImagePlus, Link2, Lock, LogOut, Megaphone, ShieldCheck, Timer, UserCheck, UserMinus, UserPlus, Users } from 'lucide-react';
import { api, ApiError, type GroupMutationResult } from '../api/client';
import type { GroupAuditDto, GroupJoinPolicyDto, GroupJoinRequestDto, GroupMetadataDto } from '../api/types';
import { useLocale } from '../locale-context';
import { confirmDialog } from './confirm';

/**
 * #501: the group card in the cockpit. Slice 1 rendered the durable snapshot
 * read-only; slice 2 adds management for admins — subject/description/picture
 * edits, settings toggles, participant add/remove/promote/demote, and leave.
 * Destructive actions run the API's two-step confirmation: the first call
 * returns a token, the owner confirms in a dialog, the second call executes.
 * The invite code never renders here.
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

function shortJid(jid: string): string {
  return jid.split('@')[0] ?? jid;
}

/** #501 slice 4: one JID per line (commas tolerated) in the policy list drafts. */
function parsePolicyListDraft(draft: string): string[] {
  return draft.split(/[\n,]/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export function GroupMetadataCard({ groupId }: { groupId: string }) {
  const { tr, language } = useLocale();
  // Keyed by groupId: a result for another group renders as loading, so the
  // effect never needs a synchronous reset.
  const [result, setResult] = useState<{ groupId: string; state: CardState } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [subjectDraft, setSubjectDraft] = useState('');
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [addDraft, setAddDraft] = useState('');
  const [audit, setAudit] = useState<GroupAuditDto[]>([]);
  // #501 slice 3: pending join requests; null until the first queue load.
  const [joinRequests, setJoinRequests] = useState<GroupJoinRequestDto[] | null>(null);
  // #501 slice 4: the auto-policy draft; null until the first policy load.
  const [policy, setPolicy] = useState<GroupJoinPolicyDto | null>(null);
  const [allowlistDraft, setAllowlistDraft] = useState('');
  const [denylistDraft, setDenylistDraft] = useState('');
  const [delayMinutesDraft, setDelayMinutesDraft] = useState('0');
  const [maxPerHourDraft, setMaxPerHourDraft] = useState('20');

  const loadJoinRequests = useCallback(async (refresh: boolean) => {
    try {
      const queue = await api.getGroupJoinRequests(groupId, refresh);
      setJoinRequests(queue.requests);
      if (refresh && (queue.autoApproved > 0 || queue.autoRejected > 0)) {
        setNote(tr(
          `السياسة قررت تلقائيًا: ${queue.autoApproved} موافقة، ${queue.autoRejected} رفض.`,
          `Policy auto-decided: ${queue.autoApproved} approved, ${queue.autoRejected} rejected.`,
        ));
      }
    } catch {
      setJoinRequests((current) => current ?? []);
    }
  }, [groupId, tr]);

  const loadJoinPolicy = useCallback(async () => {
    try {
      const { policy: loaded } = await api.getGroupJoinPolicy(groupId);
      setPolicy(loaded);
      setAllowlistDraft(loaded.allowlist.join('\n'));
      setDenylistDraft(loaded.denylist.join('\n'));
      setDelayMinutesDraft(String(Math.round(loaded.autoApproveDelayMs / 60000)));
      setMaxPerHourDraft(String(loaded.maxAutoDecisionsPerHour));
    } catch {
      setPolicy((current) => current);
    }
  }, [groupId]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const { group } = await api.getGroupMetadata(groupId, { signal });
      setResult({ groupId, state: { kind: 'loaded', group } });
      setSubjectDraft(group.subject);
      setDescriptionDraft(group.description ?? '');
      const auditResult = await api.getGroupAudit(groupId, 5).catch(() => ({ audit: [] as GroupAuditDto[] }));
      setAudit(auditResult.audit);
      if (group.selfRole === 'admin' || group.selfRole === 'superadmin') {
        await loadJoinRequests(false);
        await loadJoinPolicy();
      }
    } catch (error) {
      if (signal?.aborted) return;
      setResult({
        groupId,
        state: error instanceof ApiError && error.status === 501 ? { kind: 'unavailable' } : { kind: 'error' },
      });
    }
  }, [groupId, loadJoinRequests, loadJoinPolicy]);

  useEffect(() => {
    const controller = new AbortController();
    const loadGroup = async () => {
      try {
        const { group } = await api.getGroupMetadata(groupId, { signal: controller.signal });
        setResult({ groupId, state: { kind: 'loaded', group } });
        setSubjectDraft(group.subject);
        setDescriptionDraft(group.description ?? '');
        const auditResult = await api.getGroupAudit(groupId, 5).catch(() => ({ audit: [] as GroupAuditDto[] }));
        setAudit(auditResult.audit);
        if (group.selfRole === 'admin' || group.selfRole === 'superadmin') {
          await loadJoinRequests(false);
          await loadJoinPolicy();
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setResult({
          groupId,
          state: error instanceof ApiError && error.status === 501 ? { kind: 'unavailable' } : { kind: 'error' },
        });
      }
    };
    void loadGroup();
    return () => controller.abort();
  }, [groupId, loadJoinRequests, loadJoinPolicy]);

  const state: CardState | null = result?.groupId === groupId ? result.state : null;

  const runMutation = async (run: () => Promise<GroupMutationResult>, confirmTitle?: string) => {
    setBusy(true);
    setNote(null);
    try {
      let outcome = await run();
      if (outcome.confirmationRequired && outcome.confirmationToken) {
        const confirmed = await confirmDialog({
          title: confirmTitle ?? tr('تأكيد الإجراء', 'Confirm this action'),
          description: tr('الإجراء ده محتاج تأكيدك قبل ما يتنفذ.', 'This action needs your confirmation before it runs.'),
          confirmLabel: tr('نفّذ', 'Confirm'),
          tone: 'danger',
        });
        if (!confirmed) {
          setNote(tr('اتلغى الإجراء.', 'Action cancelled.'));
          return;
        }
        outcome = await run();
      }
      if (outcome.group) {
        setResult({ groupId, state: { kind: 'loaded', group: outcome.group } });
        setSubjectDraft(outcome.group.subject);
        setDescriptionDraft(outcome.group.description ?? '');
      } else {
        await load();
      }
      const failed = outcome.results?.filter((entry) => entry.outcome !== 'ok') ?? [];
      const mismatched = (outcome.mismatchedFields ?? []).join(', ');
      setNote(outcome.verification === 'not_verified'
        ? tr(`واتساب لسه بيورّي القيمة القديمة في: ${mismatched}. ممكن التغيير ماحصلش.`, `WhatsApp still shows the old value for: ${mismatched}. The change may not have landed.`)
        : outcome.verification === 'unverifiable' && outcome.refreshed === false
          ? tr('اتبعت، بس مقدرناش نقرا الجروب تاني نتأكد.', 'Sent, but the group could not be read back to confirm it.')
          : failed.length > 0
            ? tr(`خلص مع ${failed.length} نتيجة مش ناجحة.`, `Done with ${failed.length} unsuccessful result(s).`)
            : tr('تم.', 'Done.'));
      const auditResult = await api.getGroupAudit(groupId, 5).catch(() => ({ audit: [] as GroupAuditDto[] }));
      setAudit(auditResult.audit);
    } catch (error) {
      setNote(error instanceof ApiError ? error.message : tr('حصلت مشكلة، جرّب تاني.', 'Something went wrong, try again.'));
    } finally {
      setBusy(false);
    }
  };

  // #501 slice 3: decide one queued request; the response carries the
  // refreshed queue, and an approval also refreshes the roster.
  const decideJoinRequest = async (action: 'approve' | 'reject', jid: string) => {
    setBusy(true);
    setNote(null);
    try {
      const outcome = await api.decideGroupJoinRequests(groupId, action, [jid]);
      setJoinRequests(outcome.requests);
      const failed = outcome.results.filter((entry) => entry.outcome !== 'ok');
      setNote(failed.length > 0
        ? tr(`الطلب لسه مستني: ${failed[0]?.reason ?? failed[0]?.status ?? ''}`, `Request still pending: ${failed[0]?.reason ?? failed[0]?.status ?? ''}`)
        : action === 'approve'
          ? tr('تمت الموافقة على الطلب.', 'Join request approved.')
          : tr('تم رفض الطلب.', 'Join request rejected.'));
      if (action === 'approve' && failed.length === 0) await load();
      const auditResult = await api.getGroupAudit(groupId, 5).catch(() => ({ audit: [] as GroupAuditDto[] }));
      setAudit(auditResult.audit);
    } catch (error) {
      setNote(error instanceof ApiError ? error.message : tr('حصلت مشكلة، جرّب تاني.', 'Something went wrong, try again.'));
    } finally {
      setBusy(false);
    }
  };

  // #501 slice 4: save the auto-policy draft; the server validates
  // fail-closed and evaluates the pending queue under the new policy.
  const saveJoinPolicy = async () => {
    if (!policy) return;
    setBusy(true);
    setNote(null);
    try {
      const saved = await api.updateGroupJoinPolicy(groupId, {
        enabled: policy.enabled,
        autoApprove: policy.autoApprove,
        autoRejectDenylist: policy.autoRejectDenylist,
        allowlist: parsePolicyListDraft(allowlistDraft),
        denylist: parsePolicyListDraft(denylistDraft),
        approveMethods: policy.approveMethods,
        maxAutoDecisionsPerHour: Number(maxPerHourDraft),
        autoApproveDelayMs: Number(delayMinutesDraft) * 60000,
      });
      setPolicy(saved.policy);
      setAllowlistDraft(saved.policy.allowlist.join('\n'));
      setDenylistDraft(saved.policy.denylist.join('\n'));
      setDelayMinutesDraft(String(Math.round(saved.policy.autoApproveDelayMs / 60000)));
      setMaxPerHourDraft(String(saved.policy.maxAutoDecisionsPerHour));
      await loadJoinRequests(false);
      setNote(tr(
        `اتحفظت السياسة (نسخة ${saved.policy.revision}) واتقرر تلقائيًا: ${saved.autoApproved} موافقة، ${saved.autoRejected} رفض.`,
        `Policy saved (revision ${saved.policy.revision}); auto-decided: ${saved.autoApproved} approved, ${saved.autoRejected} rejected.`,
      ));
      const auditResult = await api.getGroupAudit(groupId, 5).catch(() => ({ audit: [] as GroupAuditDto[] }));
      setAudit(auditResult.audit);
    } catch (error) {
      setNote(error instanceof ApiError ? error.message : tr('حصلت مشكلة، جرّب تاني.', 'Something went wrong, try again.'));
    } finally {
      setBusy(false);
    }
  };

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
  const isAdmin = group.selfRole === 'admin' || group.selfRole === 'superadmin';
  const canEditInfo = isAdmin || !group.restrict;
  const adminCount = group.participants.filter((participant) => participant.role !== 'member').length;
  const updated = new Date(group.fetchedAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short',
  });

  const onPicture = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const base64 = dataUrl.split(',')[1] ?? '';
      if (base64) void runMutation(() => api.updateGroupPicture(groupId, base64));
    });
    reader.readAsDataURL(file);
  };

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

      {canEditInfo && (
        <div className="wa-group-actions">
          <label className="wa-group-action-row">
            <span>{tr('الاسم', 'Subject')}</span>
            <input value={subjectDraft} maxLength={100} onChange={(event) => setSubjectDraft(event.target.value)} disabled={busy} />
            <button type="button" disabled={busy || subjectDraft.trim() === group.subject} onClick={() => void runMutation(() => api.updateGroupSubject(groupId, subjectDraft))}>
              {tr('حفظ', 'Save')}
            </button>
          </label>
          <label className="wa-group-action-row">
            <span>{tr('الوصف', 'Description')}</span>
            <input value={descriptionDraft} maxLength={512} onChange={(event) => setDescriptionDraft(event.target.value)} disabled={busy} />
            <button type="button" disabled={busy || descriptionDraft.trim() === (group.description ?? '')} onClick={() => void runMutation(() => api.updateGroupDescription(groupId, descriptionDraft.trim() || null))}>
              {tr('حفظ', 'Save')}
            </button>
          </label>
          <label className="wa-group-action-row">
            <span><ImagePlus size={13} aria-hidden="true" /> {tr('الصورة', 'Picture')}</span>
            <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={(event) => onPicture(event.target.files?.[0])} />
          </label>
        </div>
      )}

      {isAdmin && (
        <div className="wa-group-actions">
          <fieldset className="wa-group-action-row">
            <legend className="sr-only">{tr('إعدادات المجموعة', 'Group settings')}</legend>
            {([
              ['announce', group.announce, tr('المشرفون بس بيكتبوا', 'Admins only post')],
              ['restrict', group.restrict, tr('المشرفون بس بيعدّلوا', 'Admins only edit')],
              ['memberAddMode', group.memberAddMode, tr('أي عضو يضيف', 'Members can add')],
              ['joinApprovalMode', group.joinApprovalMode, tr('الانضمام بموافقة', 'Join approval')],
            ] as const).map(([field, value, label]) => (
              <button
                key={field}
                type="button"
                className={`wa-group-toggle${value ? ' is-on' : ''}`}
                aria-pressed={value}
                disabled={busy}
                onClick={() => void runMutation(() => api.updateGroupSettings(groupId, { [field]: !value }))}
              >
                {label}
              </button>
            ))}
            <label className="wa-group-ephemeral">
              <span>{tr('رسائل مؤقتة', 'Disappearing')}</span>
              <select
                value={group.ephemeralDuration ?? 0}
                disabled={busy}
                onChange={(event) => void runMutation(() => api.updateGroupSettings(groupId, { ephemeralDuration: Number(event.target.value) }))}
              >
                <option value={0}>{tr('مقفولة', 'Off')}</option>
                <option value={86400}>{tr('يوم', '24 hours')}</option>
                <option value={604800}>{tr('أسبوع', '7 days')}</option>
                <option value={7776000}>{tr('90 يوم', '90 days')}</option>
              </select>
            </label>
          </fieldset>

          <ul className="wa-group-participants" aria-label={tr('المشاركون', 'Participants')}>
            {group.participants.map((participant) => (
              <li key={participant.jid}>
                <span dir="ltr">{shortJid(participant.jid)}</span>
                <span className="wa-group-card-role">{roleLabel(participant.role, tr)}</span>
                {participant.role === 'member' && (
                  <button type="button" disabled={busy} onClick={() => void runMutation(() => api.updateGroupParticipants(groupId, 'promote', [participant.jid]))}>
                    {tr('ترقية', 'Promote')}
                  </button>
                )}
                {participant.role === 'admin' && (
                  <button type="button" disabled={busy} onClick={() => void runMutation(() => api.updateGroupParticipants(groupId, 'demote', [participant.jid]))}>
                    {tr('تخفيض', 'Demote')}
                  </button>
                )}
                {participant.role !== 'superadmin' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      let token: string | undefined;
                      void runMutation(async () => {
                        const outcome = await api.updateGroupParticipants(groupId, 'remove', [participant.jid], token);
                        token = outcome.confirmationToken;
                        return outcome;
                      }, tr('إزالة المشارك؟', 'Remove this participant?'));
                    }}
                  >
                    <UserMinus size={12} aria-hidden="true" /> {tr('إزالة', 'Remove')}
                  </button>
                )}
              </li>
            ))}
          </ul>

          {(group.joinApprovalMode || (joinRequests?.length ?? 0) > 0) && (
            <div className="wa-group-join-queue">
              <div className="wa-group-action-row">
                <span>
                  <UserCheck size={13} aria-hidden="true" />{' '}
                  {tr(`طلبات الانضمام (${joinRequests?.length ?? 0})`, `Join requests (${joinRequests?.length ?? 0})`)}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void loadJoinRequests(true)}
                >
                  {tr('تحديث', 'Refresh')}
                </button>
              </div>
              {joinRequests !== null && joinRequests.length === 0 && (
                <p className="wa-group-card-note">{tr('مفيش طلبات مستنية.', 'No pending requests.')}</p>
              )}
              <ul className="wa-group-participants" aria-label={tr('طلبات الانضمام المستنية', 'Pending join requests')}>
                {(joinRequests ?? []).map((request) => (
                  <li key={`${request.jid}:${request.generation}`}>
                    <span dir="ltr">{shortJid(request.jid)}</span>
                    <span className="wa-group-card-role">
                      {request.method === 'invite_link'
                        ? tr('رابط دعوة', 'Invite link')
                        : request.method === 'non_admin_add'
                          ? tr('إضافة عضو', 'Member add')
                          : request.method === 'linked_group_join'
                            ? tr('مجموعة مرتبطة', 'Linked group')
                            : tr('طلب انضمام', 'Join request')}
                      {' · '}
                      {new Date(request.requestedAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US', { dateStyle: 'short', timeStyle: 'short' })}
                    </span>
                    <button type="button" disabled={busy} onClick={() => void decideJoinRequest('approve', request.jid)}>
                      <UserCheck size={12} aria-hidden="true" /> {tr('موافقة', 'Approve')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => void decideJoinRequest('reject', request.jid)}>
                      <UserMinus size={12} aria-hidden="true" /> {tr('رفض', 'Reject')}
                    </button>
                  </li>
                ))}
              </ul>
              {policy && (
                <fieldset className="wa-group-join-policy">
                  <legend>
                    {tr(`سياسة القرار التلقائي (نسخة ${policy.revision})`, `Auto-decision policy (revision ${policy.revision})`)}
                  </legend>
                  <div className="wa-group-action-row">
                    <button
                      type="button"
                      className={`wa-group-toggle${policy.enabled ? ' is-on' : ''}`}
                      aria-pressed={policy.enabled}
                      disabled={busy}
                      onClick={() => setPolicy({ ...policy, enabled: !policy.enabled })}
                    >
                      {tr('تفعيل السياسة', 'Policy enabled')}
                    </button>
                    <label className="wa-group-ephemeral">
                      <span>{tr('موافقة تلقائية', 'Auto-approve')}</span>
                      <select
                        value={policy.autoApprove}
                        disabled={busy}
                        onChange={(event) => setPolicy({
                          ...policy,
                          autoApprove: event.target.value === 'all' ? 'all'
                            : event.target.value === 'allowlist' ? 'allowlist' : 'none',
                        })}
                      >
                        <option value="none">{tr('مقفولة', 'Off')}</option>
                        <option value="allowlist">{tr('قائمة السماح بس', 'Allowlist only')}</option>
                        <option value="all">{tr('الكل (مع الحراس)', 'Everyone (guarded)')}</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className={`wa-group-toggle${policy.autoRejectDenylist ? ' is-on' : ''}`}
                      aria-pressed={policy.autoRejectDenylist}
                      disabled={busy}
                      onClick={() => setPolicy({ ...policy, autoRejectDenylist: !policy.autoRejectDenylist })}
                    >
                      {tr('رفض قائمة الحظر', 'Reject denylist')}
                    </button>
                  </div>
                  <fieldset className="wa-group-action-row">
                    <legend className="sr-only">{tr('طرق طلب مسموحة للموافقة', 'Request methods eligible for auto-approve')}</legend>
                    {([
                      ['invite_link', tr('رابط دعوة', 'Invite link')],
                      ['non_admin_add', tr('إضافة عضو', 'Member add')],
                      ['linked_group_join', tr('مجموعة مرتبطة', 'Linked group')],
                    ] as const).map(([method, label]) => (
                      <button
                        key={method}
                        type="button"
                        className={`wa-group-toggle${policy.approveMethods.includes(method) ? ' is-on' : ''}`}
                        aria-pressed={policy.approveMethods.includes(method)}
                        disabled={busy}
                        onClick={() => setPolicy({
                          ...policy,
                          approveMethods: policy.approveMethods.includes(method)
                            ? policy.approveMethods.filter((entry) => entry !== method)
                            : [...policy.approveMethods, method],
                        })}
                      >
                        {label}
                      </button>
                    ))}
                  </fieldset>
                  <label className="wa-group-action-row">
                    <span>{tr('قائمة السماح (JID في كل سطر)', 'Allowlist (one JID per line)')}</span>
                    <textarea
                      value={allowlistDraft}
                      rows={3}
                      disabled={busy}
                      onChange={(event) => setAllowlistDraft(event.target.value)}
                    />
                  </label>
                  <label className="wa-group-action-row">
                    <span>{tr('قائمة الحظر (JID في كل سطر)', 'Denylist (one JID per line)')}</span>
                    <textarea
                      value={denylistDraft}
                      rows={3}
                      disabled={busy}
                      onChange={(event) => setDenylistDraft(event.target.value)}
                    />
                  </label>
                  <div className="wa-group-action-row">
                    <label className="wa-group-ephemeral">
                      <span>{tr('أقصى قرارات/ساعة', 'Max decisions/hour')}</span>
                      <input
                        type="number" min={1} max={120} value={maxPerHourDraft} disabled={busy}
                        onChange={(event) => setMaxPerHourDraft(event.target.value)}
                      />
                    </label>
                    <label className="wa-group-ephemeral">
                      <span>{tr('تأخير الموافقة (دقائق)', 'Approval delay (minutes)')}</span>
                      <input
                        type="number" min={0} max={1440} value={delayMinutesDraft} disabled={busy}
                        onChange={(event) => setDelayMinutesDraft(event.target.value)}
                      />
                    </label>
                    <button type="button" disabled={busy} onClick={() => void saveJoinPolicy()}>
                      {tr('حفظ السياسة', 'Save policy')}
                    </button>
                  </div>
                  <p className="wa-group-card-note">
                    {tr(
                      'اللي انسحب من رسايل الرقم ده عمره ما بيتم الموافقة عليه تلقائيًا، وقائمة الحظر بتترفض قبل أي موافقة.',
                      'Opted-out requesters are never auto-approved, and the denylist is rejected before any approval.',
                    )}
                  </p>
                </fieldset>
              )}
            </div>
          )}

          <label className="wa-group-action-row">
            <span><UserPlus size={13} aria-hidden="true" /> {tr('إضافة', 'Add')}</span>
            <input
              value={addDraft}
              placeholder={tr('رقم أو JID', 'Phone or JID')}
              onChange={(event) => setAddDraft(event.target.value)}
              disabled={busy}
            />
            <button
              type="button"
              disabled={busy || addDraft.trim().length === 0}
              onClick={() => {
                const target = addDraft.trim();
                setAddDraft('');
                void runMutation(() => api.updateGroupParticipants(groupId, 'add', [target]));
              }}
            >
              {tr('أضف', 'Add')}
            </button>
          </label>

          <div className="wa-group-action-row">
            <button
              type="button"
              className="wa-group-leave"
              disabled={busy}
              onClick={() => {
                let token: string | undefined;
                void runMutation(async () => {
                  const outcome = await api.leaveGroup(groupId, token);
                  token = outcome.confirmationToken;
                  return outcome;
                }, tr('مغادرة المجموعة؟', 'Leave this group?'));
              }}
            >
              <LogOut size={13} aria-hidden="true" /> {tr('مغادرة المجموعة', 'Leave group')}
            </button>
          </div>
        </div>
      )}

      {note && <output className="wa-group-card-note">{note}</output>}
      {audit.length > 0 && (
        <ul className="wa-group-audit" aria-label={tr('آخر إجراءات الإدارة', 'Recent admin actions')}>
          {audit.map((entry) => (
            <li key={entry.id}>
              <span>{entry.action}</span>
              <span>{entry.outcome}</span>
              <span>{new Date(entry.createdAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US', { dateStyle: 'short', timeStyle: 'short' })}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="wa-group-card-note">
        {tr('آخر تحديث للبيانات: ', 'Metadata updated: ')}
        <bdi dir="ltr">{updated}</bdi>
      </p>
    </section>
  );
}
