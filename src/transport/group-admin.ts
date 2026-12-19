/**
 * #501 slice 1: group metadata + invite lifecycle — the transport-neutral
 * shapes and rules every surface shares. Baileys speaks `GroupMetadata`; the
 * store, the service, REST, MCP, and the cockpit all speak
 * `GroupMetadataSnapshot`, so self-role detection, drift comparison, and
 * invite-code validation live exactly once, here.
 *
 * The invite code is a bearer credential (anyone holding the link can ask to
 * join). It is validated on entry, stored durably so rotation can invalidate
 * stale sends, and never logged or emitted in catalog events.
 */

export type GroupRole = 'superadmin' | 'admin' | 'member';
export type GroupSelfRole = GroupRole | 'not_participant';

export interface GroupParticipantInfo {
  jid: string;
  role: GroupRole;
}

export interface GroupMetadataSnapshot {
  groupId: string;
  subject: string;
  description?: string;
  ownerJid?: string;
  /** Only admins may post. */
  announce: boolean;
  /** Only admins may change group settings. */
  restrict: boolean;
  memberAddMode: boolean;
  joinApprovalMode: boolean;
  ephemeralDuration?: number;
  participantCount: number;
  /** Capped at MAX_STORED_PARTICIPANTS; participantCount stays authoritative. */
  participants: GroupParticipantInfo[];
  selfRole: GroupSelfRole;
  inviteCode?: string;
  fetchedAt: number;
}

/** Groups can hold thousands; the durable roster keeps a bounded prefix. */
export const MAX_STORED_PARTICIPANTS = 1024;

const GROUP_JID_USER = /^[0-9][0-9-]{2,30}$/;
const INVITE_CODE = /^[A-Za-z0-9_-]{8,64}$/;

export function isGroupJid(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false;
  if (!value.endsWith('@g.us')) return false;
  return GROUP_JID_USER.test(value.slice(0, -'@g.us'.length));
}

export function requireGroupJid(value: unknown, field = 'groupId'): string {
  if (!isGroupJid(value)) throw new Error(`${field} must be a WhatsApp group id ending in @g.us`);
  return value;
}

export function isValidInviteCode(value: unknown): value is string {
  return typeof value === 'string' && INVITE_CODE.test(value);
}

export function inviteLinkForCode(code: string): string {
  return `https://chat.whatsapp.com/${code}`;
}

/** `201000000000:5@s.whatsapp.net` and `201000000000@s.whatsapp.net` are one identity. */
export function stripDevice(jid: string): string {
  const at = jid.indexOf('@');
  if (at < 0) return jid;
  const user = jid.slice(0, at).split(':')[0] ?? '';
  return `${user}@${jid.slice(at + 1)}`;
}

function userPart(jid: string): string {
  return stripDevice(jid).split('@')[0] ?? '';
}

interface BaileysParticipantLike {
  id?: unknown;
  lid?: unknown;
  phoneNumber?: unknown;
  admin?: unknown;
  isAdmin?: unknown;
  isSuperAdmin?: unknown;
}

function participantRole(participant: BaileysParticipantLike): GroupRole {
  if (participant.admin === 'superadmin' || participant.isSuperAdmin === true) return 'superadmin';
  if (participant.admin === 'admin' || participant.isAdmin === true) return 'admin';
  return 'member';
}

function isSelfParticipant(participant: BaileysParticipantLike, selfIds: ReadonlySet<string>, selfUsers: ReadonlySet<string>): boolean {
  for (const candidate of [participant.id, participant.lid, participant.phoneNumber]) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue;
    if (selfIds.has(stripDevice(candidate))) return true;
    // A LID-addressed roster names the same person by a different user part;
    // the phone-number user part is the stable cross-check.
    if (candidate.endsWith('@s.whatsapp.net') && selfUsers.has(userPart(candidate))) return true;
  }
  return false;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

/**
 * Normalize one Baileys `GroupMetadata` payload. Throws on structurally
 * invalid payloads: a half-known group must never become a stored snapshot
 * that later authorizes an invite mutation.
 */
