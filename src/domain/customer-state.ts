/**
 * #294: what the customer's last turns say about where this conversation is going. Each turn appends one
 * compact state; the ordered series gives a trajectory, and the trajectory can only ever make an action
 * more conservative than the policy already chose. Nothing here calls a model, and the same series always
 * gives the same answer.
 */
import type { AutonomyAction } from './types';
import { isRecord } from './sqlite-values';

export type Affect = 'positive' | 'neutral' | 'negative';
/** What the customer is doing with this turn, in commercial terms. */
export type PragmaticIntent = 'price_objection' | 'complaint' | 'purchase_intent' | 'question' | 'chit_chat' | 'other';
export type Trajectory = 'warming' | 'stable' | 'cooling' | 'escalating' | 'recovering';

export interface CustomerTurnState {
  /** When the turn happened, so a stale history can be recognised. */
  at: number;
  pragmaticIntent: PragmaticIntent;
  affect: Affect;
  /** 0 calm, 1 firm, 2 heated. */
  intensity: 0 | 1 | 2;
  /** What the customer appears to believe, in their own words or a short paraphrase. */
  beliefs: string[];
  desire: string | null;
  nextStep: string | null;
  /** The words in the message that justify the reading, so the owner can check it. */
  evidence: string[];
}

/** Ten turns is enough to see a direction and small enough to keep the prompt cheap. */
export const MAX_STATE_TURNS = 10;
const MAX_LIST = 5;
const MAX_TEXT = 200;
const INTENTS = new Set<string>(['price_objection', 'complaint', 'purchase_intent', 'question', 'chit_chat', 'other']);
const AFFECTS = new Set<string>(['positive', 'neutral', 'negative']);
const isPragmaticIntent = (value: string): value is PragmaticIntent => INTENTS.has(value);
const isAffect = (value: string): value is Affect => AFFECTS.has(value);

function shortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text.slice(0, MAX_TEXT) : undefined;
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim().slice(0, MAX_TEXT))
    .slice(0, MAX_LIST);
}

/**
 * One state from a model's answer, or undefined when it is not usable. The enum fields are checked rather
 * than coerced: a model that says "furious" has not told us an affect we can route on, and a guess here
 * would move a real reply.
 */
export function parseCustomerTurnState(value: unknown, at: number): CustomerTurnState | undefined {
  if (!isRecord(value)) return undefined;
  const pragmaticIntent = typeof value.pragmaticIntent === 'string' ? value.pragmaticIntent.trim().toLowerCase() : '';
  const affect = typeof value.affect === 'string' ? value.affect.trim().toLowerCase() : '';
  if (!isPragmaticIntent(pragmaticIntent) || !isAffect(affect)) return undefined;
  const intensity = value.intensity === 0 || value.intensity === 1 || value.intensity === 2 ? value.intensity : 0;
  return {
    at,
    pragmaticIntent,
    affect,
    intensity,
    beliefs: textList(value.beliefs),
    desire: shortText(value.desire) ?? null,
    nextStep: shortText(value.nextStep) ?? null,
    evidence: textList(value.evidence)
  };
}

/** The history with this turn appended, oldest dropped first. */
export function appendCustomerState(history: readonly CustomerTurnState[], next: CustomerTurnState): CustomerTurnState[] {
  return [...history, next].slice(-MAX_STATE_TURNS);
}

/** Negative for an unhappy turn, positive for a happy one, scaled by how heated it was. */
function score(state: CustomerTurnState): number {
  const base = state.affect === 'positive' ? 1 : state.affect === 'negative' ? -1 : 0;
  return base * (1 + state.intensity);
}

/**
 * The direction of the last few turns. It reads the last three states only: older ones describe a
 * conversation that may already have moved on, and a longer window lets one bad turn dominate.
 */
