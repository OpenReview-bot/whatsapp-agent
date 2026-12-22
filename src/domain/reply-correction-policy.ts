/**
 * #624: what happens to a reply that already went out when the customer
 * then edits or deletes the message it answered.
 *
 * Decision (maintainer, option D step 1): commitment-aware notify-only.
 * WhatsApp cannot unsend, so nothing here ever sends a message by itself.
 *
 * - No delivered agent reply answered the corrected message: nothing.
 * - The corrected message backed a dossier commitment (price, order,
 *   booking, date or promise): the commitment is already staled/retracted
 *   by #625's correction pass; here the owner gets a ready correction draft
 *   that quotes the delivered reply, so the old commitment is not left
 *   standing silently. The owner approves or rejects it like any draft.
 * - Otherwise (informational answer): flag only. The next reply uses the
 *   corrected text naturally.
 *
 * Deleted text stays deleted: the draft never quotes or paraphrases it.
 * Owner-typed replies are exempt (the owner saw the current state).
 * Historical corrections never reach this module.
 */

import type { AgentDraft } from './types';

/** Send sources whose text the agent wrote; `ui` is the owner typing. */
export const REPLY_CORRECTION_SOURCE_KINDS: ReadonlySet<string> = new Set(['autopilot', 'draft', 'mcp']);
/** States in which the reply is on the customer's phone, or may be. */
export const REPLY_CORRECTION_DELIVERED_STATES: ReadonlySet<string> = new Set(['accepted', 'delivered', 'read', 'uncertain']);

export const REPLY_CORRECTION_DRAFT_PREFIX = 'reply-correction:';
export const REPLY_CORRECTION_INTENT = 'reply_correction';

export interface DeliveredReplyRef {
  intentId: string;
  sourceKind: string;
  state: string;
  nativeMessageId?: string;
  createdAt: number;
}

export interface ReplyCorrectionInput {
  kind: 'edit' | 'delete';
  answeredMessageId: string;
  /** Replies the ledger records against the answered message, any source. */
  replies: readonly DeliveredReplyRef[];
  /** Dossier commitment ids whose sources include the answered message. */
  commitmentIds: readonly string[];
}

export type ReplyCorrectionDecision =
  | { action: 'none'; reason: 'no_delivered_reply' }
  | { action: 'flag'; reason: 'informational'; replyIntentIds: string[] }
  | {
    action: 'draft_correction'; reason: 'commitment_affected';
    replyIntentIds: string[]; commitmentIds: string[]; quoteMessageId?: string;
  };

/** Agent-written replies the customer has (or may have) received. */
export function deliveredAgentReplies(replies: readonly DeliveredReplyRef[]): DeliveredReplyRef[] {
  return replies
    .filter((reply) => REPLY_CORRECTION_SOURCE_KINDS.has(reply.sourceKind) &&
      REPLY_CORRECTION_DELIVERED_STATES.has(reply.state))
    .toSorted((a, b) => a.createdAt - b.createdAt);
}

export function decideReplyCorrection(input: ReplyCorrectionInput): ReplyCorrectionDecision {
  const delivered = deliveredAgentReplies(input.replies);
  if (delivered.length === 0) return { action: 'none', reason: 'no_delivered_reply' };
  const replyIntentIds = delivered.map((reply) => reply.intentId);
  if (input.commitmentIds.length === 0) return { action: 'flag', reason: 'informational', replyIntentIds };
  // Quote the latest delivered reply that has a native id; the correction
  // anchors on our own message so it never answers the corrected one.
  const quote = delivered.toReversed().find((reply) => reply.nativeMessageId)?.nativeMessageId;
  return {
    action: 'draft_correction', reason: 'commitment_affected',
    replyIntentIds, commitmentIds: [...input.commitmentIds],
    ...(quote ? { quoteMessageId: quote } : {}),
  };
}

export type ReplyCorrectionLocale = 'ar' | 'en';

export function replyCorrectionLocale(language: string | undefined): ReplyCorrectionLocale {
  return typeof language === 'string' && language.toLowerCase().startsWith('en') ? 'en' : 'ar';
}

/**
 * Fixed wording, no slots: the corrected value is not restated because the
 * agent cannot verify it, and deleted text is never repeated.
 */
export function replyCorrectionText(kind: 'edit' | 'delete', locale: ReplyCorrectionLocale): string {
  if (kind === 'delete') {
    return locale === 'en'
      ? 'I noticed the message my last reply was based on was deleted. Could you confirm what you would like, so I set it up correctly?'
      : 'لاحظت حذف رسالتك السابقة اللي كان ردّي مبني عليها. ممكن تأكد لي إنت عايز إيه بالظبط عشان أثبّت الطلب صح؟';
  }
  return locale === 'en'
    ? 'A correction to my last message: you edited your message after I replied, and my reply was based on the earlier version. Could you confirm what you would like now, so I set it up correctly?'
    : 'تصحيح لرسالتي السابقة: إنت عدّلت رسالتك بعد ما رديت، وردّي كان مبني على النسخة الأولى. ممكن تأكد لي إنت عايز إيه دلوقتي عشان أثبّت الطلب صح؟';
}

/** One draft per answered message and correction version (edit count or delete). */
export function replyCorrectionDraftId(answeredMessageId: string, version: number | 'deleted'): string {
  return `${REPLY_CORRECTION_DRAFT_PREFIX}${answeredMessageId}:${version}`;
}

export function isReplyCorrectionDraftFor(draftId: string, answeredMessageId: string): boolean {
  return draftId.startsWith(`${REPLY_CORRECTION_DRAFT_PREFIX}${answeredMessageId}:`);
}

export const DELETED_MESSAGE_PLACEHOLDER = '[رسالة محذوفة]';

export function buildReplyCorrectionDraft(input: {
  chatId: string;
  kind: 'edit' | 'delete';
  answeredMessageId: string;
  version: number | 'deleted';
  quoteMessageId: string;
  correctedText?: string;
  locale: ReplyCorrectionLocale;
  now: number;
  ttlMs: number;
}): AgentDraft {
  return {
    id: replyCorrectionDraftId(input.answeredMessageId, input.version),
    chatId: input.chatId,
    // The draft answers our own delivered reply, so approval quotes it and
    // the #495 fence (which guards the corrected message) does not apply.
    incomingMessageId: input.quoteMessageId,
    incomingText: input.kind === 'delete' ? DELETED_MESSAGE_PLACEHOLDER : (input.correctedText ?? ''),
    proposedReply: replyCorrectionText(input.kind, input.locale),
    intent: REPLY_CORRECTION_INTENT,
    reasoning: input.kind === 'delete'
      ? 'The customer deleted the message a delivered commitment rested on (#624).'
      : 'The customer edited the message a delivered commitment rested on (#624).',
    confidence: 1,
    status: 'pending',
    createdAt: input.now,
    expiresAt: input.now + input.ttlMs,
  };
}