function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeGroupMetadata(raw: unknown, selfJids: readonly string[], fetchedAt: number): GroupMetadataSnapshot {
  if (!isRecordValue(raw)) {
    throw new Error('Group metadata payload is not an object');
  }
  const record = raw;
  const groupId = requireGroupJid(record.id, 'group metadata id');
  if (!Array.isArray(record.participants)) {
    throw new Error('Group metadata payload has no participant list');
  }
  const selfIds = new Set(selfJids.map(stripDevice));
  const selfUsers = new Set(selfJids.map(userPart));
  const ownerJid = optionalText(record.owner);
  const participants: GroupParticipantInfo[] = [];
  let selfRole: GroupSelfRole = 'not_participant';
  for (const entry of record.participants) {
    if (!isRecordValue(entry)) continue;
    const participant: BaileysParticipantLike = {
      id: entry.id, lid: entry.lid, phoneNumber: entry.phoneNumber,
      admin: entry.admin, isAdmin: entry.isAdmin, isSuperAdmin: entry.isSuperAdmin,
    };
    if (typeof participant.id !== 'string' || participant.id.length === 0) continue;
    const role = participantRole(participant);
    if (participants.length < MAX_STORED_PARTICIPANTS) {
      participants.push({ jid: stripDevice(participant.id), role });
    }
    if (isSelfParticipant(participant, selfIds, selfUsers)) selfRole = role;
  }
  if (ownerJid && selfIds.has(stripDevice(ownerJid))) selfRole = 'superadmin';
  const inviteCode = isValidInviteCode(record.inviteCode) ? record.inviteCode : undefined;
  const description = optionalText(record.desc);
  const ephemeralDuration = optionalCount(record.ephemeralDuration);
  return {
    groupId,
    subject: typeof record.subject === 'string' ? record.subject : '',
    ...(description !== undefined ? { description } : {}),
    ...(ownerJid !== undefined ? { ownerJid: stripDevice(ownerJid) } : {}),
    announce: record.announce === true,
    restrict: record.restrict === true,
    memberAddMode: record.memberAddMode === true,
    joinApprovalMode: record.joinApprovalMode === true,
    ...(ephemeralDuration !== undefined ? { ephemeralDuration } : {}),
    participantCount: optionalCount(record.size) ?? record.participants.length,
    participants,
    selfRole,
    ...(inviteCode !== undefined ? { inviteCode } : {}),
    fetchedAt,
  };
}

export type GroupMetadataField =
  | 'subject' | 'description' | 'announce' | 'restrict' | 'memberAddMode'
  | 'joinApprovalMode' | 'ephemeralDuration' | 'participantCount' | 'admins'
  | 'selfRole' | 'inviteCode';

function adminSet(snapshot: GroupMetadataSnapshot): string {
  return snapshot.participants
    .filter((participant) => participant.role !== 'member')
    .map((participant) => `${participant.jid}:${participant.role}`)
    .toSorted()
    .join(',');
}

/** Field-level drift between two snapshots; an absent previous snapshot drifts on everything present. */
export function diffGroupMetadata(
  previous: GroupMetadataSnapshot | undefined,
  next: GroupMetadataSnapshot,
): GroupMetadataField[] {
  if (!previous) {
    const fields: GroupMetadataField[] = ['subject', 'participantCount', 'selfRole'];
    if (next.description !== undefined) fields.push('description');
    if (next.inviteCode !== undefined) fields.push('inviteCode');
    return fields;
  }
  const changed: GroupMetadataField[] = [];
  if (previous.subject !== next.subject) changed.push('subject');
  if (previous.description !== next.description) changed.push('description');
  if (previous.announce !== next.announce) changed.push('announce');
  if (previous.restrict !== next.restrict) changed.push('restrict');
  if (previous.memberAddMode !== next.memberAddMode) changed.push('memberAddMode');
  if (previous.joinApprovalMode !== next.joinApprovalMode) changed.push('joinApprovalMode');
  if (previous.ephemeralDuration !== next.ephemeralDuration) changed.push('ephemeralDuration');
  if (previous.participantCount !== next.participantCount) changed.push('participantCount');
  if (adminSet(previous) !== adminSet(next)) changed.push('admins');
  if (previous.selfRole !== next.selfRole) changed.push('selfRole');
  if (previous.inviteCode !== next.inviteCode) changed.push('inviteCode');
  return changed;
}

export function isGroupAdminRole(role: GroupSelfRole): boolean {
  return role === 'admin' || role === 'superadmin';
}
