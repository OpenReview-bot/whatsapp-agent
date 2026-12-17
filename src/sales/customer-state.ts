/**
 * #294: what the customer is doing across turns, not just in the message in front of us.
 *
 * Every signal today is computed from the current message: the style detector sees one message, the
 * moderator reports one intent, and the predictive score concatenates the last five messages, so
 * "angry then calm" and "calm then angry" score the same. This module keeps the order: one compact
 * state per customer turn, a trajectory over the ordered series, and an action floor that can only
 * make a turn more conservative than policy already allows, never less.
 *
 * Deterministic and model-free: the affect comes from the same lexical evidence the sales lexicon
 * already uses (#293), so there is no second model call and nothing to parse.
 */
import { scoreIntent } from './lexicon';

export interface CustomerTurnState {
  /** When the customer said it. */
  at: number;
  affect: 'positive' | 'neutral' | 'negative';
  /** 0 = no cue, 1 = one-sided evidence, 2 = strong or repeated evidence. */
  intensity: 0 | 1 | 2;
  /** The cues behind the reading, so a wrong floor can be explained. */
  evidence: string[];
}

export type Trajectory = 'warming' | 'stable' | 'cooling' | 'escalating' | 'recovering';

/** The commerce intents the floor reasons about; anything else keeps today's behaviour. */
export type PragmaticIntent = 'purchase_intent' | 'price_objection' | 'complaint' | 'soft_exit' | 'other';

export type ActionFloor = 'reply' | 'draft' | 'human';

/** How many turns the reading looks back over, newest last. */
export const TRAJECTORY_WINDOW = 5;

export interface CustomerTurnInput { id: string; text: string; at: number }
export type CustomerTurnHistory = (chatId: string, beforeTimestamp: number) => readonly CustomerTurnInput[];

