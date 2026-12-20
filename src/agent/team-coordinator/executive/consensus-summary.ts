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
  /** Whether any vote against the winner included a reason; its text stays in the vote store. */
  hasReasonedDissent: boolean;
  /** True when the win is thin or someone against it named a reason: worth the CEO's attention. */
  weakConsensus: boolean;
  /** #296 AC2: the stated reason of the heaviest voter against the winner, or null. */
  dissentBlocker: string | null;
  /** True when the heaviest dissenter named a blocker: the win is named `consensus_reached_with_dissent`. */
  hasBlockerDissent: boolean;
}

export interface ConsensusSummaryInput {
  votes: readonly ConsensusVote[];
  eligibleVoters: readonly string[];
  weights?: Readonly<Record<string, number>>;
  quorumRatio: number;
  /** A settled winner is carried forward when late ballots add dissent. */
  settledWinner?: string | null;
  /** Dissent at or above this share of the cast weight counts as weak. Defaults to a third. */
  dissentThreshold?: number;
}

export const DEFAULT_DISSENT_THRESHOLD = 1 / 3;

export function summarizeConsensus(input: ConsensusSummaryInput): ConsensusSummary {
  const weights = input.weights ?? {};
  const weightOf = (voter: string): number => Object.hasOwn(weights, voter) ? weights[voter] ?? 1 : 1;
  const eligible = new Set(input.eligibleVoters);
  const totalPossibleWeight = [...eligible].reduce((sum, voter) => sum + weightOf(voter), 0);
  const votes = new Map<string, ConsensusVote>();
  for (const vote of input.votes) {
    if (eligible.has(vote.voterChatId)) votes.set(vote.voterChatId, vote);
  }
  const tally = new Map<string, number>();
  let castWeight = 0;
  for (const vote of votes.values()) {
    const weight = weightOf(vote.voterChatId);
    tally.set(vote.optionKey, (tally.get(vote.optionKey) ?? 0) + weight);
    castWeight += weight;
  }

  let winner: string | null = input.settledWinner ?? null;
  if (input.settledWinner === undefined && totalPossibleWeight > 0) {
    for (const [option, weight] of tally) {
      const share = weight / totalPossibleWeight;
      if (share > 0.5 && share >= input.quorumRatio) {
        winner = option;
        break;
      }
    }
  }

  const dissentRatio = winner !== null && castWeight > 0
    ? (castWeight - (tally.get(winner) ?? 0)) / castWeight
    : 0;
  const hasReasonedDissent = winner !== null && [...votes.values()].some((vote) =>
    vote.optionKey !== winner && Boolean(vote.reason?.trim()));
  const threshold = input.dissentThreshold ?? DEFAULT_DISSENT_THRESHOLD;
  // AC2 names the win only when the highest-weight voter dissents with a blocker: the dissenter
  // must outweigh every voter on the winning side, so an equal-weight objection stays a weak
  // consensus (the #522/#535 contract) instead of a named dissent.
  let dissentBlocker: string | null = null;
  if (winner !== null) {
    let heaviestWinnerSide = -1;
    let heaviestDissenter = -1;
    let dissenterReason: string | null = null;
    for (const vote of votes.values()) {
      const weight = weightOf(vote.voterChatId);
      if (vote.optionKey === winner) {
        if (weight > heaviestWinnerSide) heaviestWinnerSide = weight;
      } else if (weight > heaviestDissenter) {
        heaviestDissenter = weight;
        dissenterReason = vote.reason?.trim() ? vote.reason.trim() : null;
      }
    }
    if (heaviestDissenter > heaviestWinnerSide) dissentBlocker = dissenterReason;
  }
  return {
    tally: Object.fromEntries(tally),
    totalPossibleWeight,
    winner,
    dissentRatio,
    hasReasonedDissent,
    weakConsensus: winner !== null && (dissentRatio >= threshold || hasReasonedDissent),
    dissentBlocker,
    hasBlockerDissent: dissentBlocker !== null
  };
}
