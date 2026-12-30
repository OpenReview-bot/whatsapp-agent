/**
 * #1098: how deep a turn is allowed to search the owner's brand sources, decided from the intent
 * class the turn already carries and the shape of the question.
 *
 * Deterministic and model-free: the same turn always gets the same depth, so a slow answer is a
 * budget decision the owner can read off the trace, not a guess. Nothing here splits a question or
 * runs a second retrieval round; high widens the window, it does not loop.
 */

/** The classes `planRetrievalIntent` already assigns, kept as a plain union so this module stays pure. */
export type RetrievalDepthIntentClass =
  | 'trivial_greeting'
  | 'trivial_ack'
  | 'pricing_or_offer'
  | 'order_or_commitment'
  | 'support_or_objection'
  | 'preference_or_profile'
  | 'general_inquiry';

export type RetrievalDepth = 'low' | 'medium' | 'high';

export interface RetrievalBudget {
  /** How many retrieval rounds the turn may run. Zero means the source is not searched at all. */
  rounds: 0 | 1;
  /** How many approved chunks the turn may read. */
  chunks: number;
}

/**
 * #1098: whether the retrieval depth is applied at all. Off unless WA_RETRIEVAL_DEPTH is on, so an
 * install that has not asked for it keeps the flat five-chunk budget and an unchanged trace.
 */
export function retrievalDepthEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = (env.WA_RETRIEVAL_DEPTH ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}

const QUESTION_MARK = /[?؟]/;

/** Intent families a message can raise at once, by the terms each family turns on. */
const FAMILIES: ReadonlyArray<RegExp> = [
  /(price|cost|quote|discount|offer|سعر|اسعار|أسعار|بكام|خصم|تكلفة)/iu,
  /(order|delivery|ship|track|appointment|booking|طلب|شحن|توصيل|حجز|ميعاد|موعد)/iu,
  /(refund|return|cancel|exchange|replace|استرجاع|استبدال|ارجاع|إرجاع|الغاء|إلغاء)/iu,
  /(size|colour|color|fit|مقاس|لون|قياس)/iu,
];

/**
 * #1098: a turn that asks more than one thing at once. Two question marks, or two different intent
 * families in the same message, is the deterministic signal the directive calls a compound ask.
 */
/** A question that also carries a condition ("and what if…", "ولو…") is asking two things at once. */
const COMPOUND_CONDITIONAL = /(\bwhat\s+if\b|\band\s+if\b|\bif\s+the\b|ولو|وإذا|واذا|\bلو\s)/iu;

export function isCompoundAsk(text: string): boolean {
  const value = (text ?? '').trim();
  if (!value) return false;
  const marks = value.match(new RegExp(QUESTION_MARK.source, 'gu'))?.length ?? 0;
  if (marks >= 2) return true;
  if (FAMILIES.filter((family) => family.test(value)).length >= 2) return true;
  return marks >= 1 && COMPOUND_CONDITIONAL.test(value);
}

/**
 * #1098: the depth a turn earns. A greeting or an acknowledgement searches nothing; every
 * substantive class gets one round at the established five chunks; a compound ask gets a wider
 * window at the same single round.
 */
export function retrievalDepthFor(input: { intentClass?: RetrievalDepthIntentClass; compound?: boolean }): RetrievalDepth {
  if (input.intentClass === 'trivial_greeting' || input.intentClass === 'trivial_ack') return 'low';
  if (input.compound === true) return 'high';
  return 'medium';
}

/** #1098: what each depth buys. `medium` is exactly the budget the code used before this change. */
export function retrievalBudget(depth: RetrievalDepth): RetrievalBudget {
  if (depth === 'low') return { rounds: 0, chunks: 0 };
  if (depth === 'high') return { rounds: 1, chunks: 8 };
  return { rounds: 1, chunks: 5 };
}
