import { createHash } from 'node:crypto';
import type { GroupAdminAction } from '../domain/group-store';
import {
  MAX_PARTICIPANTS_PER_CALL, type GroupJoinRequestMethod, type GroupParticipantAction,
} from '../transport/group-admin';
import type { GroupAdminErrorCode } from './group-admin-types';

/** Errors, limits and small helpers shared by the group admin service layers. */

export class GroupAdminError extends Error {
  readonly code: GroupAdminErrorCode;

  constructor(code: GroupAdminErrorCode, message: string) {
    super(message);
    this.name = 'GroupAdminError';
    this.code = code;
  }
}

export const DEFAULT_METADATA_TTL_MS = 5 * 60 * 1000;
export const MAX_INVITE_MESSAGE_CHARS = 1000;
export const DEFAULT_MUTATION_LIMIT = 30;
export const DEFAULT_MUTATION_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
/** #501 slice 4: request methods an auto-approve policy may allow. */
export const POLICY_METHODS: readonly GroupJoinRequestMethod[] = [
  'invite_link', 'linked_group_join', 'non_admin_add',
];

export function invalidPolicy(message: string): GroupAdminError {
  return new GroupAdminError('invalid_policy', message);
}

/** Splits a policy batch into transport-sized chunks (MAX_PARTICIPANTS_PER_CALL each). */
export function chunkJids(jids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < jids.length; index += MAX_PARTICIPANTS_PER_CALL) {
    chunks.push(jids.slice(index, index + MAX_PARTICIPANTS_PER_CALL));
  }
  return chunks;
}

export const PARTICIPANT_AUDIT_ACTIONS: Record<GroupParticipantAction, GroupAdminAction> = {
  add: 'participants_add',
  remove: 'participants_remove',
  promote: 'participants_promote',
  demote: 'participants_demote',
};

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Deterministic invite copy localizes like generated replies (FL-089). */
export const INVITE_TEXT: Record<'ar' | 'en', (subject: string, link: string) => string> = {
  ar: (subject, link) => `أنت مدعو للانضمام إلى مجموعة واتساب «${subject}»: ${link}`,
  en: (subject, link) => `You're invited to join the WhatsApp group "${subject}": ${link}`,
};

export function isDirectChatId(value: string): boolean {
  return value.endsWith('@s.whatsapp.net') || value.endsWith('@lid');
}
