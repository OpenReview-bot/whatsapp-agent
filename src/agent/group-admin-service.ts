import {
  type GroupRecord,
} from '../domain/group-store';
import {
  mapGroupCreated,
  mapGroupInviteRevoked,
  mapGroupLeft,
  mapGroupParticipantsChanged,
  mapGroupSettingsChanged,
} from '../domain/event-catalog';
import type { SendResult } from '../domain/send-intent-service';
import {
  inviteLinkForCode,
  isGroupEphemeralDuration,
  isValidInviteCode,
  normalizeParticipantResults,
  validateGroupDescription,
  validateGroupSubject,
  type GroupMetadataSnapshot,
  type GroupParticipantAction,
} from '../transport/group-admin';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import {
  GroupAdminError,
  INVITE_TEXT,
  MAX_INVITE_MESSAGE_CHARS,
  PARTICIPANT_AUDIT_ACTIONS,
  isDirectChatId,
} from './group-admin-helpers';
import {
  type GroupConfirmationRequired,
  type GroupCreateResult,
  type GroupInviteResult,
  type GroupInviteSendResult,
  type GroupMetadataResult,
  type GroupParticipantOutcome,
  type GroupParticipantsResult,
  type GroupSettingsPatch,
  type GroupSettingsResult,
} from './group-admin-types';
export type {
  GroupAdminErrorCode,
  GroupAdminServiceDeps,
  GroupConfirmationRequired,
  GroupCreateResult,
  GroupInviteResult,
  GroupInviteSendResult,
  GroupJoinDecisionResult,
  GroupJoinPolicyPatch,
  GroupJoinPolicyResult,
  GroupJoinRequestsResult,
  GroupMetadataResult,
  GroupParticipantOutcome,
  GroupParticipantsResult,
  GroupSettingsPatch,
  GroupSettingsResult,
  GroupTransportPort,
} from './group-admin-types';
export { GroupAdminError } from './group-admin-helpers';
import { GroupJoinAdmin } from './group-admin-join';

/**
 * #501 slice 1: group metadata + invite lifecycle orchestration. Every
 * surface (REST, MCP, cockpit) goes through this service so the guards are
 * identical everywhere:
 *
 * - Invite mutation (revoke, send) is admin-only. The self role comes from a
 *   fresh-enough metadata snapshot; when metadata cannot be fetched the
 *   mutation fails closed instead of guessing.
 * - Invite sends ride the send ledger (FL-064 pacing + dedupe) keyed by
 *   invite generation, so a revoked code's sends can never replay, and an
 *   opted-out recipient is refused before anything is queued.
 * - Catalog events announce drift and rotations by field name and generation
 *   only — the invite code itself never leaves through an event or a log.
 */
export class GroupAdminService extends GroupJoinAdmin {
  listGroups(limit = 50, offset = 0): { groups: GroupRecord[]; total: number; limit: number; offset: number } {
    const { groups, total } = this.deps.store.list({ limit, offset });
    return { groups, total, limit, offset };
  }

  /**
   * The stored snapshot, refreshed when missing, stale, or forced. A failed
   * refresh serves the stored record when one exists (stale beats absent for
   * reads) and fails honestly when none does.
   */
  async getMetadata(groupId: string, options: { refresh?: boolean } = {}): Promise<GroupMetadataResult> {
    const validGroupId = this.validGroup(groupId);
    const stored = this.deps.store.get(validGroupId);
    const stale = !stored || this.now() - stored.fetchedAt > this.metadataTtlMs;
    if (!options.refresh && stored && !stale) {
      return { record: stored, refreshed: false, changedFields: [] };
    }
    try {
      return await this.refresh(validGroupId, stored !== undefined);
    } catch (error) {
      if (stored) {
        logEvent('warn', 'group_metadata_refresh_failed_serving_stale', {
          chat: hashChatId(validGroupId),
          error: describeErrorDetail(error),
        });
        return { record: stored, refreshed: false, changedFields: [] };
      }
      throw error;
    }
  }

