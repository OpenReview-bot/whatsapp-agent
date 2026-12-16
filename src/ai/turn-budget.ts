/**
 * #334: how much to say back, decided by code from the customer's own writing rather than by an
 * adjective in the prompt. `planTurnBudget` turns the profile into numbers the model is given and the
 * reply is checked against afterwards; nothing here rewrites a reply.
 *
 * The ceilings belong to the owner's persona anchor (#324). Until that lands they are the conservative
 * defaults below, and a caller that holds the anchor passes its ceilings in.
 */
import type { CustomerStyle } from './customer-style-profile';

export type TurnMove = 'answer' | 'closing' | 'venting' | 'repair';

export interface BudgetCeilings {
  /** The most words the persona allows in one turn. */
  maxWords: number;
  /** The most bubbles the persona allows in one turn. */
  maxBubbles: number;
}

export const DEFAULT_CEILINGS: BudgetCeilings = { maxWords: 60, maxBubbles: 2 };

export interface TurnBudget {
  maxWords: number;
  maxBubbles: number;
  /** Questions the reply may ask. Zero for a closing, a complaint or a repair. */
  maxQuestions: number;
  /** A customer who never uses emoji gets none; anyone else gets at most one. */
  emoji: 'none' | 'at_most_one';
  /** English terms are allowed only where the customer has used them. */
  englishTerms: 'customer_used' | 'none';
}

export interface BudgetViolation {
  ok: boolean;
  overWords: number;
  extraQuestions: number;
  emoji: number;
  englishTokens: number;
}

const EMOJI = /\p{Extended_Pictographic}/gu;
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;
const LATIN = /^[A-Za-z][A-Za-z0-9'’_-]*$/u;

/** A customer writing a few words gets about a dozen back; a long writer gets proportionally more. */
function wordsFor(style: CustomerStyle, ceilings: BudgetCeilings): number {
  const wanted = Math.round(style.medianWords * 2) + 6;
  return Math.max(12, Math.min(ceilings.maxWords, wanted));
}

/**
 * The budget for this turn. A short writer with one message per burst gets one bubble; a customer who
 * writes paragraphs, or who sends bursts, gets up to the persona ceiling. Closings, complaints and
 * repairs ask nothing: a question there is a salesperson's tic, not a conversation.
 */
export function planTurnBudget(style: CustomerStyle, move: TurnMove, ceilings: BudgetCeilings = DEFAULT_CEILINGS): TurnBudget {
  // A chat with no customer message to measure yet has no budget to impose: the persona ceilings are
  // the only limit, otherwise a first reply would be squeezed to a dozen words on no evidence.
  const known = style.sampleSize > 0;
  const maxWords = known ? wordsFor(style, ceilings) : ceilings.maxWords;
  const burst = style.messagesPerBurst ?? 1;
  const wantsSecondBubble = style.medianWords > 6 || burst > 1;
  return {
    maxWords,
    maxBubbles: known ? Math.max(1, Math.min(ceilings.maxBubbles, wantsSecondBubble ? 2 : 1)) : ceilings.maxBubbles,
    maxQuestions: move === 'closing' || move === 'venting' || move === 'repair' ? 0 : 1,
    // With nothing measured yet there is no evidence the customer avoids either, so neither is policed.
    emoji: !known || style.emojiPerMessage > 0 ? 'at_most_one' : 'none',
    englishTerms: !known || style.latinTokenShare > 0 ? 'customer_used' : 'none'
  };
}

/** One line of numbers for the prompt: what the reply may be, without an adjective in sight. */
export function describeTurnBudget(budget: TurnBudget, locale: 'ar' | 'en' = 'ar'): string {
  const words = budget.maxWords;
  const questions = budget.maxQuestions;
  if (locale === 'en') {
    return `This reply: ${budget.maxBubbles} bubble(s), ${words} words at most, ${questions} question(s) at most, emoji: ${budget.emoji === 'none' ? 'none' : 'at most one'}.`;
  }
  return `الرد ده: ${budget.maxBubbles} فقاعة، ${words} كلمة بالكتير، ${questions} سؤال بالكتير، إيموجي: ${budget.emoji === 'none' ? 'من غير' : 'واحد بالكتير'}.`;
}

/**
 * What a finished reply costs against its budget. A violation is reported, never repaired here: the
 * caller decides between one shortening retry and holding the reply.
 */
export function checkBudget(reply: string, budget: TurnBudget): BudgetViolation {
  const words = (reply.match(WORD) ?? []).length;
  const questions = (reply.match(/[?؟]/g) ?? []).length;
  const emoji = (reply.match(EMOJI) ?? []).length;
  const englishTokens = (reply.match(WORD) ?? []).filter((token) => LATIN.test(token)).length;
  const overWords = Math.max(0, words - budget.maxWords);
  const extraQuestions = Math.max(0, questions - budget.maxQuestions);
  const emojiOver = budget.emoji === 'none' ? emoji : Math.max(0, emoji - 1);
  const englishOver = budget.englishTerms === 'none' ? englishTokens : 0;
  return {
    ok: overWords === 0 && extraQuestions === 0 && emojiOver === 0 && englishOver === 0,
    overWords,
    extraQuestions,
    emoji: emojiOver,
    englishTokens: englishOver
  };
}
