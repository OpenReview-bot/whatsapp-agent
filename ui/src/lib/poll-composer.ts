import {
  toPollSnapshot,
  validatePollPayload,
  type PollResults,
  type PollSnapshot,
  type PollValidationResult
} from '../../../src/domain/poll-message';
import type { ChatMessage } from '../api/types';

const DIRECT_CHAT_ID = /^\d{5,20}@s\.whatsapp\.net$/;
const GROUP_CHAT_ID = /^[0-9A-Za-z._:-]+@g\.us$/;

/**
 * #497: native polls are a direct-chat and group surface. Unlike Meta
 * interactive prompts, a group is a first-class poll venue, so the composer
 * opens for both shapes when the owner poll capability is enabled.
 */
export function canComposePoll(chatId: string | undefined, isGroup: boolean, ownerEnabled: boolean | undefined): boolean {
  if (ownerEnabled !== true || !chatId) return false;
  return isGroup ? GROUP_CHAT_ID.test(chatId) : DIRECT_CHAT_ID.test(chatId);
}

export function draftPollPayload(
  question: string,
  options: readonly string[],
  selectableCount: number,
  durationMs?: number
): PollValidationResult {
  const cleaned = options.map((option) => option.trim()).filter(Boolean);
  return validatePollPayload({
    question,
    options: cleaned,
    selectableCount,
    ...(durationMs !== undefined ? { durationMs } : {})
  });
}

export function pollReceiptStatus(state: string): 'sent' | 'rejected' | 'pending' {
  if (state === 'accepted' || state === 'delivered' || state === 'read') return 'sent';
  return state === 'failed' || state === 'superseded' ? 'rejected' : 'pending';
}

/** Share of voters who picked an option; multi-select polls can sum past 100 across rows. */
export function pollPercent(votes: number, totalVoters: number): number {
  if (totalVoters <= 0 || votes <= 0) return 0;
  return Math.min(100, Math.round((votes / totalVoters) * 100));
}

/** Indexes tied for the lead, empty until at least one vote lands. */
export function leadingPollIndexes(snapshot: PollSnapshot): number[] {
  const max = Math.max(0, ...snapshot.tallies.map((tally) => tally.votes));
  if (max <= 0) return [];
  return snapshot.tallies.filter((tally) => tally.votes === max).map((tally) => tally.index);
}

export function snapshotFromResults(results: PollResults): PollSnapshot {
  return toPollSnapshot(results);
}

/** The durable poll id behind a rendered message: native id first, message id as fallback. */
export function pollMessageIdForMessage(message: Pick<ChatMessage, 'id' | 'nativeMessageId'>): string {
  return message.nativeMessageId ?? message.id;
}
