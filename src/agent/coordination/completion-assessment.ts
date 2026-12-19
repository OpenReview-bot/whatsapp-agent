import { createHash } from 'node:crypto';

export type AssessmentVerdict = 'passed' | 'failed' | 'needs_review';

export interface CompletionContract {
  id: string;
  taskId: string;
  revision: number;
  criteria: readonly string[];
  canonicalSha256: string;
  createdAt: number;
}

export interface WorkAssessment {
  id: string;
  taskId: string;
  contractId: string;
  priorStatusVersion: number;
  inputDigest: string;
  verdict: AssessmentVerdict;
  missingCriteria: readonly string[];
  createdAt: number;
}

function sha256Canonical(parts: readonly string[]): string {
  const normalized = [...parts].map((p) => p.trim()).filter(Boolean).toSorted();
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Immutable SHA-256 completion contract builder and work assessment evaluator.
 * Rejects stale assessments whose `priorStatusVersion` does not match the
 * task's current version, preventing out-of-order sub-agent overwrites.
 */
export function createCompletionContract(
  taskId: string,
  revision: number,
  criteria: readonly string[],
  now = Date.now(),
): CompletionContract {
  const cleaned = [...new Set(criteria.map((c) => c.trim()).filter(Boolean))];
  if (cleaned.length === 0) {
    throw new Error('Completion contract requires at least one criterion');
  }
  return {
    id: `ctr_${crypto.randomUUID().slice(0, 8)}`,
    taskId,
    revision: Math.max(1, Math.floor(revision)),
    criteria: cleaned,
    canonicalSha256: sha256Canonical(cleaned),
    createdAt: now,
  };
}

export function assessWorkAgainstContract(input: {
  contract: CompletionContract;
  currentStatusVersion: number;
  priorStatusVersion: number;
  satisfiedCriteria: readonly string[];
  requiresHumanReview?: boolean;
  now?: number;
}): { accepted: boolean; reason?: 'stale_status_version'; assessment?: WorkAssessment } {
  if (input.priorStatusVersion !== input.currentStatusVersion) {
    return { accepted: false, reason: 'stale_status_version' };
  }

  const satisfiedSet = new Set(input.satisfiedCriteria.map((c) => c.trim()).filter(Boolean));
  const missing: string[] = [];
  for (const criterion of input.contract.criteria) {
    if (!satisfiedSet.has(criterion)) {
      missing.push(criterion);
    }
  }

  const verdict: AssessmentVerdict =
    missing.length > 0 ? 'failed' : input.requiresHumanReview ? 'needs_review' : 'passed';

  const inputDigest = sha256Canonical([
    input.contract.canonicalSha256,
    String(input.priorStatusVersion),
    ...satisfiedSet,
  ]);

  return {
    accepted: true,
    assessment: {
      id: `asm_${crypto.randomUUID().slice(0, 8)}`,
      taskId: input.contract.taskId,
      contractId: input.contract.id,
      priorStatusVersion: input.priorStatusVersion,
      inputDigest,
      verdict,
      missingCriteria: missing,
      createdAt: input.now ?? Date.now(),
    },
  };
}
