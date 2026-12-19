import type { GroupRecord, GroupStore } from '../domain/group-store';
import {
  mapGroupInviteRevoked,
  mapGroupMetadataChanged,
  type CatalogEmission,
} from '../domain/event-catalog';
import type { SendIntentInput } from '../domain/send-ledger';
import type { SendResult } from '../domain/send-intent-service';
import {
  inviteLinkForCode,
  isGroupAdminRole,
  isValidInviteCode,
  requireGroupJid,
  type GroupMetadataField,
  type GroupMetadataSnapshot,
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
}

export type GroupAdminErrorCode =
  | 'invalid_group'
  | 'invalid_recipient'
  | 'not_participant'
  | 'not_admin'
  | 'metadata_unavailable'
  | 'invite_unavailable'
  | 'recipient_opted_out'
  | 'send_failed';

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
}

export interface GroupMetadataResult {
  record: GroupRecord;
  refreshed: boolean;
  changedFields: GroupMetadataField[];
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

  constructor(private readonly deps: GroupAdminServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.metadataTtlMs = deps.metadataTtlMs ?? DEFAULT_METADATA_TTL_MS;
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
        `Invite changes require a group admin; this number is a ${record.selfRole} in the group`,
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
