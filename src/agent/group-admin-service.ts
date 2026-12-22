import { createHash, randomBytes } from 'node:crypto';
import {
  DECISION_CLAIM_TTL_MS,
  MAX_AUTO_APPROVE_DELAY_MS,
  MAX_AUTO_DECISIONS_PER_HOUR,
  MAX_POLICY_LIST_ENTRIES,
  type GroupAdminAction,
  type GroupJoinAutoApprove,
  type GroupJoinPolicyRecord,
  type GroupJoinRequestRecord,
  type GroupRecord,
  type GroupStore,
} from '../domain/group-store';
import {
  mapGroupCreated,
  mapGroupInviteRevoked,
  mapGroupJoinPolicyChanged,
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
  type GroupJoinRequestMethod,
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
  | 'invalid_policy'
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
  /** #501 slice 4: requests the auto-policy decided during this refresh. */
  autoApproved: number;
  autoRejected: number;
}

/** #501 slice 4: an owner patch over the stored auto-policy; absent fields keep their values. */
export interface GroupJoinPolicyPatch {
  enabled?: boolean;
  autoApprove?: GroupJoinAutoApprove;
  autoRejectDenylist?: boolean;
  allowlist?: readonly string[];
  denylist?: readonly string[];
  approveMethods?: readonly string[];
  maxAutoDecisionsPerHour?: number;
  autoApproveDelayMs?: number;
}

