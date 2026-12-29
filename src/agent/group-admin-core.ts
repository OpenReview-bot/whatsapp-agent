import { randomBytes } from 'node:crypto';
import {
  type GroupAdminAction,
  type GroupRecord,
} from '../domain/group-store';
import {
  mapGroupInviteRevoked,
  mapGroupMetadataChanged,
  mapGroupSettingsChanged,
  type CatalogEmission,
} from '../domain/event-catalog';
import {
  BULK_REMOVE_THRESHOLD,
  MAX_GROUP_PICTURE_BYTES,
  MAX_PARTICIPANTS_PER_CALL,
  inviteLinkForCode,
  isGroupAdminRole,
  isValidInviteCode,
  normalizeParticipantJid,
  requireGroupJid,
  stripDevice,
  validateGroupPicture,
  type GroupMetadataSnapshot,
  type GroupParticipantAction,
} from '../transport/group-admin';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { verifyGroupWrite, type GroupWriteExpectation } from './group-write-verification';
import {
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_METADATA_TTL_MS,
  DEFAULT_MUTATION_LIMIT,
  DEFAULT_MUTATION_WINDOW_MS,
  GroupAdminError,
  sha256Hex,
} from './group-admin-helpers';
import {
  type GroupAdminServiceDeps,
  type GroupConfirmationRequired,
  type GroupInviteResult,
  type GroupMetadataResult,
  type GroupSettingsResult,
} from './group-admin-types';

/**
 * Shared state, guards, refresh and audit plumbing of the group admin service.
 * GroupJoinAdmin and GroupAdminService build on it.
 */
export class GroupAdminCore {
  protected readonly now: () => number;
  protected readonly metadataTtlMs: number;
  protected readonly mutationLimit: number;
  protected readonly mutationWindowMs: number;
  protected readonly approvalTtlMs: number;
  protected readonly mutationStamps = new Map<string, number[]>();
  /** #869: the last join-policy evaluation of each group, so overlapping runs take turns. */
  protected readonly joinPolicyRuns = new Map<string, Promise<unknown>>();