  /** The current invite link. Participants may read it; the code is fetched fresh. */
  async getInvite(groupId: string, source: 'mcp' | 'ui'): Promise<GroupInviteResult> {
    const record = await this.requireParticipant(groupId);
    const code = await this.currentCode(record);
    this.deps.store.recordInviteAudit({
      groupId: record.groupId, action: 'get', outcome: `served:${source}`, createdAt: this.now(),
    });
    return this.inviteResult(record.groupId, code);
  }

  /** Revoke the invite link and rotate the code. Admin-only, fail closed. */
  async revokeInvite(groupId: string, source: 'mcp' | 'ui'): Promise<GroupInviteResult> {
    const record = await this.requireAdmin(groupId);
    let rotated: string | undefined;
    try {
      rotated = await this.deps.transport.revokeGroupInvite(record.groupId);
    } catch (error) {
      this.audit(record.groupId, 'revoke', 'transport_failed');
      throw new GroupAdminError('invite_unavailable', `Invite revocation failed: ${describeErrorDetail(error)}`);
    }
    if (!isValidInviteCode(rotated)) {
      // Baileys usually returns the new code; fall back to a fresh fetch.
      rotated = await this.fetchCode(record.groupId).catch(() => undefined);
    }
    if (!isValidInviteCode(rotated)) {
      this.audit(record.groupId, 'revoke', 'code_unavailable');
      throw new GroupAdminError('invite_unavailable', 'The invite was revoked but the rotated code could not be read');
    }
    const updated = this.deps.store.setInviteCode(record.groupId, rotated, this.now());
    this.audit(record.groupId, 'revoke', `revoked:${source}`);
    this.emit(mapGroupInviteRevoked({
      groupId: record.groupId, inviteGeneration: updated.inviteGeneration, actor: 'owner',
    }));
    return this.inviteResult(record.groupId, rotated);
  }

  /**
   * Send the invite link to one direct chat through the send ledger.
   * Admin-only; opted-out recipients are refused before queueing.
   */
  async sendInvite(
    groupId: string,
    chatId: string,
    options: { source: 'mcp' | 'ui'; message?: string; locale?: 'ar' | 'en' },
  ): Promise<GroupInviteSendResult> {
    const record = await this.requireAdmin(groupId);
    if (typeof chatId !== 'string' || chatId.length === 0 || chatId.length > 128 || !isDirectChatId(chatId)) {
      throw new GroupAdminError('invalid_recipient', 'chatId must be a direct WhatsApp chat id');
    }
    if (this.deps.isOptedOut(chatId)) {
      this.audit(record.groupId, 'send', 'recipient_opted_out', chatId);
      throw new GroupAdminError('recipient_opted_out', 'The recipient has opted out of messages from this number');
    }
    const code = await this.currentCode(record);
    const fresh = this.deps.store.get(record.groupId) ?? record;
    const link = inviteLinkForCode(code);
    const custom = options.message?.trim();
    if (custom !== undefined && custom.length > MAX_INVITE_MESSAGE_CHARS) {
      throw new GroupAdminError('invalid_recipient', `message must be at most ${MAX_INVITE_MESSAGE_CHARS} characters`);
    }
    const text = custom ? `${custom}\n${link}` : INVITE_TEXT[options.locale ?? 'ar'](fresh.subject, link);
    let result: SendResult;
    try {
      result = await this.deps.sendInviteText({
        sourceKind: options.source,
        sourceId: `group-invite:${record.groupId}:${chatId}`,
        sourceRevision: fresh.inviteGeneration,
        actionKind: 'text',
        chatId,
        text,
        policyRevision: this.deps.policyRevision(),
      });
    } catch (error) {
      this.audit(record.groupId, 'send', 'send_failed', chatId);
      throw new GroupAdminError('send_failed', `Invite send failed: ${describeErrorDetail(error)}`);
    }
    const state = result.intent.state;
    this.audit(
      record.groupId, 'send', state === 'failed' ? 'send_failed' : 'sent', chatId, result.intent.id,
    );
    if (state === 'failed') {
      throw new GroupAdminError('send_failed', 'The invite send was refused by the send ledger');
    }
    return {
      ...this.inviteResult(record.groupId, code),
      chatId,
      intentId: result.intent.id,
      state,
    };
  }

