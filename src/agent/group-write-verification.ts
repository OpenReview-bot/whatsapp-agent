import type { GroupRecord } from '../domain/group-store';

/**
 * #962: whether a group admin write was seen to land. `verified` means the metadata read back
 * after the write shows every requested value; `not_verified` means it shows something else;
 * `unverifiable` means no read-back happened (the refresh failed) or the change has no field to
 * read back (the group picture), so nobody can say it landed.
 */
export type GroupWriteVerification = 'verified' | 'not_verified' | 'unverifiable';

export interface GroupWriteExpectation {
  subject?: string;
  /** null expects the description to be cleared. */
  description?: string | null;
  announce?: boolean;
  restrict?: boolean;
  memberAddMode?: boolean;
  joinApprovalMode?: boolean;
  ephemeralDuration?: number;
}

function mismatched(expected: GroupWriteExpectation, record: GroupRecord): string[] {
  const off: string[] = [];
  if (expected.subject !== undefined && record.subject !== expected.subject) off.push('subject');
  if (expected.description !== undefined && (record.description ?? null) !== expected.description) off.push('description');
  if (expected.announce !== undefined && record.announce !== expected.announce) off.push('announce');
  if (expected.restrict !== undefined && record.restrict !== expected.restrict) off.push('restrict');
  if (expected.memberAddMode !== undefined && record.memberAddMode !== expected.memberAddMode) off.push('memberAddMode');
  if (expected.joinApprovalMode !== undefined && record.joinApprovalMode !== expected.joinApprovalMode) off.push('joinApprovalMode');
  if (expected.ephemeralDuration !== undefined && (record.ephemeralDuration ?? 0) !== expected.ephemeralDuration) off.push('ephemeralDuration');
  return off;
}

/** Compares the read-back record with what the write asked for; an empty expectation is unverifiable. */
export function verifyGroupWrite(
  expected: GroupWriteExpectation,
  after: { record: GroupRecord; refreshed: boolean },
): { verification: GroupWriteVerification; mismatchedFields: string[] } {
  if (!after.refreshed || Object.keys(expected).length === 0) return { verification: 'unverifiable', mismatchedFields: [] };
  const mismatchedFields = mismatched(expected, after.record);
  return { verification: mismatchedFields.length === 0 ? 'verified' : 'not_verified', mismatchedFields };
}

/** The part of a settings write result that the dashboard and the MCP tools report. */
export function groupWriteOutcome(result: {
  refreshed: boolean; changedFields: string[]; verification: GroupWriteVerification; mismatchedFields?: string[];
}): { refreshed: boolean; changedFields: string[]; verification: GroupWriteVerification; mismatchedFields?: string[] } {
  return {
    refreshed: result.refreshed,
    changedFields: result.changedFields,
    verification: result.verification,
    ...(result.mismatchedFields ? { mismatchedFields: result.mismatchedFields } : {}),
  };
}
