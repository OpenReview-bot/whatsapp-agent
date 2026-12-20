import { createHash, randomBytes } from 'node:crypto';
import {
  DECISION_CLAIM_TTL_MS,
  type GroupAdminAction,
  type GroupJoinRequestRecord,
  type GroupRecord,
  type GroupStore,
} from '../domain/group-store';
import {
  mapGroupCreated,
  mapGroupInviteRevoked,
  mapGroupJoinRequestDecided,
  mapGroupJoinRequestReceived,
  mapGroupLeft,
  mapGroupMetadataChanged,
  mapGroupParticipantsChanged,
  mapGroupSettingsChanged,
  type CatalogEmission,
} from '../domain/event-catalog';
import type { SendIntentInput } from '../domain/send-ledger';
import type { SendResult } from '../domain/send-intent-service';
import {
  BULK_REMOVE_THRESHOLD,
  MAX_GROUP_PICTURE_BYTES,
  MAX_PARTICIPANTS_PER_CALL,
  inviteLinkForCode,
  isGroupAdminRole,
  isGroupEphemeralDuration,
  isValidInviteCode,
  normalizeParticipantJid,
  normalizeParticipantResults,
  requireGroupJid,
  stripDevice,
  validateGroupDescription,
  validateGroupPicture,
  validateGroupSubject,
  type GroupJoinRequestAction,
  type GroupJoinRequestEventInfo,
  type GroupJoinRequestInfo,
  type GroupMetadataField,
  type GroupMetadataSnapshot,
  type GroupParticipantAction,
} from '../transport/group-admin';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';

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

export interface GroupTransportPort {
  getGroupMetadata(groupId: string): Promise<GroupMetadataSnapshot>;
  getGroupInviteCode(groupId: string): Promise<string | undefined>;
  revokeGroupInvite(groupId: string): Promise<string | undefined>;
  /** #501 slice 2: this number's own JIDs, for self-protection guards. */
  selfJids(): string[];
  createGroup(subject: string, participants: string[]): Promise<GroupMetadataSnapshot>;
  updateGroupParticipants(
    groupId: string,
    participants: string[],
    action: GroupParticipantAction,
  ): Promise<Array<{ jid: string; status: string }>>;
  updateGroupSubject(groupId: string, subject: string): Promise<void>;
  updateGroupDescription(groupId: string, description?: string): Promise<void>;
  updateGroupPicture(groupId: string, image: Uint8Array): Promise<void>;
  setGroupAnnouncement(groupId: string, announce: boolean): Promise<void>;
  setGroupLocked(groupId: string, locked: boolean): Promise<void>;
  setGroupMemberAddMode(groupId: string, allMembers: boolean): Promise<void>;
  setGroupJoinApprovalMode(groupId: string, on: boolean): Promise<void>;
  setGroupEphemeral(groupId: string, seconds: number): Promise<void>;
  leaveGroup(groupId: string): Promise<void>;
  /** #501 slice 3: pending join requests, normalized from the Baileys poll. */
  listGroupJoinRequests(groupId: string): Promise<GroupJoinRequestInfo[]>;
  updateGroupJoinRequests(
    groupId: string,
    participants: string[],
    action: GroupJoinRequestAction,
  ): Promise<Array<{ jid: string; status: string }>>;
}

export type GroupAdminErrorCode =
  | 'invalid_group'
  | 'invalid_recipient'
  | 'invalid_participant'
  | 'invalid_subject'
  | 'invalid_description'
  | 'invalid_picture'
  | 'invalid_settings'
  | 'not_participant'
  | 'not_admin'
  | 'metadata_unavailable'
  | 'invite_unavailable'
  | 'recipient_opted_out'
  | 'send_failed'
  | 'confirmation_invalid'
  | 'rate_limited'
  | 'transport_failed';

export class GroupAdminError extends Error {
  readonly code: GroupAdminErrorCode;

  constructor(code: GroupAdminErrorCode, message: string) {
    super(message);
    this.name = 'GroupAdminError';
    this.code = code;
  }
}