  // #501 slice 2: creation, participants, settings, leave. Every mutation
  // passes the same guard ladder: fresh-enough metadata, role guard,
  // per-target pre-checks, rate limit, transport, roster refresh, audit,
  // catalog event. Destructive actions (leave, removing an admin, bulk
  // removal) additionally wait on a two-step owner confirmation token.

  async createGroup(
    input: { subject: string; participants: readonly string[] },
    source: 'mcp' | 'ui',
  ): Promise<GroupCreateResult> {
    const subject = validateGroupSubject(input.subject);
    if (subject === undefined) {
      throw new GroupAdminError('invalid_subject', 'subject must be 1-100 characters');
    }
    const { accepted, refused } = this.screenParticipants(input.participants, 'add');
    if (accepted.length === 0) {
      throw new GroupAdminError('invalid_participant', 'createGroup needs at least one reachable participant');
    }
    this.takeMutationSlot('__create__');
    let snapshot: GroupMetadataSnapshot;
    try {
      snapshot = await this.deps.transport.createGroup(subject, accepted);
    } catch (error) {
      throw new GroupAdminError('transport_failed', `Group creation failed: ${describeErrorDetail(error)}`);
    }
    const { record } = this.deps.store.upsertSnapshot(snapshot);
    this.adminAudit(record.groupId, 'create', `created:${source}`, accepted);
    this.emit(mapGroupCreated({
      groupId: record.groupId, subject: record.subject, participantCount: record.participantCount, actor: 'owner',
    }));
    return { group: record, added: accepted, refused };
  }

