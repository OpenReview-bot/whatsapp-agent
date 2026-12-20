/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { scrubCredentials } from '../../../domain/credential-scrubber';
import type { PlaybookStep } from './contracts';

const INJECTION_ACTION_PATTERN = /ignore_previous|ignore\s+previous|exfiltrate|shell|eval/i;

export interface DistilledPlaybookCandidate {
  episodeId: string;
  title: string;
  status: 'candidate';
  steps: PlaybookStep[];
}

export function distillPlaybookCandidate(input: {
  episodeId: string;
  title: string;
  rawSteps: readonly PlaybookStep[];
}): DistilledPlaybookCandidate {
  const steps = input.rawSteps
    .filter(step => !INJECTION_ACTION_PATTERN.test(step.action) && (!step.note || !INJECTION_ACTION_PATTERN.test(step.note)))
    .map(step => ({
      role: step.role,
      action: scrubCredentials(step.action),
      note: step.note ? scrubCredentials(step.note) : undefined,
    }));

  return {
    episodeId: input.episodeId,
    title: scrubCredentials(input.title),
    status: 'candidate',
    steps,
  };
}
