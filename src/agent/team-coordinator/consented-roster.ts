import type { Database } from 'bun:sqlite';
import type { AssigneeReason } from './planner';

/**
 * #258 slice 11: the consented roster is the only source of draft assignees.
 * A person is assignable only while recorded consent evidence verifies at
 * check time; pending requests, declines, and revocations stay visible with
 * their honest state instead of being silently dropped or silently trusted.
 */
export type ConsentState =
  | 'consented'
  | 'pending_consent'
  | 'declined'
  | 'revoked'
  | 'consent_unverified'
  | 'identity_changed'
  | 'provider_unavailable';

export interface ConsentedRosterEntry {
  /** Owner partition this entry was read under (#258 slice 12). */
  readonly ownerId: string;
  /** Policy member id once consent evidence enrolled the person; null for request-only records. */
  readonly memberId: string | null;
  readonly enrollmentId: string | null;
  readonly displayName: string;
  readonly consentState: ConsentState;
  readonly assignable: boolean;
  /** Machine-readable refusal reason while not assignable; null while consented. */
  readonly reason: string | null;
  readonly consentGeneration: number | null;
  readonly revision: number | null;
}

export interface AssigneeVerdict {
  readonly memberId: string;
  readonly consented: boolean;
  readonly reason: string | null;
  readonly consentGeneration: number | null;
}

export type ConsentCheckContext =
  | 'draft_admission'
  | 'draft_release'
  | 'owner_assignment'
  | 'assignment_resolution'
  | 'roster_read'
  /** ADR-0003: a donor clone naming this member, checked before the provider call. */
  | 'voice_donor_clone'
  /** ADR-0003: each synthesis or re-clone with a roster-linked donor voice. */
  | 'voice_donor_use';

export interface ConsentAuditEntry {
  readonly memberId: string;
  readonly verdict: 'consented' | 'refused';
  readonly reason: string | null;
  readonly context: ConsentCheckContext;
  readonly checkedAt: number;
  /** Owner partition the check was recorded under (#258 slice 12). */
  readonly ownerId: string;
}

/**
 * #258 slice 12: every roster read and consent check is scoped to one owner
 * of one project. The authority must hold project authority for
 * (workspaceId, projectId, ownerId); consent evidence and audit rows are
 * partitioned by that owner, so one owner's roster never surfaces in
 * another owner's scope.
 */
export interface ConsentedRosterScope {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly ownerId: string;
}

export interface ConsentedRosterOwnerScope {
  readonly workspaceId: string;
  readonly ownerId: string;
}

export interface ConsentedRosterSummary {
  readonly available: boolean;
  readonly consentedMembers: number;
  readonly ownerId: string;
}

/**
 * Host-owned roster authority. Implementations verify consent evidence at
 * call time (never from a cached assertion) and record every verdict in the
 * consent audit. `assignablePeople` and `verifyAssignees` run inside the
 * caller's transaction on the host database so a draft release and its
 * consent evidence commit or roll back together.
 */
export interface ConsentedRosterSource {
  assignablePeople(scope: ConsentedRosterScope, db: Database): { id: string; displayName: string }[];
  verifyAssignees(
    scope: ConsentedRosterScope,
    memberIds: readonly string[],
    db: Database,
    context: ConsentCheckContext,
  ): AssigneeVerdict[];
  roster(scope: ConsentedRosterScope, after: string): { items: ConsentedRosterEntry[]; nextCursor: string | null } | undefined;
  /** Persists verdicts whose original transaction rolled back (a held draft release). */
  recordConsentAudit(scope: ConsentedRosterScope, verdicts: readonly AssigneeVerdict[], context: ConsentCheckContext): void;
  consentAudit(scope: ConsentedRosterScope, afterId?: number): { items: ConsentAuditEntry[]; nextCursor: number | null };
  /** Per-owner status: counts only members in projects this owner holds authority over. */
  summary(scope: ConsentedRosterOwnerScope): ConsentedRosterSummary;
}

/** Maps a refusal reason onto the draft task's assignee reason vocabulary. */
export function assigneeReasonForRefusal(reason: string | null): AssigneeReason {
  switch (reason) {
    case 'consent_revoked': return 'consent_revoked';
    case 'identity_changed': return 'identity_changed';
    case 'provider_unavailable': return 'provider_unavailable';
    default: return 'consent_unverified';
  }
}
