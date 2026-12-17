/**
 * #416: bound how many replies autopilot sends in one conversation before a human takes over.
 *
 * The count comes from the send ledger, not a counter column: what went out is the only number that
 * cannot drift from reality, and it survives a restart. The reset is the newest owner send ('ui'),
 * which is what "a human took over" means in the ledger.
 *
 * Pure functions only. The coordinator applies the decision; nothing here sends or saves.
 */
import type { AgentDecision, AgentDraft, ChatMessage } from '../domain/types';
import { buildHoldHandoffNote } from './automation-standdown';

/** A held reply the owner has a day to act on, the same window #415's held drafts use. */
export const REPLY_CAP_DRAFT_TTL_MS = 24 * 60 * 60_000;
/** The ledger window the count is read from; the reset boundary is the owner's send, not the clock. */
export const REPLY_CAP_LEDGER_WINDOW_MS = 7 * 24 * 60 * 60_000;

export interface ReplyCapFacts {
  /** Owner setting; 0 turns the cap off, which is the default. */
  cap: number;
  /** Autopilot replies already sent since the last owner send. */
  used: number;
}

export type ReplyCapDecision =
  | { kind: 'pass' }
  | { kind: 'hold'; used: number; cap: number; handoffNote: string };

const MAX_HANDOFF_QUOTE = 160;

/**
 * Counts the autopilot replies that went out after the newest owner send for this chat.
 * `intents` is newest first, as the ledger returns it. An unset or zero cap never holds.
 */
export function decideReplyCap(facts: ReplyCapFacts, incomingText: string): ReplyCapDecision {
  if (!Number.isFinite(facts.cap) || facts.cap <= 0) return { kind: 'pass' };
  if (facts.used < facts.cap) return { kind: 'pass' };
  return {
    kind: 'hold',
    used: facts.used,
    cap: facts.cap,
    handoffNote: buildHoldHandoffNote(
      `Autopilot sent ${facts.used} of ${facts.cap} allowed replies in this conversation, so this reply is held for the owner.`,
      incomingText
    )
  };
}

/** The newest owner send is the reset boundary: after it, the count starts again at zero. */
export interface LedgerReply { sourceKind: string; createdAt: number }

export function countAutopilotSinceReset(intents: ReadonlyArray<LedgerReply>): number {
  let used = 0;
  for (const intent of intents) {
    if (intent.sourceKind === 'ui') break;
    if (intent.sourceKind === 'autopilot') used++;
  }
  return used;
}

/** Bounded quote of the customer's last message for the handoff note; no model call, no PII beyond it. */
export function quoteForHandoff(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_HANDOFF_QUOTE);
}

export type ReplyCapPlan =
  | { kind: 'pass' }
  | { kind: 'hold'; decision: AgentDecision; draft: AgentDraft };

export function replyCapDraftId(chatId: string, messageId: string): string {
  return `reply_cap_${chatId}_${messageId}`;
}

/**
 * Turns a would-be autopilot reply into a held draft with the handoff note, in the same shape #415
 * uses, so the cockpit shows one kind of held reply and the owner can send it with one tap.
 */
export function planReplyCapHold(
  message: Pick<ChatMessage, 'id' | 'chatId' | 'text'>,
  result: { decision: AgentDecision; shouldSendImmediately: boolean },
  facts: ReplyCapFacts,
  now: number
): ReplyCapPlan {
  if (!result.shouldSendImmediately) return { kind: 'pass' };
  const decision = decideReplyCap(facts, message.text ?? '');
  if (decision.kind === 'pass') return { kind: 'pass' };
  const incomingText = message.text ?? '';
  const expiresAt = now + REPLY_CAP_DRAFT_TTL_MS;
  const draft: AgentDraft = {
    id: replyCapDraftId(message.chatId, message.id),
    chatId: message.chatId,
    incomingMessageId: message.id,
    incomingText,
    proposedReply: result.decision.replyText ?? '',
    sendAsVoiceNote: result.decision.sendAsVoiceNote,
    reasoning: `${result.decision.reasoning} [held: autopilot reply cap ${decision.used}/${decision.cap} reached]`,
    confidence: result.decision.confidence,
    status: 'pending',
    createdAt: now,
    expiresAt,
    hold: {
      kind: 'reply_cap',
      reason: 'autopilot_reply_cap',
      used: decision.used,
      cap: decision.cap,
      heldAt: now,
      handoffNote: decision.handoffNote,
    },
  };
  return {
    kind: 'hold',
    draft,
    decision: { ...result.decision, action: 'draft', suggestedReaction: undefined, simulatedDelayMs: 0 },
  };
}