  async updateParticipants(
    groupId: string,
    action: GroupParticipantAction,
    participants: readonly string[],
    options: { source: 'mcp' | 'ui'; confirmationToken?: string },
  ): Promise<GroupParticipantsResult | GroupConfirmationRequired> {
    const record = action === 'add'
      ? await this.requireAddGuard(groupId)
      : await this.requireAdmin(groupId);
    const { accepted, refused } = this.screenParticipants(participants, action, record);
    const auditAction = PARTICIPANT_AUDIT_ACTIONS[action];
    if (accepted.length === 0 && options.confirmationToken !== undefined) {
      // A presented token is always validated, even when every target now
      // refuses: a spent or mismatched token fails closed, never silently.
      this.confirmationGate(
        record.groupId, auditAction,
        { groupId: record.groupId, action, participants: [...accepted].toSorted() },
        accepted, [], options.confirmationToken, action,
      );
    }
    if (accepted.length === 0) {
      this.adminAudit(record.groupId, auditAction, 'all_refused', [], refused.map((entry) => entry.reason).join(','));
      return { results: refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })), record, refreshed: false };
    }
    const destructiveReasons = this.destructiveReasons(action, accepted, record);
    if (destructiveReasons.length > 0 || options.confirmationToken !== undefined) {
      const gate = this.confirmationGate(
        record.groupId, auditAction,
        { groupId: record.groupId, action, participants: [...accepted].toSorted() },
        accepted, destructiveReasons, options.confirmationToken, action,
      );
      if (gate) {
        this.adminAudit(record.groupId, auditAction, 'confirmation_required', accepted, destructiveReasons.join(','));
        return gate;
      }
    }
    this.takeMutationSlot(record.groupId);
    let transportResults: Array<{ jid: string; status: string }>;
    try {
      transportResults = await this.deps.transport.updateGroupParticipants(record.groupId, accepted, action);
    } catch (error) {
      this.adminAudit(record.groupId, auditAction, 'transport_failed', accepted);
      throw new GroupAdminError('transport_failed', `Participant ${action} failed: ${describeErrorDetail(error)}`);
    }
    const normalized = normalizeParticipantResults(transportResults, accepted);
    const results: GroupParticipantOutcome[] = [
      ...refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
      ...normalized.map((entry) => entry.ok
        ? { jid: entry.jid, outcome: 'ok' as const, status: entry.status }
        : { jid: entry.jid, outcome: 'failed' as const, status: entry.status }),
    ];
    const succeeded = normalized.filter((entry) => entry.ok).length;
    this.adminAudit(
      record.groupId, auditAction,
      succeeded === accepted.length ? `done:${options.source}` : `partial:${options.source}`,
      accepted, `${succeeded}/${accepted.length} ok`,
    );
    this.emit(mapGroupParticipantsChanged({
      groupId: record.groupId, action,
      requested: accepted.length, succeeded, failed: accepted.length - succeeded, actor: 'owner',
    }));
    const refreshed = await this.refreshAfterMutation(record.groupId);
    return { results, record: refreshed.record, refreshed: refreshed.refreshed };
  }

  async updateSubject(groupId: string, subject: string, source: 'mcp' | 'ui'): Promise<GroupSettingsResult> {
    const record = await this.requireEditGuard(groupId);
    const valid = validateGroupSubject(subject);
    if (valid === undefined) {
      throw new GroupAdminError('invalid_subject', 'subject must be 1-100 characters');
    }
    this.takeMutationSlot(record.groupId);
    try {
      await this.deps.transport.updateGroupSubject(record.groupId, valid);
    } catch (error) {
      this.adminAudit(record.groupId, 'subject', 'transport_failed');
      throw new GroupAdminError('transport_failed', `Subject update failed: ${describeErrorDetail(error)}`);
    }
    this.adminAudit(record.groupId, 'subject', `done:${source}`);
    this.emit(mapGroupSettingsChanged({ groupId: record.groupId, changedFields: ['subject'], actor: 'owner' }));
    const refreshed = await this.refreshAfterMutation(record.groupId);
    return { ...refreshed, changedFields: ['subject'] };
  }

  async updateDescription(groupId: string, description: string | null, source: 'mcp' | 'ui'): Promise<GroupSettingsResult> {
    const record = await this.requireEditGuard(groupId);
    const valid = validateGroupDescription(description);
    if (valid === undefined) {
      throw new GroupAdminError('invalid_description', 'description must be at most 512 characters');
    }
    this.takeMutationSlot(record.groupId);
    try {
      await this.deps.transport.updateGroupDescription(record.groupId, valid ?? undefined);
    } catch (error) {
      this.adminAudit(record.groupId, 'description', 'transport_failed');
      throw new GroupAdminError('transport_failed', `Description update failed: ${describeErrorDetail(error)}`);
    }
    this.adminAudit(record.groupId, 'description', `done:${source}`);
    this.emit(mapGroupSettingsChanged({ groupId: record.groupId, changedFields: ['description'], actor: 'owner' }));
    const refreshed = await this.refreshAfterMutation(record.groupId);
    return { ...refreshed, changedFields: ['description'] };
  }

  async updatePicture(groupId: string, imageBase64: string, source: 'mcp' | 'ui'): Promise<GroupSettingsResult> {
    const record = await this.requireEditGuard(groupId);
    const image = this.decodePicture(imageBase64);
    this.takeMutationSlot(record.groupId);
    try {
      await this.deps.transport.updateGroupPicture(record.groupId, image);
    } catch (error) {
      this.adminAudit(record.groupId, 'picture', 'transport_failed');
      throw new GroupAdminError('transport_failed', `Picture update failed: ${describeErrorDetail(error)}`);
    }
    this.adminAudit(record.groupId, 'picture', `done:${source}`, [], `${image.byteLength} bytes`);
    this.emit(mapGroupSettingsChanged({ groupId: record.groupId, changedFields: ['picture'], actor: 'owner' }));
    const refreshed = await this.refreshAfterMutation(record.groupId);
    return { ...refreshed, changedFields: ['picture'] };
  }

  async updateSettings(groupId: string, patch: GroupSettingsPatch, source: 'mcp' | 'ui'): Promise<GroupSettingsResult> {
    const record = await this.requireAdmin(groupId);
    const changedFields: string[] = [];
    const calls: Array<() => Promise<void>> = [];
    if (patch.announce !== undefined && patch.announce !== record.announce) {
      changedFields.push('announce');
      calls.push(() => this.deps.transport.setGroupAnnouncement(record.groupId, patch.announce === true));
    }
    if (patch.restrict !== undefined && patch.restrict !== record.restrict) {
      changedFields.push('restrict');
      calls.push(() => this.deps.transport.setGroupLocked(record.groupId, patch.restrict === true));
    }
    if (patch.memberAddMode !== undefined && patch.memberAddMode !== record.memberAddMode) {
      changedFields.push('memberAddMode');
      calls.push(() => this.deps.transport.setGroupMemberAddMode(record.groupId, patch.memberAddMode === true));
    }
    if (patch.joinApprovalMode !== undefined && patch.joinApprovalMode !== record.joinApprovalMode) {
      changedFields.push('joinApprovalMode');
      calls.push(() => this.deps.transport.setGroupJoinApprovalMode(record.groupId, patch.joinApprovalMode === true));
    }
    if (patch.ephemeralDuration !== undefined) {
      if (!isGroupEphemeralDuration(patch.ephemeralDuration)) {
        throw new GroupAdminError('invalid_settings', 'ephemeralDuration must be 0, 86400, 604800, or 7776000');
      }
      if (patch.ephemeralDuration !== (record.ephemeralDuration ?? 0)) {
        changedFields.push('ephemeralDuration');
        const seconds = patch.ephemeralDuration;
        calls.push(() => this.deps.transport.setGroupEphemeral(record.groupId, seconds));
      }
    }
    if (calls.length === 0) {
      throw new GroupAdminError('invalid_settings', 'settings patch changes nothing');
    }
    this.takeMutationSlot(record.groupId);
    try {
      for (const call of calls) await call();
    } catch (error) {
      this.adminAudit(record.groupId, 'settings', 'transport_failed', [], changedFields.join(','));
      throw new GroupAdminError('transport_failed', `Settings update failed: ${describeErrorDetail(error)}`);
    }
    this.adminAudit(record.groupId, 'settings', `done:${source}`, [], changedFields.join(','));
    this.emit(mapGroupSettingsChanged({ groupId: record.groupId, changedFields, actor: 'owner' }));
    const refreshed = await this.refreshAfterMutation(record.groupId);
    return { ...refreshed, changedFields };
  }

  async leaveGroup(
    groupId: string,
    options: { source: 'mcp' | 'ui'; confirmationToken?: string },
  ): Promise<{ record: GroupRecord; left: true } | GroupConfirmationRequired> {
    const record = await this.requireParticipant(groupId);
    const gate = this.confirmationGate(
      record.groupId, 'leave',
      { groupId: record.groupId, action: 'leave' },
      [], ['leave_group'], options.confirmationToken,
    );
    if (gate) {
      this.adminAudit(record.groupId, 'leave', 'confirmation_required');
      return gate;
    }
    this.takeMutationSlot(record.groupId);
    try {
      await this.deps.transport.leaveGroup(record.groupId);
    } catch (error) {
      this.adminAudit(record.groupId, 'leave', 'transport_failed');
      throw new GroupAdminError('transport_failed', `Leaving the group failed: ${describeErrorDetail(error)}`);
    }
    const updated = this.deps.store.markLeft(record.groupId, this.now());
    this.adminAudit(record.groupId, 'leave', `done:${options.source}`);
    this.emit(mapGroupLeft({ groupId: record.groupId, actor: 'owner' }));
    return { record: updated, left: true };
  }

  listAudit(groupId: string, limit = 50) {
    const validGroupId = this.validGroup(groupId);
    return this.deps.store.listAdminAudit(validGroupId, limit);
  }
}
