import type { GroupWriteVerification } from './group-write-verification';
import type {
  GroupJoinAutoApprove, GroupJoinPolicyRecord, GroupJoinRequestRecord, GroupRecord, GroupStore,
} from '../domain/group-store';
import type { CatalogEmission } from '../domain/event-catalog';
import type { SendIntentInput } from '../domain/send-ledger';
import type { SendResult } from '../domain/send-intent-service';
import type {
  GroupJoinRequestAction, GroupJoinRequestInfo, GroupMetadataField, GroupMetadataSnapshot, GroupParticipantAction,
} from '../transport/group-admin';

/** Ports, inputs and results of the group admin service. */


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
  /** #962: whether the metadata read back after the write shows the change. */
  verification: GroupWriteVerification;
  /** Fields the read-back shows with another value; set only when verification is not_verified. */
  mismatchedFields?: string[];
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