export interface GroupJoinPolicyResult {
  policy: GroupJoinPolicyRecord;
  changedFields: string[];
  autoApproved: number;
  autoRejected: number;
  pendingCount: number;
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
/** #501 slice 4: request methods an auto-approve policy may allow. */
const POLICY_METHODS: readonly GroupJoinRequestMethod[] = [
  'invite_link', 'linked_group_join', 'non_admin_add',
];

function invalidPolicy(message: string): GroupAdminError {
  return new GroupAdminError('invalid_policy', message);
}

/** Splits a policy batch into transport-sized chunks (MAX_PARTICIPANTS_PER_CALL each). */
function chunkJids(jids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < jids.length; index += MAX_PARTICIPANTS_PER_CALL) {
    chunks.push(jids.slice(index, index + MAX_PARTICIPANTS_PER_CALL));
  }
  return chunks;
}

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
        refreshed: false, newCount: 0, resolvedCount: 0, autoApproved: 0, autoRejected: 0,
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
        refreshed: false, newCount: 0, resolvedCount: 0, autoApproved: 0, autoRejected: 0,
      };
    }
    const { newCount, resolvedCount } = this.deps.store.reconcileJoinRequests(
      record.groupId, polled, this.now(),
    );
    const pendingBeforePolicy = this.deps.store.pendingJoinRequestCount(record.groupId);
    this.adminAudit(
      record.groupId, 'join_requests_refresh', 'done', [], `${pendingBeforePolicy} pending, ${newCount} new`,
    );
    if (newCount > 0) {
      this.emit(mapGroupJoinRequestReceived({ groupId: record.groupId, newCount, pendingCount: pendingBeforePolicy }));
    }
    // #501 slice 4: ingestion is a policy evaluation point. A policy
    // failure never fails the poll — requests stay pending for manual review.
    const { autoApproved, autoRejected } = await this.evaluateJoinPolicyGuarded(record);
    return {
      requests: this.deps.store.listJoinRequests(record.groupId, {
        includeResolved: options.includeResolved,
      }),
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      refreshed: true, newCount, resolvedCount, autoApproved, autoRejected,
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
    const execution = await this.executeJoinDecision(record, action, accepted, {
      actor: 'owner', auditAction, outcomeSource: options.source, detailPrefix: '',
    });
    for (const jid of execution.unclaimed) refused.push({ jid, reason: 'decision_in_flight' });
    if (execution.claimed.length === 0) {
      this.adminAudit(record.groupId, auditAction, 'all_refused', [], 'decision_in_flight');
    }
    if (action === 'approve' && execution.succeeded > 0) {
      // Approvals change the roster; refresh it so later guards see the new members.
      await this.refreshAfterMutation(record.groupId);
    }
    return {
      results: [
        ...refused.map((entry) => ({ jid: entry.jid, outcome: 'refused' as const, reason: entry.reason })),
        ...execution.outcomes,
      ],
      requests: this.deps.store.listJoinRequests(record.groupId),
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
    };
  }

  /**
   * The one decision path manual and policy deciders share (#501 slice 4):
   * claim (generation-fenced) → transport → finalize or release → audit →
   * count-only catalog event. A transport throw releases every claim and
   * rethrows as transport_failed; per-request failures stay pending.
   */
  private async executeJoinDecision(
    record: GroupRecord,
    action: GroupJoinRequestAction,
    candidates: readonly string[],
    options: {
      actor: 'owner' | 'policy';
      auditAction: GroupAdminAction;
      outcomeSource: string;
      detailPrefix: string;
    },
  ): Promise<{
    claimed: string[];
    unclaimed: string[];
    outcomes: GroupParticipantOutcome[];
    succeeded: number;
    failed: number;
  }> {
    const claimed = this.deps.store.claimJoinRequests(record.groupId, candidates, action, this.now());
    const unclaimed = candidates.filter((jid) => !claimed.includes(jid));
    if (claimed.length === 0) {
      return { claimed, unclaimed, outcomes: [], succeeded: 0, failed: 0 };
    }
    let transportResults: Array<{ jid: string; status: string }>;
    try {
      transportResults = await this.deps.transport.updateGroupJoinRequests(record.groupId, claimed, action);
    } catch (error) {
      this.deps.store.releaseJoinRequestClaims(record.groupId, claimed);
      this.adminAudit(record.groupId, options.auditAction, 'transport_failed', claimed, options.detailPrefix.trim());
      throw new GroupAdminError('transport_failed', `Join-request ${action} failed: ${describeErrorDetail(error)}`);
    }
    const normalized = normalizeParticipantResults(transportResults, claimed);
    const succeededJids = normalized.filter((entry) => entry.ok).map((entry) => entry.jid);
    const failedEntries = normalized.filter((entry) => !entry.ok);
    this.deps.store.finalizeJoinRequestDecisions(
      record.groupId, succeededJids, action, this.now(), options.actor,
    );
    for (const entry of failedEntries) {
      this.deps.store.releaseJoinRequestClaims(record.groupId, [entry.jid], entry.status);
    }
    this.adminAudit(
      record.groupId, options.auditAction,
      failedEntries.length === 0 ? `done:${options.outcomeSource}` : `partial:${options.outcomeSource}`,
      claimed, `${options.detailPrefix}${succeededJids.length}/${claimed.length} ok`,
    );
    this.emit(mapGroupJoinRequestDecided({
      groupId: record.groupId, action,
      requested: claimed.length, succeeded: succeededJids.length, failed: failedEntries.length,
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
      actor: options.actor,
    }));
    return {
      claimed,
      unclaimed,
      outcomes: normalized.map((entry) => entry.ok
        ? { jid: entry.jid, outcome: 'ok' as const, status: entry.status }
        : { jid: entry.jid, outcome: 'failed' as const, status: entry.status }),
      succeeded: succeededJids.length,
      failed: failedEntries.length,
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
      // #501 slice 4: the event path is also a policy evaluation point.
      // Evaluation needs a fresh-enough admin record; without one it is
      // skipped (fail closed) and the next poll evaluates instead.
      try {
        const record = await this.requireAdmin(validGroupId);
        await this.evaluateJoinPolicyGuarded(record);
      } catch (error) {
        logEvent('warn', 'group_join_policy_eval_skipped', {
          chat: hashChatId(validGroupId),
          error: describeErrorDetail(error),
        });
      }
    }
  }

  // #501 slice 4: owner-configured auto-policies. OFF by default; every
  // guard fails closed (a held request stays pending for manual review).
  // Precedence per request: denylist rejection → opt-out refusal (always
  // wins over auto-approve) → self / already-participant / method / delay /
  // live-claim holds → allowlist-or-all approval, all under an hourly
  // auto-decision budget counted from durable policy decisions. Auto
  // decisions execute through executeJoinDecision, so claim fencing against
  // manual deciders is identical by construction.

  async getJoinPolicy(groupId: string): Promise<GroupJoinPolicyRecord> {
    const record = await this.requireAdmin(groupId);
    return this.deps.store.getJoinPolicy(record.groupId);
  }

  async updateJoinPolicy(
    groupId: string,
    patch: GroupJoinPolicyPatch,
    source: 'mcp' | 'ui',
  ): Promise<GroupJoinPolicyResult> {
    const record = await this.requireAdmin(groupId);
    const current = this.deps.store.getJoinPolicy(record.groupId);
    const { merged, changedFields } = this.validateJoinPolicyPatch(current, patch);
    if (changedFields.length === 0) {
      throw new GroupAdminError('invalid_policy', 'policy patch changes nothing');
    }
    const policy = this.deps.store.saveJoinPolicy(merged, this.now(), source);
    this.adminAudit(record.groupId, 'join_policy_update', `done:${source}`, [], changedFields.join(','));
    this.emit(mapGroupJoinPolicyChanged({
      groupId: record.groupId, changedFields, revision: policy.revision,
    }));
    // Saving evaluates the existing backlog under the new policy.
    const { autoApproved, autoRejected } = await this.evaluateJoinPolicyGuarded(record);
    return {
      policy, changedFields, autoApproved, autoRejected,
      pendingCount: this.deps.store.pendingJoinRequestCount(record.groupId),
    };
  }

  private validateJoinPolicyPatch(
    current: GroupJoinPolicyRecord,
    patch: GroupJoinPolicyPatch,
  ): { merged: GroupJoinPolicyRecord; changedFields: string[] } {
    const merged: GroupJoinPolicyRecord = { ...current };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw invalidPolicy('enabled must be a boolean');
      merged.enabled = patch.enabled;
    }
    if (patch.autoApprove !== undefined) {
      if (patch.autoApprove !== 'none' && patch.autoApprove !== 'allowlist' && patch.autoApprove !== 'all') {
        throw invalidPolicy('autoApprove must be none, allowlist, or all');
      }
      merged.autoApprove = patch.autoApprove;
    }
    if (patch.autoRejectDenylist !== undefined) {
      if (typeof patch.autoRejectDenylist !== 'boolean') throw invalidPolicy('autoRejectDenylist must be a boolean');
      merged.autoRejectDenylist = patch.autoRejectDenylist;
    }
    if (patch.allowlist !== undefined) merged.allowlist = this.normalizePolicyList(patch.allowlist, 'allowlist');
    if (patch.denylist !== undefined) merged.denylist = this.normalizePolicyList(patch.denylist, 'denylist');
    if (patch.approveMethods !== undefined) {
      if (!Array.isArray(patch.approveMethods) || patch.approveMethods.length === 0) {
        throw invalidPolicy('approveMethods must list at least one request method');
      }
      const methods: GroupJoinRequestMethod[] = [];
      for (const entry of patch.approveMethods) {
        const method = POLICY_METHODS.find((candidate) => candidate === entry);
        if (method === undefined) throw invalidPolicy('approveMethods must be invite_link, linked_group_join, or non_admin_add');
        if (!methods.includes(method)) methods.push(method);
      }
      merged.approveMethods = methods;
    }
    if (patch.maxAutoDecisionsPerHour !== undefined) {
      if (!Number.isInteger(patch.maxAutoDecisionsPerHour)
        || patch.maxAutoDecisionsPerHour < 1
        || patch.maxAutoDecisionsPerHour > MAX_AUTO_DECISIONS_PER_HOUR) {
        throw invalidPolicy(`maxAutoDecisionsPerHour must be an integer between 1 and ${MAX_AUTO_DECISIONS_PER_HOUR}`);
      }
      merged.maxAutoDecisionsPerHour = patch.maxAutoDecisionsPerHour;
    }
    if (patch.autoApproveDelayMs !== undefined) {
      if (!Number.isInteger(patch.autoApproveDelayMs)
        || patch.autoApproveDelayMs < 0
        || patch.autoApproveDelayMs > MAX_AUTO_APPROVE_DELAY_MS) {
        throw invalidPolicy(`autoApproveDelayMs must be an integer between 0 and ${MAX_AUTO_APPROVE_DELAY_MS}`);
      }
      merged.autoApproveDelayMs = patch.autoApproveDelayMs;
    }
    const allow = new Set(merged.allowlist);
    if (merged.denylist.some((jid) => allow.has(jid))) {
      throw invalidPolicy('a JID cannot be on both the allowlist and the denylist');
    }
    const changedFields: string[] = [];
    if (merged.enabled !== current.enabled) changedFields.push('enabled');
    if (merged.autoApprove !== current.autoApprove) changedFields.push('autoApprove');
    if (merged.autoRejectDenylist !== current.autoRejectDenylist) changedFields.push('autoRejectDenylist');
    if (JSON.stringify(merged.allowlist) !== JSON.stringify(current.allowlist)) changedFields.push('allowlist');
    if (JSON.stringify(merged.denylist) !== JSON.stringify(current.denylist)) changedFields.push('denylist');
    if (JSON.stringify(merged.approveMethods) !== JSON.stringify(current.approveMethods)) changedFields.push('approveMethods');
    if (merged.maxAutoDecisionsPerHour !== current.maxAutoDecisionsPerHour) changedFields.push('maxAutoDecisionsPerHour');
    if (merged.autoApproveDelayMs !== current.autoApproveDelayMs) changedFields.push('autoApproveDelayMs');
    return { merged, changedFields };
  }

  private normalizePolicyList(value: readonly string[], field: string): string[] {
    if (!Array.isArray(value) || value.length > MAX_POLICY_LIST_ENTRIES) {
      throw new GroupAdminError('invalid_policy', `${field} must list at most ${MAX_POLICY_LIST_ENTRIES} JIDs`);
    }
    const normalized: string[] = [];
    for (const raw of value) {
      const jid = normalizeParticipantJid(raw);
      if (jid === undefined) {
        throw new GroupAdminError('invalid_policy', `${field} entries must be direct WhatsApp JIDs`);
      }
      if (!normalized.includes(jid)) normalized.push(jid);
    }
    return normalized;
  }

  /** Policy evaluation that can never fail its caller: holds and failures stay pending. */
  private async evaluateJoinPolicyGuarded(
    record: GroupRecord,
  ): Promise<{ autoApproved: number; autoRejected: number }> {
    try {
      return await this.evaluateJoinPolicy(record);
    } catch (error) {
      this.adminAudit(record.groupId, 'join_policy_eval', 'failed', [], describeErrorDetail(error).slice(0, 120));
      logEvent('warn', 'group_join_policy_eval_failed', {
        chat: hashChatId(record.groupId),
        error: describeErrorDetail(error),
      });
      return { autoApproved: 0, autoRejected: 0 };
    }
  }

  private async evaluateJoinPolicy(
    record: GroupRecord,
  ): Promise<{ autoApproved: number; autoRejected: number }> {
    const policy = this.deps.store.getJoinPolicy(record.groupId);
    if (!policy.enabled) return { autoApproved: 0, autoRejected: 0 };
    const now = this.now();
    const pending = this.deps.store.listJoinRequests(record.groupId, { limit: 500 });
    if (pending.length === 0) return { autoApproved: 0, autoRejected: 0 };
    const holds = new Map<string, number>();
    const hold = (reason: string): void => { holds.set(reason, (holds.get(reason) ?? 0) + 1); };
    let budget = policy.maxAutoDecisionsPerHour
      - this.deps.store.countAutoDecisions(record.groupId, now - 60 * 60 * 1000);
    if (budget <= 0) {
      this.adminAudit(
        record.groupId, 'join_policy_eval', 'held', [],
        `r${policy.revision} rate_limited:${pending.length}`,
      );
      return { autoApproved: 0, autoRejected: 0 };
    }
    const allowlist = new Set(policy.allowlist);
    const denylist = new Set(policy.denylist);
    const self = this.selfJidSet();
    const roster = new Set(record.participants.map((entry) => entry.jid));
    const rosterComplete = record.participantCount <= record.participants.length;
    const rejectBatch: string[] = [];
    const approveBatch: Array<{ jid: string; rule: string }> = [];
    for (const request of pending) {
      if (policy.autoRejectDenylist && denylist.has(request.jid)) {
        rejectBatch.push(request.jid);
        continue;
      }
      const candidate = policy.autoApprove === 'all'
        || (policy.autoApprove === 'allowlist' && allowlist.has(request.jid));
      if (!candidate) continue;
      if (self.has(request.jid)) { hold('self_protection'); continue; }
      if (rosterComplete && roster.has(request.jid)) { hold('already_participant'); continue; }
      // An opt-out refusal always wins over auto-approve: admitting an
      // opted-out contact would put them in a group this number speaks in.
      if (this.deps.isOptedOut(request.jid)) { hold('opted_out'); continue; }
      // A narrowed method list also holds unknown-method requests (the
      // method cannot be verified against the owner's restriction); with
      // the full method set there is no restriction to verify against.
      const methodsRestricted = policy.approveMethods.length < POLICY_METHODS.length;
      if (methodsRestricted && (request.method === undefined || !policy.approveMethods.includes(request.method))) {
        hold('method');
        continue;
      }
      if (now - request.requestedAt < policy.autoApproveDelayMs) { hold('delay'); continue; }
      if (request.claimedAt !== undefined && now - request.claimedAt <= DECISION_CLAIM_TTL_MS) {
        hold('decision_in_flight');
        continue;
      }
      approveBatch.push({
        jid: request.jid,
        rule: policy.autoApprove === 'all' ? 'all' : 'allowlist',
      });
    }
    // The hourly budget caps total auto decisions; denylist rejections
    // (the safety rule) spend it first.
    const budgetedRejects = rejectBatch.slice(0, budget);
    budget -= budgetedRejects.length;
    const budgetedApprovals = approveBatch.slice(0, Math.max(0, budget));
    const overBudget = (rejectBatch.length - budgetedRejects.length)
      + (approveBatch.length - budgetedApprovals.length);
    if (overBudget > 0) holds.set('rate_limited', (holds.get('rate_limited') ?? 0) + overBudget);

    let autoApproved = 0;
    let autoRejected = 0;
    let transportFailed = false;
    for (const chunk of chunkJids(budgetedRejects)) {
      try {
        const execution = await this.executeJoinDecision(record, 'reject', chunk, {
          actor: 'policy', auditAction: 'join_auto_reject', outcomeSource: 'policy',
          detailPrefix: `r${policy.revision} denylist `,
        });
        autoRejected += execution.succeeded;
        if (execution.unclaimed.length > 0) holds.set('decision_in_flight', (holds.get('decision_in_flight') ?? 0) + execution.unclaimed.length);
      } catch {
        transportFailed = true;
        break;
      }
    }
    if (!transportFailed) {
      for (const chunk of chunkJids(budgetedApprovals.map((entry) => entry.jid))) {
        const rules = [...new Set(budgetedApprovals
          .filter((entry) => chunk.includes(entry.jid)).map((entry) => entry.rule))].join('+');
        try {
          const execution = await this.executeJoinDecision(record, 'approve', chunk, {
            actor: 'policy', auditAction: 'join_auto_approve', outcomeSource: 'policy',
            detailPrefix: `r${policy.revision} ${rules} `,
          });
          autoApproved += execution.succeeded;
          if (execution.unclaimed.length > 0) holds.set('decision_in_flight', (holds.get('decision_in_flight') ?? 0) + execution.unclaimed.length);
        } catch {
          transportFailed = true;
          break;
        }
      }
    }
    if (holds.size > 0) {
      const detail = [...holds.entries()].map(([reason, count]) => `${reason}:${count}`).join(' ');
      this.adminAudit(record.groupId, 'join_policy_eval', 'held', [], `r${policy.revision} ${detail}`);
    }
    if (autoApproved > 0) {
      await this.refreshAfterMutation(record.groupId);
    }
    return { autoApproved, autoRejected };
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
