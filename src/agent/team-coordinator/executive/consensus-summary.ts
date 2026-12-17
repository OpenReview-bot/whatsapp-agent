/**
 * #296: what the votes actually say.
 *
 * `castVote` stored an optional reason per vote and never used it, so a proposal that squeaked past
 * quorum with the heaviest voters against it looked exactly like a unanimous decision. These are the
 * numbers behind "weak consensus", computed from the votes alone: no model, no database, and the
 * status decision stays numeric.
 */

export interface ConsensusVote {
  voterChatId: string;
  optionKey: string;
  weight: number;
  reason: string | null;
}

export interface ConsensusSummary {
  /** Weight behind each option. */
  tally: Record<string, number>;
  /** Weight every eligible voter could contribute, which the quorum is measured against. */
  totalPossibleWeight: number;
  /** The option that crossed the quorum, or null when none did. */
  winner: string | null;
  /** Weight against the winner as a share of the weight actually cast; 0 when nobody voted. */
  dissentRatio: number;
  /** Reasons given by voters who did not back the winner, trimmed and de-duplicated. */
  dissentingReasons: string[];
  /** True when the win is thin or someone against it named a reason: worth the CEO's attention. */
  weakConsensus: boolean;
}

export interface ConsensusSummaryInput {
  votes: readonly ConsensusVote[];
  eligibleVoters: readonly string[];
  weights?: Readonly<Record<string, number>>;
  quorumRatio: number;
  /** Dissent at or above this share of the cast weight counts as weak. Defaults to a third. */
  dissentThreshold?: number;
}

export const DEFAULT_DISSENT_THRESHOLD = 1 / 3;

export function summarizeConsensus(input: ConsensusSummaryInput): ConsensusSummary {
  const weights = input.weights ?? {};
  const weightOf = (voter: string): number => weights[voter] ?? 1;
  const totalPossibleWeight = input.eligibleVoters.reduce((sum, voter) => sum + weightOf(voter), 0);

  const tally: Record<string, number> = {};
  for (const vote of input.votes) tally[vote.optionKey] = (tally[vote.optionKey] ?? 0) + vote.weight;

  let winner: string | null = null;
  for (const [optionKey, optionWeight] of Object.entries(tally)) {
    if (totalPossibleWeight > 0 && optionWeight / totalPossibleWeight >= input.quorumRatio) {
      winner = optionKey;
      break;
    }
  }

  const castWeight = input.votes.reduce((sum, vote) => sum + vote.weight, 0);
  const againstWinner = winner === null
    ? 0
    : input.votes.filter((vote) => vote.optionKey !== winner).reduce((sum, vote) => sum + vote.weight, 0);
  const dissentRatio = castWeight > 0 ? againstWinner / castWeight : 0;
  const dissentingReasons = [...new Set(
    (winner === null ? [] : input.votes)
      .filter((vote) => vote.optionKey !== winner && typeof vote.reason === 'string' && vote.reason.trim())
      .map((vote) => (vote.reason ?? '').trim())
  )];

  const threshold = input.dissentThreshold ?? DEFAULT_DISSENT_THRESHOLD;
  return {
    tally,
    totalPossibleWeight,
    winner,
    dissentRatio,
    dissentingReasons,
    weakConsensus: winner !== null && (dissentRatio >= threshold || dissentingReasons.length > 0)
  };
}
