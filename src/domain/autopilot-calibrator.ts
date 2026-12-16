/**
 * #297: whether a reply is sent without review currently depends on a number the model writes about
 * itself. This turns the owner's own decisions on past drafts into a threshold instead: for each intent,
 * the lowest model confidence at which the observed acceptance rate still meets the owner's target error.
 *
 * Nothing here calls a model. Every number is computed from recorded outcomes, so the same rows always
 * give the same threshold, and with too few rows the answer is "no opinion" rather than a guess.
 */

/** What the owner did with a draft the agent would otherwise have sent. */
export type DraftOutcomeLabel = 'accepted_as_is' | 'accepted_edited' | 'rejected';

export interface DraftOutcome {
  intent: string;
  /** The confidence the model reported for that draft. */
  modelConfidence: number;
  outcome: DraftOutcomeLabel;
  /** How much the owner changed the text, 0 for an untouched approval and 1 for a full rewrite. */
  editRatio?: number;
}

export interface CalibrationOptions {
  /** The most the owner will accept: the share of auto-sent replies that would have been changed. */
  targetErrorRate: number;
  /** Rows an intent needs before its own threshold is trusted at all. */
  minSamples: number;
  /** Rows a confidence bin needs before its rate is read. */
  minBinSamples: number;
  /** The configured minimum confidence: calibration can raise the bar, never lower it below this. */
  hardFloor: number;
  /** One minus this is the z used for the Wilson bound; 0.95 is the usual choice. */
  confidenceLevel?: number;
}

export interface CalibratedThreshold {
  intent: string;
  threshold: number;
  samples: number;
  /** What the chosen bin's observed acceptance rate was, as a share of changed or rejected replies. */
  measuredErrorRate: number;
}

const BIN_WIDTH = 0.05;
const MAX_TEXT = 2000;