export interface GroupAdminServiceDeps {
  transport: GroupTransportPort;
  store: GroupStore;
  sendInviteText: (input: SendIntentInput) => Promise<SendResult>;
  isOptedOut: (chatId: string) => boolean;
  policyRevision: () => number;
  emitCatalog?: (emission: CatalogEmission) => void;
  now?: () => number;
  metadataTtlMs?: number;
  /** Slice 2: mutations allowed per group inside the window. */
  mutationLimit?: number;
  mutationWindowMs?: number;
  /** Slice 2: how long a destructive-action confirmation stays valid. */
  approvalTtlMs?: number;
}

export interface GroupParticipantOutcome {
  jid: string;
  outcome: 'ok' | 'failed' | 'refused';
  reason?: string;
  status?: string;
}

export interface GroupConfirmationRequired {
  confirmationRequired: true;
  confirmationToken: string;
  expiresAt: number;
  summary: {
    action: string;
    groupId: string;
    targets: string[];
    destructiveReasons: string[];
  };
}

export interface GroupParticipantsResult {
  results: GroupParticipantOutcome[];
  record: GroupRecord;
  refreshed: boolean;
}

export interface GroupCreateResult {
  group: GroupRecord;
  added: string[];
  refused: Array<{ jid: string; reason: string }>;
}

export interface GroupSettingsPatch {
  announce?: boolean;
  restrict?: boolean;
  memberAddMode?: boolean;
  joinApprovalMode?: boolean;
  ephemeralDuration?: number;
}

export interface GroupSettingsResult {
  record: GroupRecord;
  refreshed: boolean;
  changedFields: string[];
}

export interface GroupMetadataResult {
  record: GroupRecord;
  refreshed: boolean;
  changedFields: GroupMetadataField[];
}

export interface GroupJoinRequestsResult {
  requests: GroupJoinRequestRecord[];
  pendingCount: number;
  refreshed: boolean;
  newCount: number;
  resolvedCount: number;
}

export interface GroupJoinDecisionResult {
  results: GroupParticipantOutcome[];
  requests: GroupJoinRequestRecord[];
  pendingCount: number;
}

export interface GroupInviteResult {
  groupId: string;
  inviteCode: string;
  inviteLink: string;
  generation: number;
}

export interface GroupInviteSendResult extends GroupInviteResult {
  chatId: string;
  intentId: string;
  state: string;
}

