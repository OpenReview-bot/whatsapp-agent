import { DesignedVoiceError } from '../domain/designed-voices';
import type { DesignedVoiceRecord, VoiceDonorRosterLink, VoiceDonorRosterProvenance } from '../domain/types';

/**
 * ADR-0003: roster-linked voice donors. A donor clone may name a member of
 * the consented team roster; the clone is created only while that member's
 * roster consent verifies, and every later use checks it again. Roster
 * consent adds verified identity and an automatic stop on top of the donor's
 * own consent attestation, never in place of it.
 */

export type VoiceDonorCheckContext = 'voice_donor_clone' | 'voice_donor_use';

export interface VoiceDonorVerdict {
  readonly consented: boolean;
  /** The roster's refusal reason while not consented; null while consented. */
  readonly reason: string | null;
  readonly consentGeneration: number | null;
}

/** Host-owned check against recorded roster consent evidence; audits every verdict. */
export interface VoiceDonorVerifier {
  verify(link: VoiceDonorRosterLink, context: VoiceDonorCheckContext): VoiceDonorVerdict;
}

/**
 * The roster is wired after speech is built, so callers hold a slot the
 * production host fills. An empty slot refuses roster-linked work.
 */
export interface VoiceDonorVerifierSlot {
  current?: VoiceDonorVerifier;
}

function requireVerifier(verifier: VoiceDonorVerifier | undefined): VoiceDonorVerifier {
  if (!verifier) {
    throw new DesignedVoiceError(
      'donor_roster_unavailable',
      'This voice is linked to a team roster member, but this host has no consented team roster. Use the voice on the host that runs the Team Coordinator, or clone it again without a roster link.',
    );
  }
  return verifier;
}

/** Clone gate: verifies the named member before any provider call and returns the provenance to store. */
export function verifyDonorForClone(
  verifier: VoiceDonorVerifier | undefined,
  link: VoiceDonorRosterLink,
  now: Date = new Date(),
): VoiceDonorRosterProvenance {
  const verdict = requireVerifier(verifier).verify(link, 'voice_donor_clone');
  if (!verdict.consented || verdict.consentGeneration === null) {
    throw new DesignedVoiceError(
      'donor_not_consented',
      `The roster member named as the voice donor does not have verified consent right now (${verdict.reason ?? 'consent_unverified'}). Ask them to complete or renew their team consent first.`,
    );
  }
  return { ...link, consentGeneration: verdict.consentGeneration, verifiedAt: now.toISOString() };
}

/**
 * Use gate: a roster-linked voice speaks or re-clones only while the same
 * consent generation still verifies. Voices without a roster link pass.
 */
export function assertDonorStillConsented(verifier: VoiceDonorVerifier | undefined, record: DesignedVoiceRecord | undefined): void {
  const link = record?.clone?.donorRoster;
  if (!link) return;
  const verdict = requireVerifier(verifier).verify(
    { workspaceId: link.workspaceId, projectId: link.projectId, memberId: link.memberId },
    'voice_donor_use',
  );
  if (!verdict.consented || verdict.consentGeneration !== link.consentGeneration) {
    const reason = verdict.consented ? 'consent_generation_changed' : verdict.reason ?? 'consent_unverified';
    throw new DesignedVoiceError(
      'donor_consent_lapsed',
      `Voice '${record?.providerVoiceId ?? ''}' belongs to a team roster member whose consent no longer verifies (${reason}); refusing to use it. Revoke or delete the voice, or clone it again after they renew consent.`,
    );
  }
}