  constructor(protected readonly deps: GroupAdminServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.metadataTtlMs = deps.metadataTtlMs ?? DEFAULT_METADATA_TTL_MS;
    this.mutationLimit = deps.mutationLimit ?? DEFAULT_MUTATION_LIMIT;
    this.mutationWindowMs = deps.mutationWindowMs ?? DEFAULT_MUTATION_WINDOW_MS;
    this.approvalTtlMs = deps.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

  /** Adds follow WhatsApp semantics: any participant when memberAddMode is on, else admins only. */
  protected async requireAddGuard(groupId: string): Promise<GroupRecord> {
    const record = await this.requireParticipant(groupId);
    if (!isGroupAdminRole(record.selfRole) && !record.memberAddMode) {
      throw new GroupAdminError('not_admin', 'Adding participants requires a group admin while member-add mode is off');
    }
    return record;
  }

  /** Subject/description/picture edits follow the restrict flag, like WhatsApp itself. */
  protected async requireEditGuard(groupId: string): Promise<GroupRecord> {
    const record = await this.requireParticipant(groupId);
    if (!isGroupAdminRole(record.selfRole) && record.restrict) {
      throw new GroupAdminError('not_admin', 'Group info edits require a group admin while settings are restricted');
    }
    return record;
  }

  protected selfJidSet(): Set<string> {
    return new Set(this.deps.transport.selfJids().map(stripDevice));
  }

  /**
   * Per-target pre-checks that never reach the transport: malformed JIDs,
   * self targets, opted-out adds, and roster-state no-ops. The stored
   * roster is capped, so roster-state refusals apply only when the roster
   * is complete (participantCount within the stored prefix).
   */
  protected screenParticipants(
    participants: readonly string[],
    action: GroupParticipantAction,
    record?: GroupRecord,
  ): { accepted: string[]; refused: Array<{ jid: string; reason: string }> } {
    if (!Array.isArray(participants) || participants.length === 0 || participants.length > MAX_PARTICIPANTS_PER_CALL) {
      throw new GroupAdminError('invalid_participant', `participants must list 1-${MAX_PARTICIPANTS_PER_CALL} JIDs`);
    }
    const self = this.selfJidSet();
    const roster = new Map((record?.participants ?? []).map((entry) => [entry.jid, entry.role]));
    const rosterComplete = record !== undefined && record.participantCount <= record.participants.length;
    const accepted: string[] = [];
    const refused: Array<{ jid: string; reason: string }> = [];
    const seen = new Set<string>();
    for (const raw of participants) {
      const jid = normalizeParticipantJid(raw);
      if (jid === undefined) {
        refused.push({ jid: typeof raw === 'string' ? raw.slice(0, 64) : 'invalid', reason: 'invalid_participant' });
        continue;
      }
      if (seen.has(jid)) continue;
      seen.add(jid);
      if (self.has(jid)) {
        refused.push({ jid, reason: action === 'add' && record === undefined ? 'self' : 'self_protection' });
        continue;
      }
      if (action === 'add' && this.deps.isOptedOut(jid)) {
        refused.push({ jid, reason: 'recipient_opted_out' });
        continue;
      }
      if (record !== undefined && rosterComplete) {
        const role = roster.get(jid);
        if (action === 'add' && role !== undefined) {
          refused.push({ jid, reason: 'already_participant' });
          continue;
        }
        if (action !== 'add' && role === undefined) {
          refused.push({ jid, reason: 'not_participant' });
          continue;
        }
        if (action === 'promote' && role !== undefined && role !== 'member') {
          refused.push({ jid, reason: 'already_admin' });
          continue;
        }
        if (action === 'demote' && role === 'member') {
          refused.push({ jid, reason: 'not_admin' });
          continue;
        }
        if (action === 'demote' && role === 'superadmin') {
          refused.push({ jid, reason: 'superadmin' });
          continue;
        }
      }
      accepted.push(jid);
    }
    return { accepted, refused };
  }

  protected destructiveReasons(action: GroupParticipantAction, accepted: readonly string[], record: GroupRecord): string[] {
    if (action !== 'remove') return [];
    const reasons: string[] = [];
    const roster = new Map(record.participants.map((entry) => [entry.jid, entry.role]));
    if (accepted.some((jid) => roster.get(jid) === 'admin' || roster.get(jid) === 'superadmin')) {
      reasons.push('admin_removal');
    }
    if (accepted.length > BULK_REMOVE_THRESHOLD) reasons.push('bulk_removal');
    return reasons;
  }

  /**
   * Two-step owner confirmation: without a token, mint one bound to the
   * exact payload digest and return it; with a token, consume it or fail
   * closed. Returns undefined when the action may proceed.
   */
  protected confirmationGate(
    groupId: string,
    action: string,
    payload: Record<string, unknown>,
    targets: readonly string[],
    destructiveReasons: string[],
    confirmationToken?: string,
    summaryAction?: string,
  ): GroupConfirmationRequired | undefined {
    const payloadJson = JSON.stringify(payload);
    const digest = sha256Hex(payloadJson);
    if (confirmationToken !== undefined) {
      const consumed = this.deps.store.consumeApproval(
        sha256Hex(confirmationToken), groupId, action, digest, this.now(),
      );
      if (!consumed) {
        throw new GroupAdminError('confirmation_invalid', 'The confirmation token is invalid, expired, or already used');
      }
      return undefined;
    }
    const token = randomBytes(24).toString('base64url');
    const expiresAt = this.now() + this.approvalTtlMs;
    this.deps.store.createApproval({
      tokenHash: sha256Hex(token), groupId, action, payloadDigest: digest,
      payloadJson, createdAt: this.now(), expiresAt,
    });
    return {
      confirmationRequired: true,
      confirmationToken: token,
      expiresAt,
      summary: { action: summaryAction ?? action, groupId, targets: [...targets], destructiveReasons },
    };
  }

  protected takeMutationSlot(key: string): void {
    const now = this.now();
    const stamps = (this.mutationStamps.get(key) ?? []).filter((stamp) => now - stamp < this.mutationWindowMs);
    if (stamps.length >= this.mutationLimit) {
      throw new GroupAdminError('rate_limited', 'Group mutation rate limit reached; retry later');
    }
    stamps.push(now);
    this.mutationStamps.set(key, stamps);
  }

  protected decodePicture(imageBase64: string): Uint8Array {
    if (typeof imageBase64 !== 'string' || imageBase64.length === 0 || imageBase64.length > MAX_GROUP_PICTURE_BYTES * 2) {
      throw new GroupAdminError('invalid_picture', 'imageBase64 must encode a JPEG, PNG, or WebP image up to 512 KiB');
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(imageBase64, 'base64');
    } catch {
      throw new GroupAdminError('invalid_picture', 'imageBase64 is not valid base64');
    }
    // Buffer.from tolerates junk characters; a round-trip mismatch means the
    // payload was not clean base64.
    if (bytes.toString('base64').replace(/=+$/, '') !== imageBase64.replace(/\s/g, '').replace(/=+$/, '')) {
      throw new GroupAdminError('invalid_picture', 'imageBase64 is not valid base64');
    }
    const image = new Uint8Array(bytes);
    if (!validateGroupPicture(image)) {
      throw new GroupAdminError('invalid_picture', 'image must be a JPEG, PNG, or WebP up to 512 KiB');
    }
    return image;
  }

  /** Best-effort roster refresh after a mutation; stale beats absent. */
  protected async refreshAfterMutation(groupId: string): Promise<{ record: GroupRecord; refreshed: boolean }> {
    try {
      const { record } = await this.refresh(groupId, true);
      return { record, refreshed: true };
    } catch (error) {
      logEvent('warn', 'group_post_mutation_refresh_failed', {
        chat: hashChatId(groupId),
        error: describeErrorDetail(error),
      });
      const stored = this.deps.store.get(groupId);
      if (!stored) throw error;
      return { record: stored, refreshed: false };
    }
  }

  /**
   * #962: after a settings write, read the group back and report honestly whether the change
   * landed. A read-back that shows other values is audited as unverified, not done.
   */
  protected async finishSettingsWrite(
    groupId: string,
    action: GroupAdminAction,
    source: 'mcp' | 'ui',
    changedFields: string[],
    expected: GroupWriteExpectation,
    detail = '',
  ): Promise<GroupSettingsResult> {
    const refreshed = await this.refreshAfterMutation(groupId);
    const { verification, mismatchedFields } = verifyGroupWrite(expected, refreshed);
    if (verification === 'not_verified') {
      logEvent('warn', 'group_write_not_verified', { chat: hashChatId(groupId), action, fields: mismatchedFields.join(',') });
    }
    this.adminAudit(groupId, action, `${verification === 'not_verified' ? 'unverified' : 'done'}:${source}`, [], detail);
    this.emit(mapGroupSettingsChanged({ groupId, changedFields, actor: 'owner' }));
    return { ...refreshed, changedFields, verification, ...(verification === 'not_verified' ? { mismatchedFields } : {}) };
  }

  protected adminAudit(
    groupId: string,
    action: GroupAdminAction,
    outcome: string,
    targets: readonly string[] = [],
    detail = '',
  ): void {
    this.deps.store.recordAdminAudit({
      groupId, action, outcome, targets, detail, createdAt: this.now(),
    });
  }

  protected validGroup(groupId: string): string {
    try {
      return requireGroupJid(groupId);
    } catch {
      throw new GroupAdminError('invalid_group', 'groupId must be a WhatsApp group id ending in @g.us');
    }
  }

  protected async refresh(groupId: string, hadStored: boolean): Promise<GroupMetadataResult> {
    let snapshot: GroupMetadataSnapshot;
    try {
      snapshot = await this.deps.transport.getGroupMetadata(groupId);
    } catch (error) {
      throw new GroupAdminError('metadata_unavailable', `Group metadata is unavailable: ${describeErrorDetail(error)}`);
    }
    const { record, changedFields, inviteRotated } = this.deps.store.upsertSnapshot(snapshot);
    if (inviteRotated) {
      this.emit(mapGroupInviteRevoked({
        groupId, inviteGeneration: record.inviteGeneration, actor: 'external',
      }));
    }
    const driftFields = inviteRotated
      ? changedFields.filter((field) => field !== 'inviteCode')
      : changedFields;
    if (hadStored && driftFields.length > 0) {
      this.emit(mapGroupMetadataChanged({
        groupId,
        changedFields: driftFields,
        subject: record.subject,
        participantCount: record.participantCount,
        selfRole: record.selfRole,
      }));
    }
    return { record, refreshed: true, changedFields };
  }

  /** Fresh-enough metadata for a guard decision; never serves stale to a mutation. */
  protected async guardRecord(groupId: string): Promise<GroupRecord> {
    const validGroupId = this.validGroup(groupId);
    const stored = this.deps.store.get(validGroupId);
    if (stored && this.now() - stored.fetchedAt <= this.metadataTtlMs) return stored;
    const { record } = await this.refresh(validGroupId, stored !== undefined);
    return record;
  }

  protected async requireParticipant(groupId: string): Promise<GroupRecord> {
    const record = await this.guardRecord(groupId);
    if (record.selfRole === 'not_participant') {
      throw new GroupAdminError('not_participant', 'This number is not a participant of the group');
    }
    return record;
  }

  protected async requireAdmin(groupId: string): Promise<GroupRecord> {
    const record = await this.requireParticipant(groupId);
    if (!isGroupAdminRole(record.selfRole)) {
      throw new GroupAdminError(
        'not_admin',
        `This group change requires a group admin; this number is a ${record.selfRole} in the group`,
      );
    }
    return record;
  }

  protected async fetchCode(groupId: string): Promise<string> {
    let code: string | undefined;
    try {
      code = await this.deps.transport.getGroupInviteCode(groupId);
    } catch (error) {
      throw new GroupAdminError('invite_unavailable', `The invite code is unavailable: ${describeErrorDetail(error)}`);
    }
    if (!isValidInviteCode(code)) {
      throw new GroupAdminError('invite_unavailable', 'The transport returned no usable invite code for this group');
    }
    return code;
  }

  /** The authoritative current code, folding external rotations into the store. */
  protected async currentCode(record: GroupRecord): Promise<string> {
    const code = await this.fetchCode(record.groupId);
    const { record: updated, rotated } = this.deps.store.noteInviteCode(record.groupId, code, this.now());
    if (rotated) {
      this.emit(mapGroupInviteRevoked({
        groupId: record.groupId, inviteGeneration: updated.inviteGeneration, actor: 'external',
      }));
    }
    return code;
  }

  protected inviteResult(groupId: string, code: string): GroupInviteResult {
    const record = this.deps.store.get(groupId);
    return {
      groupId,
      inviteCode: code,
      inviteLink: inviteLinkForCode(code),
      generation: record?.inviteGeneration ?? 0,
    };
  }

  protected audit(groupId: string, action: 'get' | 'revoke' | 'send', outcome: string, targetChatId?: string, intentId?: string): void {
    this.deps.store.recordInviteAudit({
      groupId, action, outcome,
      ...(targetChatId !== undefined ? { targetChatId } : {}),
      ...(intentId !== undefined ? { intentId } : {}),
      createdAt: this.now(),
    });
  }

  protected emit(emission: CatalogEmission): void {
    try {
      this.deps.emitCatalog?.(emission);
    } catch (error) {
      logEvent('warn', 'group_catalog_emit_failed', {
        event: emission.event,
        error: describeErrorDetail(error),
      });
    }
  }
}
