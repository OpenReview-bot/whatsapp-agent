import type {
  DraftDecisionFeatures,
  ShadowCalibrationScope,
  ShadowCalibrationStatus,
  ShadowCandidateEvaluation,
  ShadowThresholdProjection,
} from './draft-outcome-types';

/** #270: edit ratio, Wilson bounds and the shadow-autopilot threshold evaluation, split out of draft-outcomes.ts. */

/** Candidate thresholds the shadow evaluator scores; they mirror the calibration bucket edges. */
export const SHADOW_CANDIDATE_THRESHOLDS = [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95] as const;
/** Readout default for the shadow target: the issue's "at most 5% edited or rejected" example. */
export const SHADOW_DEFAULT_TARGET_ERROR_RATE = 0.05;

/** #297: outcomes per intent before a calibrated threshold may apply (brief pick A). */
export const DRAFT_CALIBRATION_MIN_SAMPLE = 50;
export const EDIT_RATIO_EXACT_LIMIT = 3000;

export function tokenCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of text.split(/\s+/)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

export function editDistanceCell(row: number[], index: number): number {
  const value = row[index];
  if (value === undefined) throw new Error('edit distance index out of range');
  return value;
}

export function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Normalized edit distance in [0, 1]: 0 identical, 1 nothing in common. */
export function computeEditRatio(proposed: string, final: string): number {
  const a = proposed.trim();
  const b = final.trim();
  if (a === b) return 0;
  if (a.length === 0 || b.length === 0) return 1;
  if (Math.max(a.length, b.length) > EDIT_RATIO_EXACT_LIMIT) {
    // Bounded token-multiset distance for very long texts: the exact DP is
    // quadratic, and a ratio this coarse only needs to separate a touch-up
    // from a rewrite.
    const left = tokenCounts(a);
    const right = tokenCounts(b);
    let shared = 0;
    let total = 0;
    for (const [token, count] of left) {
      shared += Math.min(count, right.get(token) ?? 0);
      total += count;
    }
    for (const count of right.values()) total += count;
    return total === 0 ? 0 : 1 - (2 * shared) / total;
  }
  let previous = Array.from({ length: b.length + 1 }, () => 0);
  let current = Array.from({ length: b.length + 1 }, () => 0);
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const substitution = editDistanceCell(previous, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(editDistanceCell(previous, j) + 1, editDistanceCell(current, j - 1) + 1, substitution);
    }
    [previous, current] = [current, previous];
  }
  return editDistanceCell(previous, b.length) / Math.max(a.length, b.length);
}

/** Wilson score lower bound for a binomial proportion (z = 1.96, ~95%). */
export function wilsonLowerBound(successes: number, total: number, z = 1.96): number {
  if (total <= 0) return 0;
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return Math.max(0, (centre - margin) / denominator);
}

/** Wilson score upper bound for a binomial proportion (z = 1.96, ~95%). */
export function wilsonUpperBound(errors: number, total: number, z = 1.96): number {
  if (total <= 0) return 1;
  const p = errors / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return Math.min(1, (centre + margin) / denominator);
}

export interface ShadowCounts {
  sample: number;
  errors: number;
}

export function shadowScopeRows(rows: JoinedRow[]): Array<{ confidence: number; acceptedAsIs: boolean }> {
  return rows.map((r) => ({ confidence: r.confidence, acceptedAsIs: r.ownerOutcome === 'accepted_as_is' }));
}

export function addBucketCounts(map: Map<number, { decided: number; asIs: number }>, bucket: number, decided: number, asIs: number): void {
  const existing = map.get(bucket) ?? { decided: 0, asIs: 0 };
  existing.decided += decided;
  existing.asIs += asIs;
  map.set(bucket, existing);
}

export function shadowProjection(threshold: number, decided: number, counts: ShadowCounts): ShadowThresholdProjection {
  return {
    threshold,
    decidedAtOrAbove: counts.sample,
    errorsAtOrAbove: counts.errors,
    errorRate: counts.sample > 0 ? counts.errors / counts.sample : null,
    errorUpperBound: wilsonUpperBound(counts.errors, counts.sample),
    coverage: decided > 0 ? counts.sample / decided : null,
  };
}