/** Levenshtein distance, bounded: drafts longer than MAX_TEXT are compared on their first MAX_TEXT. */
function editDistance(left: string, right: string): number {
  const a = left.slice(0, MAX_TEXT);
  const b = right.slice(0, MAX_TEXT);
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/**
 * How far the owner moved from what the agent proposed, from 0 (identical) to 1 (nothing kept). Two
 * empty texts are identical, not a full rewrite.
 */
export function editRatio(proposed: string, final: string): number {
  const a = proposed.trim().slice(0, MAX_TEXT);
  const b = final.trim().slice(0, MAX_TEXT);
  if (a === b) return 0;
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 0;
  return Math.min(1, editDistance(a, b) / longest);
}

/** Two-sided z for the confidence level, so the caller does not have to carry a table. */
function zFor(confidenceLevel: number): number {
  // 0.9, 0.95 and 0.99 cover the useful range; anything else falls back to 1.96.
  if (confidenceLevel >= 0.99) return 2.576;
  if (confidenceLevel >= 0.95) return 1.96;
  if (confidenceLevel >= 0.9) return 1.645;
  return 1.96;
}

/**
 * The lower end of the Wilson score interval for `accepted` out of `total`. The lower bound is the point:
 * a bin with three lucky approvals must not outrank a bin with two hundred steady ones.
 */
export function wilsonLowerBound(accepted: number, total: number, z = 1.96): number {
  if (total <= 0) return 0;
  const rate = accepted / total;
  const z2 = z * z;
  const centre = rate + z2 / (2 * total);
  const spread = z * Math.sqrt((rate * (1 - rate) + z2 / (4 * total)) / total);
  const denominator = 1 + z2 / total;
  return Math.max(0, (centre - spread) / denominator);
}

/** The lowest confidence in each bin, so a threshold is a value the model could actually report. */
function binStart(confidence: number, hardFloor: number): number {
  const bounded = Math.min(1, Math.max(hardFloor, confidence));
  return Math.min(1, hardFloor + Math.round((bounded - hardFloor) / BIN_WIDTH) * BIN_WIDTH);
}

/**
 * The threshold this intent's own outcomes justify, or undefined when there are not enough of them to
 * say anything. Only outcomes at or above the hard floor are considered, and the result never sits below
 * it: calibration can make the agent more careful than the configured minimum, never less.
 */
export function calibrateThreshold(outcomes: readonly DraftOutcome[], options: CalibrationOptions): number | undefined {
  const z = zFor(options.confidenceLevel ?? 0.95);
  const usable = outcomes.filter((outcome) =>
    Number.isFinite(outcome.modelConfidence) && outcome.modelConfidence >= options.hardFloor);
  if (usable.length < options.minSamples) return undefined;

  const bins = new Map<number, { accepted: number; total: number }>();
  for (const outcome of usable) {
    const start = binStart(outcome.modelConfidence, options.hardFloor);
    const bin = bins.get(start) ?? { accepted: 0, total: 0 };
    bin.total += 1;
    if (outcome.outcome === 'accepted_as_is') bin.accepted += 1;
    bins.set(start, bin);
  }

  // Walk the bins from the lowest confidence upwards and stop at the first one that clears the target:
  // everything below it was not good enough, so the bar has to be at least this high.
  const starts = [...bins.keys()].toSorted((left, right) => left - right);
  for (const start of starts) {
    const bin = bins.get(start);
    if (!bin || bin.total < options.minBinSamples) continue;
    const errorRate = 1 - wilsonLowerBound(bin.accepted, bin.total, z);
    if (errorRate <= options.targetErrorRate) return Math.min(1, Math.max(options.hardFloor, start));
  }
  // Nothing cleared the target: the agent may only send at full confidence, which in practice holds.
  return 1;
}

/** The calibration for one intent, with the numbers the dashboard needs to show why. */
export function calibrateIntent(
  intent: string,
  outcomes: readonly DraftOutcome[],
  options: CalibrationOptions
): CalibratedThreshold | undefined {
  const threshold = calibrateThreshold(outcomes, options);
  if (threshold === undefined) return undefined;
  const atThreshold = outcomes.filter((outcome) => outcome.modelConfidence >= threshold);
  const changed = atThreshold.filter((outcome) => outcome.outcome !== 'accepted_as_is').length;
  return {
    intent,
    threshold,
    samples: atThreshold.length,
    measuredErrorRate: atThreshold.length > 0 ? changed / atThreshold.length : 0
  };
}

/** Calibration for every intent that has enough outcomes to justify one. */
export function calibrateAll(outcomes: readonly DraftOutcome[], options: CalibrationOptions): Map<string, CalibratedThreshold> {
  const byIntent = new Map<string, DraftOutcome[]>();
  for (const outcome of outcomes) {
    const list = byIntent.get(outcome.intent) ?? [];
    list.push(outcome);
    byIntent.set(outcome.intent, list);
  }
  const calibrated = new Map<string, CalibratedThreshold>();
  for (const [intent, list] of byIntent) {
    const result = calibrateIntent(intent, list, options);
    if (result) calibrated.set(intent, result);
  }
  return calibrated;
}

/** The threshold to use for one turn: the calibrated one when it exists, otherwise the configured floor. */
export function effectiveThreshold(calibrated: ReadonlyMap<string, CalibratedThreshold>, intent: string, hardFloor: number): number {
  const entry = calibrated.get(intent);
  if (!entry) return hardFloor;
  return Math.max(hardFloor, entry.threshold);
}

/** What the owner did with one draft, as far as the store can see it. */
export interface DraftDecision {
  proposedReply: string;
  /** The text that actually went out, when the owner approved. */
  finalText?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'sent';
}

/**
 * #297: one row for the calibrator from one draft, or undefined when the draft has no decision yet.
 * "Approved" with identical text is an untouched approval; approved with different text is an edit, and
 * how far it moved is kept so a one-word fix does not count like a rewrite.
 */
export function outcomeFromDraft(intent: string, modelConfidence: number, decision: DraftDecision): DraftOutcome | undefined {
  if (decision.status === 'pending') return undefined;
  if (decision.status === 'rejected') {
    return { intent, modelConfidence, outcome: 'rejected', editRatio: 1 };
  }
  const ratio = editRatio(decision.proposedReply, decision.finalText ?? decision.proposedReply);
  return { intent, modelConfidence, outcome: ratio === 0 ? 'accepted_as_is' : 'accepted_edited', editRatio: ratio };
}
