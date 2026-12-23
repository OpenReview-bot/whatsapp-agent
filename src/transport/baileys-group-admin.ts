/**
 * #501 group administration for WhatsAppSocketClient, moved out of whatsapp-socket.ts (#270) with
 * no behavior change: group metadata, invites, creation, participants, settings, leaving and join
 * requests. Every call is bound to the socket generation that was current when it started.
 */
import {
  normalizeGroupMetadata,
  normalizeJoinRequestList,
  requireGroupJid,
  type GroupJoinRequestAction,
  type GroupJoinRequestInfo,
  type GroupMetadataSnapshot,
} from './group-admin';
import type { WhatsAppSocketPort } from './whatsapp-socket';

/** What the group calls need from WhatsAppSocketClient, read at call time. */
export interface WhatsAppGroupAdminHost {
  currentSocket(): WhatsAppSocketPort | null;
  currentGeneration(): number;
  assertCurrentSocket(socketAtEntry: WhatsAppSocketPort | null, generationAtEntry: number): WhatsAppSocketPort;
  getSelfJids(): string[];
}

export class WhatsAppGroupAdmin {
  constructor(
    private readonly host: WhatsAppGroupAdminHost,
    /** The client's map from a canonical chat id to the jid the transport expects. */
    private readonly transportJids: ReadonlyMap<string, string>,
  ) {}