/**
 * Scores every candidate threshold for one scope and picks the lowest whose
 * Wilson error upper bound meets the target with at least `minSample`
 * decided drafts at or above it. Pure: counts come from the caller, nothing
 * is read from or written to any store, and the result can only describe —
 * never move — a threshold.
 */
export function buildShadowScope(
  intent: string | null,
  decided: number,
  acceptedAsIs: number,
  countAt: (threshold: number) => ShadowCounts,
  options: { targetErrorRate: number; currentThreshold: number; minSample: number },
): ShadowCalibrationScope {
  const { targetErrorRate, currentThreshold, minSample } = options;
  const frontier: ShadowCandidateEvaluation[] = SHADOW_CANDIDATE_THRESHOLDS.map((threshold) => {
    const counts = countAt(threshold);
    const errorUpperBound = wilsonUpperBound(counts.errors, counts.sample);
    const meetsSample = counts.sample >= minSample;
    const meetsTarget = counts.sample > 0 && errorUpperBound <= targetErrorRate;
    return {
      threshold,
      sample: counts.sample,
      errors: counts.errors,
      errorRate: counts.sample > 0 ? counts.errors / counts.sample : null,
      errorUpperBound,
      meetsSample,
      meetsTarget,
      qualifies: meetsSample && meetsTarget,
    };
  });
  const winner = frontier.find((entry) => entry.qualifies);
  const candidateThreshold = decided >= minSample && winner ? winner.threshold : null;
  const status: ShadowCalibrationStatus = decided < minSample
    ? 'insufficient_data'
    : candidateThreshold !== null
      ? 'candidate_found'
      : 'no_qualifying_threshold';
  const current = shadowProjection(currentThreshold, decided, countAt(currentThreshold));
  const candidate = candidateThreshold !== null
    ? shadowProjection(candidateThreshold, decided, countAt(candidateThreshold))
    : null;
  const epsilon = 1e-9;
  return {
    intent,
    status,
    decided,
    acceptedAsIs,
    errors: decided - acceptedAsIs,
    minSample,
    candidateThreshold,
    direction: candidateThreshold === null
      ? null
      : candidateThreshold > currentThreshold + epsilon
        ? 'raise'
        : candidateThreshold < currentThreshold - epsilon
          ? 'lower'
          : 'same',
    clampedByRaiseOnlyFloor: candidateThreshold !== null && candidateThreshold < currentThreshold - epsilon,
    current,
    candidate,
    deltas: candidate
      ? {
          coverageDelta: candidate.coverage !== null && current.coverage !== null ? candidate.coverage - current.coverage : null,
          errorRateDelta: candidate.errorRate !== null && current.errorRate !== null ? candidate.errorRate - current.errorRate : null,
          errorUpperBoundDelta: candidate.errorUpperBound - current.errorUpperBound,
        }
      : null,
    frontier,
  };
}

/** Shadow-evaluates one scope from decided rows (confidence + accepted-as-is label). */
export function evaluateShadowScope(
  rows: ReadonlyArray<{ confidence: number; acceptedAsIs: boolean }>,
  options: { intent?: string | null; targetErrorRate?: number; currentThreshold?: number; minSample?: number } = {},
): ShadowCalibrationScope {
  const countAt = (threshold: number): ShadowCounts => {
    let sample = 0;
    let errors = 0;
    for (const row of rows) {
      if (clampConfidence(row.confidence) >= threshold) {
        sample += 1;
        if (!row.acceptedAsIs) errors += 1;
      }
    }
    return { sample, errors };
  };
  return buildShadowScope(
    options.intent ?? null,
    rows.length,
    rows.filter((row) => row.acceptedAsIs).length,
    countAt,
    {
      targetErrorRate: options.targetErrorRate ?? SHADOW_DEFAULT_TARGET_ERROR_RATE,
      currentThreshold: options.currentThreshold ?? 0.75,
      minSample: options.minSample ?? DRAFT_CALIBRATION_MIN_SAMPLE,
    },
  );
}

export interface JoinedRow {
  decisionKey: string;
  draftId: string | null;
  chatId: string;
  inboundMessageId: string | null;
  intent: string;
  confidence: number;
  features: DraftDecisionFeatures;
  decidedAt: number;
  ownerOutcome: string | null;
  customerOutcome: string | null;
}