export function stateThroughTurn(prior: readonly CustomerTurnInput[], current: CustomerTurnInput): CustomerTurnState[] {
  const distinct = new Map<string, CustomerTurnInput>();
  for (const turn of prior) {
    // Equal timestamps do not establish provider order relative to the current turn.
    if (turn.id !== current.id && Number.isFinite(turn.at) && turn.at > 0 &&
        turn.at < current.at && turn.text.trim()) distinct.set(turn.id, turn);
  }
  const window = [...distinct.values()]
    .toSorted((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .slice(1 - TRAJECTORY_WINDOW);
  return [...window, current].map((turn) => stateOf(turn.text, turn.at));
}

const STRONG_EVIDENCE = 0.6;
const POSITIVE_CUES = new Set(['purchase_intent', 'price_inquiry', 'urgency', 'evaluation', 'assurance']);
const NEGATIVE_CUES = new Set(['soft_exit', 'deferral', 'price_objection', 'complaint', 'trust_concern', 'cancellation', 'competitor']);

/** One customer turn, read from its own text. No model call, no history. */
export function stateOf(text: string, at: number): CustomerTurnState {
  const score = scoreIntent(text);
  const cues = score.evidence.map((entry) => entry.cue);
  const unique = [...new Set(cues)];
  const weight = Math.max(Math.abs(score.buy), Math.abs(score.churn));
  const affect: CustomerTurnState['affect'] = score.buy > score.churn ? 'positive'
    : score.churn > score.buy ? 'negative'
      : 'neutral';
  const intensity: CustomerTurnState['intensity'] = affect === 'neutral' || unique.length === 0
    ? 0
    : weight >= STRONG_EVIDENCE || unique.length >= 2 ? 2 : 1;
  // A cue that points the other way is worth keeping: it is how a mixed turn is visible later.
  const evidence = unique.filter((cue) => affect === 'positive' ? POSITIVE_CUES.has(cue) : affect === 'negative' ? NEGATIVE_CUES.has(cue) : true);
  return { at, affect, intensity, evidence: evidence.length > 0 ? evidence : unique };
}

const signed = (state: CustomerTurnState): number => state.affect === 'positive' ? state.intensity : state.affect === 'negative' ? -state.intensity : 0;

/**
 * The shape of the last few turns. Ordered, because that is the whole point: a customer who was angry
 * and is now calm is recovering, and one who was calm and is now angry is escalating.
 */
export function trajectoryOf(states: readonly CustomerTurnState[]): Trajectory {
  const window = states.slice(-TRAJECTORY_WINDOW).filter((state) => state.affect !== 'neutral' || state.intensity > 0);
  const lastState = window[window.length - 1];
  const previousState = window[window.length - 2];
  if (!lastState || !previousState) return 'stable';
  const last = signed(lastState);
  const previous = signed(previousState);
  const negatives = window.filter((state) => state.affect === 'negative').length;
  const positives = window.filter((state) => state.affect === 'positive').length;

  // Worse than the turn before it is escalating; a customer who is steadily unhappy is cooling.
  if (last < 0 && last < previous) return 'escalating';
  if (last < 0) return 'cooling';
  if (last > 0 && previous < 0) return 'recovering';
  if (last > 0 && positives >= negatives) return 'warming';
  return 'stable';
}

/**
 * The floor this turn must respect. It can only ever be more conservative than the policy decision:
 * 'reply' here means "nothing extra", not "send it".
 */
export function trajectoryFloor(intent: PragmaticIntent, trajectory: Trajectory): ActionFloor {
  if ((intent === 'complaint' || intent === 'soft_exit') && trajectory === 'escalating') return 'human';
  if (intent === 'price_objection' && (trajectory === 'cooling' || trajectory === 'escalating')) return 'draft';
  if (intent === 'complaint' && trajectory === 'cooling') return 'draft';
  return 'reply';
}

/** The most conservative of what policy decided and what the trajectory allows. */
export function applyFloor(policy: 'reply' | 'draft' | 'ignore' | 'human', floor: ActionFloor): 'reply' | 'draft' | 'ignore' | 'human' {
  if (policy === 'ignore' || policy === 'human') return policy;
  if (floor === 'human') return 'human';
  if (floor === 'draft' && policy === 'reply') return 'draft';
  return policy;
}

/**
 * The commerce intent of the current turn, read from the sales signal detector the agent already ran.
 * Nothing here decides anything on its own; it only names the intent the floor reasons about.
 */
export function pragmaticIntentOf(analysis: {
  objection?: string;
  signals: readonly string[];
  recommendedStage: string;
}): PragmaticIntent {
  if (analysis.objection === 'too_expensive') return 'price_objection';
  if (analysis.objection === 'trust_concern') return 'complaint';
  if (analysis.objection === 'bad_timing' || analysis.objection === 'need_to_think') return 'soft_exit';
  if (analysis.signals.includes('ready_to_buy')) return 'purchase_intent';
  if (analysis.recommendedStage === 'lost') return 'soft_exit';
  return 'other';
}

export interface CustomerReading {
  trajectory: Trajectory;
  states: CustomerTurnState[];
  /** Two lines for the prompt: the latest reading and the shape. Null when nothing was readable. */
  summary: string | null;
}

/**
 * #294: the reading the turn is judged on, computed once so the prompt and the floor see the same
 * thing. Deterministic and model-free: the states come from the customer's own words.
 */
export function readingOf(prior: readonly CustomerTurnInput[], current: CustomerTurnInput): CustomerReading {
  const states = stateThroughTurn(prior, current);
  const trajectory = trajectoryOf(states);
  return { trajectory, states, summary: describeReading(states, trajectory) };
}

/**
 * The two lines the prompt gets instead of raw history: what the customer reads as now, and the shape
 * over the last few turns. Never the customer's own words, so nothing is quoted into a place that
 * does not already quote it.
 */
export function describeReading(states: readonly CustomerTurnState[], trajectory: Trajectory): string | null {
  const latest = states.toReversed().find((state) => state.affect !== 'neutral');
  if (!latest) return null;
  const evidence = latest.evidence.slice(0, 3).join(', ');
  const first = `حالة العميل الآن: ${latest.affect} (شدة ${latest.intensity})${evidence ? ` بسبب ${evidence}` : ''}.`;
  return `${first}\nاتجاه المحادثة على آخر ${Math.min(states.length, TRAJECTORY_WINDOW)} رسائل: ${trajectory}.`;
}
