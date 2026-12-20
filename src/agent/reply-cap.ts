import type { AgentDecision, AgentDraft, ChatMessage } from '../domain/types';
import { buildHoldHandoffNote } from './automation-standdown';

const REPLY_CAP_DRAFT_TTL_MS = 24 * 60 * 60_000;

export interface ReplyCapFacts {
  cap: number;
  /** Null means the send ledger could not provide a trustworthy count. */
  used: number | null;
}

export function replyCapDraftId(chatId: string, messageId: string): string {
  return `reply_cap_${chatId}_${messageId}`;
}

/** Holds are owner handoffs, not customer-facing suggestions. */
export function planReplyCapHold(
  message: Pick<ChatMessage, 'id' | 'chatId' | 'text'>,
  facts: ReplyCapFacts,
  now: number
): { decision: AgentDecision; draft: AgentDraft } | undefined {
  if (!Number.isFinite(facts.cap) || facts.cap <= 0 || (facts.used !== null && facts.used < facts.cap)) return undefined;
  const text = message.text ?? '';
  const reason = facts.used === null ? 'autopilot_reply_cap_unavailable' : 'autopilot_reply_cap';
  const why = facts.used === null
    ? 'Autopilot paused because the reply count could not be verified. Write a reply to continue.'
    : `This conversation reached its autopilot reply limit (${facts.used}/${facts.cap}). Write a reply to continue.`;
  const draft: AgentDraft = {
    id: replyCapDraftId(message.chatId, message.id),
    chatId: message.chatId,
    incomingMessageId: message.id,
    incomingText: text,
    proposedReply: '',
    reasoning: why,
    confidence: 1,
    status: 'pending',
    createdAt: now,
    intent: reason,
    gate: { action: 'draft', reason, features: { deterministic: true } },
    expiresAt: now + REPLY_CAP_DRAFT_TTL_MS,
    hold: {
      kind: 'reply_cap',
      reason,
      used: facts.used,
      cap: facts.cap,
      heldAt: now,
      handoffNote: buildHoldHandoffNote(why, text),
    },
  };
  return {
    draft,
    decision: { action: 'draft', intent: reason, reasoning: why, confidence: 1, simulatedDelayMs: 0 },
  };
}
