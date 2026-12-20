import { defaultArabicNormalizer } from '../../../domain/arabic-normalizer';
import type { EmployeeReplyIntent } from './reply-classifier';

/**
 * #306: what happens to an employee's reply on a follow-up.
 * ignore: logged only. digest: waits for the next digest. notify: one short summary to the CEO now.
 * decide: a summary plus the decision the CEO is asked to make.
 */
export type ReplyRouting = 'ignore' | 'digest' | 'notify' | 'decide';

/**
 * Who hears about employee replies right away. important (default): notify and decide.
 * all: every reply, word for word, as before #306. digest_only: nothing right away.
 */
export const NOTIFY_POLICIES = ['important', 'all', 'digest_only'] as const;
export type NotifyPolicy = (typeof NOTIFY_POLICIES)[number];
export const DEFAULT_NOTIFY_POLICY: NotifyPolicy = 'important';

export function isNotifyPolicy(value: unknown): value is NotifyPolicy {
  return NOTIFY_POLICIES.some((policy) => policy === value);
}

export type ReplyRoutingReason =
  | 'acknowledgement'
  | 'completion_claim'
  | 'absence'
  | 'blocker'
  | 'waiting_on_peer'
  | 'new_time'
  | 'progress_update'
  | 'no_task_news'
  | 'deadline_extension'
  | 'asks_ceo'
  | 'unreadable';

const tokens = (text: string) => defaultArabicNormalizer.tokenizeForSearch(text);

// Stored normalized, the same way a reply is read, so spelling variants (أ/ا, ة/ه) match.
// A yes or no ("أيوه", "آه", "sure", "إن شاء الله") stays out: the last reminder asks a yes-or-no
// question, so it is an answer for the classifier.
const ACK_WORDS = new Set([
  'ok', 'okay', 'okk', 'kk', 'thanks', 'thank', 'thx', 'ty', 'noted', 'np', 'alright', 'cool',
  'تمام', 'ماشي', 'حاضر', 'اوك', 'اوكي', 'طيب', 'شكرا', 'مشكور', 'مشكوره', 'تسلم', 'تسلمي', 'تسلمين',
  'ابشر', 'زين', 'متشكر', 'متشكره', 'مرسي', 'اوكاي', 'اوكيه', 'okey', 'okay',
].flatMap(tokens));
const ACK_PHRASES = ['on it', 'will do', 'got it', 'يعطيك العافية', 'تسلم ايدك'].map(tokens);
const FILLERS = new Set([
  'you', 'so', 'much', 'very', 'sir', 'boss', 'يا', 'فندم', 'باشا', 'حبيبي', 'استاذ', 'بيه', 'سيدي', 'جزيلا', 'كتير',
].flatMap(tokens));
const MAX_ACK_TOKENS = 6;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** Emoji that only acknowledge; any other emoji-only reply (✅, ❌, 🤒, ?) goes to the classifier. */
const ACK_EMOJI = /[\u{1F44D}\u{1F44C}\u{1F64F}\u{1F44F}\u{1F4AA}\u{1FAE1}\u{2764}\u{1F642}\u{1F60A}\u{1F339}]/gu;
/** Variation selector, joiner, skin tones and spaces that can sit beside an acknowledgement emoji. */
const EMOJI_MODIFIERS = /\u{FE0F}|\u{200D}|\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF}|\s/gu;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const QUESTION = /[?؟]/;
const LETTER = /\p{L}/gu;
const READ_LETTER = /[a-zA-Z]|\p{Script=Arabic}/u;

function phraseAt(words: string[], index: number): number {
  for (const phrase of ACK_PHRASES) {
    if (phrase.every((word, offset) => words[index + offset] === word)) return phrase.length;
  }
  return 0;
}

/** True for "ok", "تمام", "👍", "on it" and the like: a reply that only acknowledges. */
export function isAcknowledgementOnly(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // A question is never an acknowledgement, and neither is a status emoji such as ✅ or 🤒.
  if (QUESTION.test(trimmed) || PICTOGRAPH.test(trimmed.replace(ACK_EMOJI, ''))) return false;
  if (!LETTER_OR_DIGIT.test(trimmed)) {
    const ackEmoji = trimmed.match(ACK_EMOJI)?.length ?? 0;
    return ackEmoji > 0 && trimmed.replace(ACK_EMOJI, '').replace(EMOJI_MODIFIERS, '') === '';
  }
  // Words in a script the tokenizer drops (Cyrillic, accented Latin, ...) may carry news it cannot see.
  if ((trimmed.match(LETTER) ?? []).some((letter) => !READ_LETTER.test(letter))) return false;
  const words = tokens(trimmed);
  if (words.length === 0 || words.length > MAX_ACK_TOKENS) return false;
  let acknowledged = false;
  for (let index = 0; index < words.length;) {
    const word = words[index] ?? '';
    const phrase = phraseAt(words, index);
    if (phrase > 0 || ACK_WORDS.has(word)) {
      acknowledged = true;
      index += Math.max(phrase, 1);
    } else if (FILLERS.has(word)) {
      index += 1;
    } else {
      return false;
    }
  }
  return acknowledged;
}

const ROUTE_BY_INTENT: Record<EmployeeReplyIntent, { routing: ReplyRouting; reason: ReplyRoutingReason }> = {
  done: { routing: 'notify', reason: 'completion_claim' },
  // #305: partial progress is routine news for the digest, never a decision for the CEO.
  progress: { routing: 'digest', reason: 'progress_update' },
  sick_leave: { routing: 'notify', reason: 'absence' },
  blocked: { routing: 'decide', reason: 'blocker' },
  waiting_on_peer: { routing: 'notify', reason: 'waiting_on_peer' },
  eta_committed: { routing: 'digest', reason: 'new_time' },
  general_update: { routing: 'digest', reason: 'progress_update' },
};

/** One routing outcome per classified reply. A reply the classifier could not read goes to the CEO. */
export function routeEmployeeReply(intent: EmployeeReplyIntent, unreadable = false): { routing: ReplyRouting; reason: ReplyRoutingReason } {
  return unreadable ? { routing: 'notify', reason: 'unreadable' } : ROUTE_BY_INTENT[intent];
}

/** Whether the CEO hears about this reply right away under the owner's policy. */
export function messagesCeoNow(policy: NotifyPolicy, routing: ReplyRouting): boolean {
  if (policy === 'all') return true;
  if (policy === 'digest_only') return false;
  return routing === 'notify' || routing === 'decide';
}