const DEFAULT_METADATA_TTL_MS = 5 * 60 * 1000;
const MAX_INVITE_MESSAGE_CHARS = 1000;
const DEFAULT_MUTATION_LIMIT = 30;
const DEFAULT_MUTATION_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
const PARTICIPANT_AUDIT_ACTIONS: Record<GroupParticipantAction, GroupAdminAction> = {
  add: 'participants_add',
  remove: 'participants_remove',
  promote: 'participants_promote',
  demote: 'participants_demote',
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Deterministic invite copy localizes like generated replies (FL-089). */
const INVITE_TEXT: Record<'ar' | 'en', (subject: string, link: string) => string> = {
  ar: (subject, link) => `أنت مدعو للانضمام إلى مجموعة واتساب «${subject}»: ${link}`,
  en: (subject, link) => `You're invited to join the WhatsApp group "${subject}": ${link}`,
};

function isDirectChatId(value: string): boolean {
  return value.endsWith('@s.whatsapp.net') || value.endsWith('@lid');
}

export class GroupAdminService {
  private readonly now: () => number;
  private readonly metadataTtlMs: number;
  private readonly mutationLimit: number;
  private readonly mutationWindowMs: number;
  private readonly approvalTtlMs: number;
  private readonly mutationStamps = new Map<string, number[]>();

  constructor(private readonly deps: GroupAdminServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.metadataTtlMs = deps.metadataTtlMs ?? DEFAULT_METADATA_TTL_MS;
    this.mutationLimit = deps.mutationLimit ?? DEFAULT_MUTATION_LIMIT;
    this.mutationWindowMs = deps.mutationWindowMs ?? DEFAULT_MUTATION_WINDOW_MS;
    this.approvalTtlMs = deps.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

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

  // #501 slice 3: the join-request queue. Reads and decisions are
  // admin-only (WhatsApp only serves the approval queue to admins, and a
  // decision admits or refuses a person). The poll is authoritative; the
  // Baileys event is a fast path between polls. Decisions claim their rows
  // (generation-fenced) before touching the transport, so concurrent
  // deciders refuse instead of deciding twice, and any transport failure
  // releases the claim with the request still pending — an unknown outcome
  // never reads as a decision.

  async listJoinRequests(
    groupId: string,
    options: { refresh?: boolean; includeResolved?: boolean } = {},
  ): Promise<GroupJoinRequestsResult> {
    const record = await this.requireAdmin(groupId);
    const stored = this.deps.store.listJoinRequests(record.groupId, {
      includeResolved: options.includeResolved,
    });
    if (!options.refresh) {
      return {
        requests: stored,
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
        refreshed: false, newCount: 0, resolvedCount: 0,
      };
    }
    let polled: GroupJoinRequestInfo[];
    try {
      polled = await this.deps.transport.listGroupJoinRequests(record.groupId);
    } catch (error) {
      this.adminAudit(record.groupId, 'join_requests_refresh', 'transport_failed');
      // Stale beats absent once any queue state exists; a failed first poll
      // (no rows, no earlier successful refresh) fails closed.
      const hadQueue = stored.length > 0
        || this.deps.store.listJoinRequests(record.groupId, { includeResolved: true }).length > 0
        || this.deps.store.listAdminAudit(record.groupId)
          .some((entry) => entry.action === 'join_requests_refresh' && entry.outcome === 'done');
      if (!hadQueue) {
        throw new GroupAdminError('transport_failed', `Join-request poll failed: ${describeErrorDetail(error)}`);
      }
      logEvent('warn', 'group_join_requests_poll_failed_serving_stale', {
        chat: hashChatId(record.groupId),
        error: describeErrorDetail(error),
      });
      return {
        requests: stored,
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
        refreshed: false, newCount: 0, resolvedCount: 0,
      };
    }
    const { newCount, resolvedCount } = this.deps.store.reconcileJoinRequests(
      record.groupId, polled, this.now(),
    );
    const pendingCount = this.deps.store.pendingJoinRequestCount(record.groupId);
    this.adminAudit(
      record.groupId, 'join_requests_refresh', 'done', [], `${pendingCount} pending, ${newCount} new`,
    );
    if (newCount > 0) {
      this.emit(mapGroupJoinRequestReceived({ groupId: record.groupId, newCount, pendingCount }));
    }
    return {
      requests: this.deps.store.listJoinRequests(record.groupId, {
        includeResolved: options.includeResolved,
      }),
      pendingCount, refreshed: true, newCount, resolvedCount,
    };
  }

  async decideJoinRequests(
    groupId: string,
    action: GroupJoinRequestAction,
    participants: readonly string[],
    options: { source: 'mcp' | 'ui' },
  ): Promise<GroupJoinDecisionResult> {
    const record = await this.requireAdmin(groupId);
    const auditAction: GroupAdminAction = action === 'approve' ? 'join_approve' : 'join_reject';
    const { accepted, refused } = this.screenJoinRequests(participants, action, record);
    if (accepted.length === 0) {
      this.adminAudit(record.groupId, auditAction, 'all_refused', [], refused.map((entry) => entry.reason).join(','));
      return {
        results: refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
        requests: this.deps.store.listJoinRequests(record.groupId),
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      };
    }
    this.takeMutationSlot(record.groupId);
    const claimed = this.deps.store.claimJoinRequests(record.groupId, accepted, action, this.now());
    const unclaimed = accepted.filter((jid) => !claimed.includes(jid));
    for (const jid of unclaimed) refused.push({ jid, reason: 'decision_in_flight' });
    if (claimed.length === 0) {
      this.adminAudit(record.groupId, auditAction, 'all_refused', [], 'decision_in_flight');
      return {
        results: refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
        requests: this.deps.store.listJoinRequests(record.groupId),
        pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      };
    }
    let transportResults: Array<{ jid: string; status: string }>;
    try {
      transportResults = await this.deps.transport.updateGroupJoinRequests(record.groupId, claimed, action);
    } catch (error) {
      this.deps.store.releaseJoinRequestClaims(record.groupId, claimed);
      this.adminAudit(record.groupId, auditAction, 'transport_failed', claimed);
      throw new GroupAdminError('transport_failed', `Join-request ${action} failed: ${describeErrorDetail(error)}`);
    }
    const normalized = normalizeParticipantResults(transportResults, claimed);
    const succeeded = normalized.filter((entry) => entry.ok).map((entry) => entry.jid);
    const failed = normalized.filter((entry) => !entry.ok);
    this.deps.store.finalizeJoinRequestDecisions(record.groupId, succeeded, action, this.now());
    for (const entry of failed) {
      this.deps.store.releaseJoinRequestClaims(record.groupId, [entry.jid], entry.status);
    }
    const results: GroupParticipantOutcome[] = [
      ...refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
      ...normalized.map((entry) => entry.ok
        ? { jid: entry.jid, outcome: 'ok' as const, status: entry.status }
        : { jid: entry.jid, outcome: 'failed' as const, status: entry.status }),
    ];
    this.adminAudit(
      record.groupId, auditAction,
      failed.length === 0 ? `done:${options.source}` : `partial:${options.source}`,
      claimed, `${succeeded.length}/${claimed.length} ok`,
    );
    const pendingCount = this.deps.store.pendingJoinRequestCount(record.groupId);
    this.emit(mapGroupJoinRequestDecided({
      groupId: record.groupId, action,
      requested: claimed.length, succeeded: succeeded.length, failed: failed.length,
      pendingCount, actor: 'owner',
    }));
    if (action === 'approve' && succeeded.length > 0) {
      // Approvals change the roster; refresh it so later guards see the new members.
      await this.refreshAfterMutation(record.groupId);
    }
    return {
      results,
      requests: this.deps.store.listJoinRequests(record.groupId),
      pendingCount,
    };
  }

  /** Baileys 'group.join-request' fast path; never throws into the socket handler. */
  async ingestJoinRequestEvent(event: GroupJoinRequestEventInfo): Promise<void> {
    const validGroupId = this.validGroup(event.groupId);
    const { created } = this.deps.store.ingestJoinRequestEvent({
      groupId: validGroupId,
      participantJid: event.participantJid,
      ...(event.participantLid !== undefined ? { participantLid: event.participantLid } : {}),
      action: event.action,
      ...(event.method !== undefined ? { method: event.method } : {}),
      now: this.now(),
    });
    if (created) {
      this.emit(mapGroupJoinRequestReceived({
        groupId: validGroupId,
        newCount: 1,
        pendingCount: this.deps.store.pendingJoinRequestCount(validGroupId),
      }));
    }
  }

  /**
   * Per-request pre-checks that never reach the transport: malformed JIDs,
   * self, already-participant (approve), opted-out approvals (admitting
   * someone who opted out of this number's messages would put them in a
   * group this number speaks in; rejecting them sends nothing and stays
   * allowed), requests that are not pending, and live decision claims.
   */
  private screenJoinRequests(
    participants: readonly string[],
    action: GroupJoinRequestAction,
    record: GroupRecord,
  ): { accepted: string[]; refused: Array<{ jid: string; reason: string }> } {
    if (!Array.isArray(participants) || participants.length === 0 || participants.length > MAX_PARTICIPANTS_PER_CALL) {
      throw new GroupAdminError('invalid_participant', `participants must list 1-${MAX_PARTICIPANTS_PER_CALL} JIDs`);
    }
    const self = this.selfJidSet();
    const roster = new Set(record.participants.map((entry) => entry.jid));
    const rosterComplete = record.participantCount <= record.participants.length;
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
        refused.push({ jid, reason: 'self_protection' });
        continue;
      }
      if (action === 'approve' && rosterComplete && roster.has(jid)) {
        refused.push({ jid, reason: 'already_participant' });
        continue;
      }
      if (action === 'approve' && this.deps.isOptedOut(jid)) {
        refused.push({ jid, reason: 'recipient_opted_out' });
        continue;
      }
      const queued = this.deps.store.getJoinRequest(record.groupId, jid);
      if (!queued || queued.status !== 'pending') {
        refused.push({ jid, reason: 'not_pending' });
        continue;
      }
      if (queued.claimedAt !== undefined && this.now() - queued.claimedAt <= DECISION_CLAIM_TTL_MS) {
        refused.push({ jid, reason: 'decision_in_flight' });
        continue;
      }
      accepted.push(jid);
    }
    return { accepted, refused };
  }

  /** Adds follow WhatsApp semantics: any participant when memberAddMode is on, else admins only. */
  private async requireAddGuard(groupId: string): Promise<GroupRecord> {
    const record = await this.requireParticipant(groupId);
    if (!isGroupAdminRole(record.selfRole) && !record.memberAddMode) {
      throw new GroupAdminError('not_admin', 'Adding participants requires a group admin while member-add mode is off');
    }
    return record;
  }

  /** Subject/description/picture edits follow the restrict flag, like WhatsApp itself. */
  private async requireEditGuard(groupId: string): Promise<GroupRecord> {
    const record = await this.requireParticipant(groupId);
    if (!isGroupAdminRole(record.selfRole) && record.restrict) {
      throw new GroupAdminError('not_admin', 'Group info edits require a group admin while settings are restricted');
    }
    return record;
  }

  private selfJidSet(): Set<string> {
    return new Set(this.deps.transport.selfJids().map(stripDevice));
  }

  /**
   * Per-target pre-checks that never reach the transport: malformed JIDs,
   * self targets, opted-out adds, and roster-state no-ops. The stored
   * roster is capped, so roster-state refusals apply only when the roster
   * is complete (participantCount within the stored prefix).
   */
  private screenParticipants(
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

  private destructiveReasons(action: GroupParticipantAction, accepted: readonly string[], record: GroupRecord): string[] {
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
  private confirmationGate(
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

  private takeMutationSlot(key: string): void {
    const now = this.now();
    const stamps = (this.mutationStamps.get(key) ?? []).filter((stamp) => now - stamp < this.mutationWindowMs);
    if (stamps.length >= this.mutationLimit) {
      throw new GroupAdminError('rate_limited', 'Group mutation rate limit reached; retry later');
    }
    stamps.push(now);
    this.mutationStamps.set(key, stamps);
  }

  private decodePicture(imageBase64: string): Uint8Array {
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
  private async refreshAfterMutation(groupId: string): Promise<{ record: GroupRecord; refreshed: boolean }> {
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

  private adminAudit(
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

  private validGroup(groupId: string): string {
    try {
      return requireGroupJid(groupId);
    } catch {
      throw new GroupAdminError('invalid_group', 'groupId must be a WhatsApp group id ending in @g.us');
    }
  }

  private async refresh(groupId: string, hadStored: boolean): Promise<GroupMetadataResult> {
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
  private async guardRecord(groupId: string): Promise<GroupRecord> {
    const validGroupId = this.validGroup(groupId);
    const stored = this.deps.store.get(validGroupId);
    if (stored && this.now() - stored.fetchedAt <= this.metadataTtlMs) return stored;
    const { record } = await this.refresh(validGroupId, stored !== undefined);
    return record;
  }

  private async requireParticipant(groupId: string): Promise<GroupRecord> {
    const record = await this.guardRecord(groupId);
    if (record.selfRole === 'not_participant') {
      throw new GroupAdminError('not_participant', 'This number is not a participant of the group');
    }
    return record;
  }

  private async requireAdmin(groupId: string): Promise<GroupRecord> {
    const record = await this.requireParticipant(groupId);
    if (!isGroupAdminRole(record.selfRole)) {
      throw new GroupAdminError(
        'not_admin',
        `This group change requires a group admin; this number is a ${record.selfRole} in the group`,
      );
    }
    return record;
  }

  private async fetchCode(groupId: string): Promise<string> {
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
  private async currentCode(record: GroupRecord): Promise<string> {
    const code = await this.fetchCode(record.groupId);
    const { record: updated, rotated } = this.deps.store.noteInviteCode(record.groupId, code, this.now());
    if (rotated) {
      this.emit(mapGroupInviteRevoked({
        groupId: record.groupId, inviteGeneration: updated.inviteGeneration, actor: 'external',
      }));
    }
    return code;
  }

  private inviteResult(groupId: string, code: string): GroupInviteResult {
    const record = this.deps.store.get(groupId);
    return {
      groupId,
      inviteCode: code,
      inviteLink: inviteLinkForCode(code),
      generation: record?.inviteGeneration ?? 0,
    };
  }

  private audit(groupId: string, action: 'get' | 'revoke' | 'send', outcome: string, targetChatId?: string, intentId?: string): void {
    this.deps.store.recordInviteAudit({
      groupId, action, outcome,
      ...(targetChatId !== undefined ? { targetChatId } : {}),
      ...(intentId !== undefined ? { intentId } : {}),
      createdAt: this.now(),
    });
  }

  private emit(emission: CatalogEmission): void {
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
