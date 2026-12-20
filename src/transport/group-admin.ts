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

// #501 slice 2: participant/settings management shares these validators and
// result shapes across the socket, the service, REST, MCP, and the cockpit.

export type GroupParticipantAction = 'add' | 'remove' | 'promote' | 'demote';

export const GROUP_PARTICIPANT_ACTIONS: readonly GroupParticipantAction[] = ['add', 'remove', 'promote', 'demote'];

/** WhatsApp group subjects cap at 100 characters; descriptions at 512. */
export const MAX_GROUP_SUBJECT_CHARS = 100;
export const MAX_GROUP_DESCRIPTION_CHARS = 512;
/** One participants call touches at most this many JIDs. */
export const MAX_PARTICIPANTS_PER_CALL = 50;
/** Removals above this count are bulk and need owner confirmation. */
export const BULK_REMOVE_THRESHOLD = 5;
/** WhatsApp disappearing-message durations: off, 24 hours, 7 days, 90 days. */
export const GROUP_EPHEMERAL_DURATIONS: readonly number[] = [0, 86400, 604800, 7776000];
/** Group pictures are small avatars; anything larger is not a picture upload. */
export const MAX_GROUP_PICTURE_BYTES = 512 * 1024;

const PARTICIPANT_JID = /^[0-9][0-9-]{2,30}(@s\.whatsapp\.net|@lid)$/;

/** A direct participant JID, device suffix stripped; undefined when invalid. */
export function normalizeParticipantJid(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined;
  const stripped = stripDevice(value.trim());
  return PARTICIPANT_JID.test(stripped) ? stripped : undefined;
}

export function validateGroupSubject(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const subject = value.trim();
  return subject.length >= 1 && subject.length <= MAX_GROUP_SUBJECT_CHARS ? subject : undefined;
}

/** A description to set, or null to clear; undefined when invalid. */
export function validateGroupDescription(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const description = value.trim();
  if (description.length === 0) return null;
  return description.length <= MAX_GROUP_DESCRIPTION_CHARS ? description : undefined;
}

export function isGroupEphemeralDuration(value: unknown): value is number {
  return typeof value === 'number' && GROUP_EPHEMERAL_DURATIONS.includes(value);
}

/** JPEG, PNG, or WebP by magic bytes, within the avatar size bound. */
export function validateGroupPicture(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_GROUP_PICTURE_BYTES) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes.byteLength >= 12) {
    const riff = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
    const webp = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (riff === 'RIFF' && webp === 'WEBP') return true;
  }
  return false;
}

export interface ParticipantTransportResult {
  jid: string;
  ok: boolean;
  status: string;
}

/**
 * Baileys reports one status per participant ('200' is success). A requested
 * JID with no reported status is a failure, never an assumed success.
 */
export function normalizeParticipantResults(
  raw: readonly { jid?: unknown; status?: unknown }[],
  requested: readonly string[],
): ParticipantTransportResult[] {
  const byJid = new Map<string, string>();
  for (const entry of raw) {
    if (typeof entry.jid !== 'string' || entry.jid.length === 0) continue;
    byJid.set(stripDevice(entry.jid), typeof entry.status === 'string' ? entry.status : 'unknown');
  }
  return requested.map((jid) => {
    const status = byJid.get(stripDevice(jid)) ?? 'no_result';
    return { jid, ok: status === '200', status };
  });
}

// #501 slice 3: the join-request queue. Baileys lists pending requests via
// groupRequestParticipantsList (membership_approval_request node attrs) and
// decides them via groupRequestParticipantsUpdate; its 'group.join-request'
// event (created/revoked/rejected) is wired only for the non-admin-add stub
// today, so the poll is authoritative and the event is a fast path.

export type GroupJoinRequestAction = 'approve' | 'reject';

export const GROUP_JOIN_REQUEST_ACTIONS: readonly GroupJoinRequestAction[] = ['approve', 'reject'];

export type GroupJoinRequestMethod = 'invite_link' | 'linked_group_join' | 'non_admin_add';

const JOIN_REQUEST_METHODS: readonly GroupJoinRequestMethod[] = [
  'invite_link', 'linked_group_join', 'non_admin_add',
];

export interface GroupJoinRequestInfo {
  jid: string;
  /** WhatsApp-side request time when Baileys reports one, else first-seen. */
  requestedAt: number;
  method?: GroupJoinRequestMethod;
}

function joinRequestMethod(value: unknown): GroupJoinRequestMethod | undefined {
  return JOIN_REQUEST_METHODS.find((candidate) => candidate === value);
}

function requestedAtMs(value: unknown, fallback: number): number {
  const seconds = typeof value === 'string' ? Number(value) : value;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return fallback;
  // Baileys attrs carry epoch seconds; tolerate a millisecond value too.
  return Math.trunc(seconds < 1e12 ? seconds * 1000 : seconds);
}

/**
 * Normalize one groupRequestParticipantsList payload. Entries without a
 * valid participant JID are dropped, never stored — a malformed request
 * must not become a decidable queue row.
 */
export function normalizeJoinRequestList(raw: unknown, now: number): GroupJoinRequestInfo[] {
  if (!Array.isArray(raw)) return [];
  const byJid = new Map<string, GroupJoinRequestInfo>();
  for (const entry of raw) {
    if (!isRecordValue(entry)) continue;
    const jid = normalizeParticipantJid(entry.jid);
    if (jid === undefined || byJid.has(jid)) continue;
    const method = joinRequestMethod(entry.request_method ?? entry.method);
    byJid.set(jid, {
      jid,
      requestedAt: requestedAtMs(entry.request_time ?? entry.t ?? entry.timestamp, now),
      ...(method !== undefined ? { method } : {}),
    });
  }
  return [...byJid.values()];
}

export type GroupJoinRequestEventAction = 'created' | 'revoked' | 'rejected';

export interface GroupJoinRequestEventInfo {
  groupId: string;
  participantJid: string;
  participantLid?: string;
  action: GroupJoinRequestEventAction;
  method?: GroupJoinRequestMethod;
}

/**
 * Normalize one Baileys 'group.join-request' event. The phone-number JID
 * wins over the LID when both ride along; an event naming neither a valid
 * group nor a valid participant is dropped.
 */
export function normalizeJoinRequestEvent(raw: unknown): GroupJoinRequestEventInfo | undefined {
  if (!isRecordValue(raw)) return undefined;
  if (!isGroupJid(raw.id)) return undefined;
  const action = (['created', 'revoked', 'rejected'] as const).find((candidate) => candidate === raw.action);
  if (action === undefined) return undefined;
  const participantPn = normalizeParticipantJid(raw.participantPn);
  const participant = normalizeParticipantJid(raw.participant);
  const participantJid = participantPn ?? participant;
  if (participantJid === undefined) return undefined;
  const participantLid = participant !== undefined && participant.endsWith('@lid') ? participant : undefined;
  const method = joinRequestMethod(raw.method);
  return {
    groupId: raw.id,
    participantJid,
    ...(participantLid !== undefined ? { participantLid } : {}),
    action,
    ...(method !== undefined ? { method } : {}),
  };
}