export function trajectory(states: readonly CustomerTurnState[]): Trajectory {
  const recent = states.slice(-3);
  if (recent.length < 2) return 'stable';
  const scores = recent.map(score);
  // The direction is the movement between the last two turns; the one before that only says whether a
  // turn that reads fine now is a recovery from a bad one.
  const before = scores[scores.length - 2] ?? 0;
  const last = scores[scores.length - 1] ?? 0;
  if (last < 0) {
    if (last > before) return 'recovering';
    // Still negative and not improving: heated stays escalating, a firm complaint is cooling.
    return last <= -2 ? 'escalating' : 'cooling';
  }
  if (last > 0) {
    if (before < 0) return 'recovering';
    return last > before ? 'warming' : 'stable';
  }
  if (before < 0) return 'recovering';
  return before > 0 ? 'cooling' : 'stable';
}

/** Actions ordered by how much of the decision they leave to the owner. */
const CONSERVATIVE_RANK: Record<AutonomyAction, number> = { reply: 0, act: 1, ignore: 2, draft: 2, human: 3 };

/**
 * The least the agent may do on this turn. A commercial risk while the customer is cooling off or
 * escalating belongs to the owner; nothing here can ever relax what the policy already decided.
 */
export function routingFloor(intent: PragmaticIntent, direction: Trajectory): AutonomyAction {
  if (intent === 'complaint' && direction === 'escalating') return 'human';
  if (intent === 'complaint' && (direction === 'cooling' || direction === 'stable')) return 'draft';
  if (intent === 'price_objection' && (direction === 'cooling' || direction === 'escalating')) return 'draft';
  return 'reply';
}

/**
 * The more conservative of the two actions; a floor can never make an action less careful. It only
 * governs what the agent does on its own: a turn already held, ignored or handed off is more careful
 * than any floor, and the floor never turns a silent turn into a send.
 */
export function withFloor(action: AutonomyAction, floor: AutonomyAction): AutonomyAction {
  if (action !== 'reply' && action !== 'act') return action;
  return CONSERVATIVE_RANK[floor] > CONSERVATIVE_RANK[action] ? floor : action;
}

/** The floor this series of turns sets, or undefined when there is nothing to read yet. */
export function floorFor(states: readonly CustomerTurnState[]): AutonomyAction | undefined {
  const last = states[states.length - 1];
  if (!last) return undefined;
  return routingFloor(last.pragmaticIntent, trajectory(states));
}

/** One piece of signed evidence, structurally, so this module does not depend on the sales lexicon. */
export interface LexicalCue {
  cue: string;
  label: string;
  sign: 1 | -1;
  weight: number;
  phrase: string;
}

/**
 * #294: the model's reading, corrected downwards by the signed lexical evidence from the same message.
 * A model that calls a soft exit "positive" is the failure this exists for. The lexicon has already
 * decided which phrases support churn, so any churn support that is not outweighed is believed, and the
 * correction only ever makes the reading more negative: the other direction would relax the floor.
 */
export function reconcileAffect(state: CustomerTurnState, evidence: readonly LexicalCue[]): CustomerTurnState {
  if (state.affect === 'negative') return state;
  let support = 0;
  let against = 0;
  const phrases: string[] = [];
  for (const entry of evidence) {
    if (entry.label !== 'churn') continue;
    if (entry.sign === 1) {
      support += entry.weight;
      phrases.push(entry.phrase);
    } else {
      against += entry.weight;
    }
  }
  if (support === 0 || support <= against) return state;
  return {
    ...state,
    affect: 'negative',
    intensity: state.intensity === 0 ? 1 : state.intensity,
    evidence: [...state.evidence, ...phrases].slice(0, MAX_LIST)
  };
}

/** The two-line summary the next prompt carries, or '' when there is nothing to say yet. */
export function formatCustomerState(states: readonly CustomerTurnState[]): string {
  const last = states[states.length - 1];
  if (!last) return '';
  const direction = trajectory(states);
  const wants = last.desire ? ` · يريد: ${last.desire}` : '';
  const next = last.nextStep ? ` · الخطوة التالية: ${last.nextStep}` : '';
  const beliefs = last.beliefs.length > 0 ? ` · يعتقد: ${last.beliefs.join('، ')}` : '';
  return `🧭 [حالة العميل (Customer state - unverified, from the last turns)]: ${last.pragmaticIntent} · ${last.affect}(${last.intensity}) · الاتجاه: ${direction}${wants}${next}${beliefs}`;
}