  /**
   * #501: fetch and normalize one group's metadata. The response must name
   * the requested group; a mismatched payload is refused rather than stored
   * under the wrong group.
   */
  async getGroupMetadata(groupId: string): Promise<GroupMetadataSnapshot> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupMetadata) {
      throw new Error('Group metadata is not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const raw = await socketAtEntry.groupMetadata(targetJid);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    const snapshot = normalizeGroupMetadata(raw, this.host.getSelfJids(), Date.now());
    if (snapshot.groupId !== validGroupId) {
      throw new Error('Group metadata response did not match the requested group');
    }
    return snapshot;
  }

  /** #501: the group's current invite code, when the transport exposes one. */
  async getGroupInviteCode(groupId: string): Promise<string | undefined> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupInviteCode) {
      throw new Error('Group invite codes are not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const code = await socketAtEntry.groupInviteCode(targetJid);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    return code;
  }

  /** #501: revoke the group's invite link; Baileys returns the rotated code. */
  async revokeGroupInvite(groupId: string): Promise<string | undefined> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupRevokeInvite) {
      throw new Error('Group invite revocation is not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const code = await socketAtEntry.groupRevokeInvite(targetJid);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    return code;
  }

  /** #501 slice 2: create a group; the returned metadata names the new group. */
  async createGroup(subject: string, participants: string[]): Promise<GroupMetadataSnapshot> {
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupCreate) {
      throw new Error('Group creation is not supported by this socket');
    }
    const raw = await socketAtEntry.groupCreate(subject, participants);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    return normalizeGroupMetadata(raw, this.host.getSelfJids(), Date.now());
  }

  /** #501 slice 2: one participant mutation; Baileys answers per participant. */
  async updateGroupParticipants(
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<Array<{ jid: string; status: string }>> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupParticipantsUpdate) {
      throw new Error('Group participant updates are not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const raw = await socketAtEntry.groupParticipantsUpdate(targetJid, participants, action);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    return raw.map((entry) => ({
      jid: typeof entry.jid === 'string' ? entry.jid : '',
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
    }));
  }

  /** #501 slice 2: rename the group. */
  async updateGroupSubject(groupId: string, subject: string): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupUpdateSubject) {
      throw new Error('Group subject updates are not supported by this socket');
    }
    await socketAtEntry.groupUpdateSubject(this.transportJids.get(validGroupId) || validGroupId, subject);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: set or clear (undefined) the group description. */
  async updateGroupDescription(groupId: string, description?: string): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupUpdateDescription) {
      throw new Error('Group description updates are not supported by this socket');
    }
    await socketAtEntry.groupUpdateDescription(this.transportJids.get(validGroupId) || validGroupId, description);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: replace the group picture (Baileys profile-picture upload). */
  async updateGroupPicture(groupId: string, image: Uint8Array): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.updateProfilePicture) {
      throw new Error('Group picture updates are not supported by this socket');
    }
    await socketAtEntry.updateProfilePicture(this.transportJids.get(validGroupId) || validGroupId, Buffer.from(image));
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: announcement mode — only admins may post. */
  async setGroupAnnouncement(groupId: string, announce: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupSettingUpdate) {
      throw new Error('Group setting updates are not supported by this socket');
    }
    await socketAtEntry.groupSettingUpdate(
      this.transportJids.get(validGroupId) || validGroupId,
      announce ? 'announcement' : 'not_announcement',
    );
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: locked mode — only admins may change group settings. */
  async setGroupLocked(groupId: string, locked: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupSettingUpdate) {
      throw new Error('Group setting updates are not supported by this socket');
    }
    await socketAtEntry.groupSettingUpdate(
      this.transportJids.get(validGroupId) || validGroupId,
      locked ? 'locked' : 'unlocked',
    );
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: who may add participants. */
  async setGroupMemberAddMode(groupId: string, allMembers: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupMemberAddMode) {
      throw new Error('Group member-add mode is not supported by this socket');
    }
    await socketAtEntry.groupMemberAddMode(
      this.transportJids.get(validGroupId) || validGroupId,
      allMembers ? 'all_member_add' : 'admin_add',
    );
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: join-approval mode for invite-link requests. */
  async setGroupJoinApprovalMode(groupId: string, on: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupJoinApprovalMode) {
      throw new Error('Group join-approval mode is not supported by this socket');
    }
    await socketAtEntry.groupJoinApprovalMode(this.transportJids.get(validGroupId) || validGroupId, on ? 'on' : 'off');
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: disappearing-message duration in seconds (0 disables). */
  async setGroupEphemeral(groupId: string, seconds: number): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupToggleEphemeral) {
      throw new Error('Group ephemeral settings are not supported by this socket');
    }
    await socketAtEntry.groupToggleEphemeral(this.transportJids.get(validGroupId) || validGroupId, seconds);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 2: leave the group; irreversible from this number. */
  async leaveGroup(groupId: string): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupLeave) {
      throw new Error('Leaving groups is not supported by this socket');
    }
    await socketAtEntry.groupLeave(this.transportJids.get(validGroupId) || validGroupId);
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
  }

  /** #501 slice 3: pending join requests from the authoritative Baileys poll. */
  async listGroupJoinRequests(groupId: string): Promise<GroupJoinRequestInfo[]> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupRequestParticipantsList) {
      throw new Error('Group join requests are not supported by this socket');
    }
    const raw = await socketAtEntry.groupRequestParticipantsList(
      this.transportJids.get(validGroupId) || validGroupId,
    );
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    return normalizeJoinRequestList(raw, Date.now());
  }

  /** #501 slice 3: approve or reject pending join requests; per-request statuses verbatim. */
  async updateGroupJoinRequests(
    groupId: string,
    participants: string[],
    action: GroupJoinRequestAction,
  ): Promise<Array<{ jid: string; status: string }>> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.host.assertCurrentSocket(this.host.currentSocket(), this.host.currentGeneration());
    if (!socketAtEntry.groupRequestParticipantsUpdate) {
      throw new Error('Group join requests are not supported by this socket');
    }
    const raw = await socketAtEntry.groupRequestParticipantsUpdate(
      this.transportJids.get(validGroupId) || validGroupId, participants, action,
    );
    this.host.assertCurrentSocket(socketAtEntry, this.host.currentGeneration());
    return raw.map((entry) => ({
      jid: typeof entry.jid === 'string' ? entry.jid : '',
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
    }));
  }
}
