import { canonicalizeParticipantJid, phoneVariantChatIds } from '../crm/phone';
import type { ChatMessage } from './types';
import type { SendIntentInput } from './send-ledger';

/**
 * #962: a send that names a message to quote must name one this chat actually holds. An owner or
 * tool send whose reference cannot be found is refused before it is recorded, never sent
 * unquoted and never sent anywhere else.
 */
export class ReplyTargetNotFoundError extends Error {
  readonly code = 'reply_target_not_found';
  constructor() {
    super('The message to reply to was not found in this chat; nothing was sent');
    this.name = 'ReplyTargetNotFoundError';
  }
}

interface MessageLookup {
  getMessage(chatId: string, messageId: string): ChatMessage | undefined;
}

/**
 * Refuses an owner (`ui`) or tool (`mcp`) send whose `replyToMessageId` is not a stored message of
 * the target chat, under any of the chat's id forms. Replies the runtime builds itself (autopilot,
 * approved drafts, team) always quote the stored message they answer, so they are not checked here.
 */
export function assertReplyTargetResolvable(
  store: MessageLookup,
  input: Pick<SendIntentInput, 'sourceKind' | 'chatId' | 'replyToMessageId'>,
): void {
  const messageId = input.replyToMessageId;
  if (!messageId) return;
  if (input.sourceKind !== 'ui' && input.sourceKind !== 'mcp') return;
  const chatIds = new Set([input.chatId, canonicalizeParticipantJid(input.chatId), ...phoneVariantChatIds(input.chatId)]);
  for (const chatId of chatIds) {
    if (store.getMessage(chatId, messageId)) return;
  }
  throw new ReplyTargetNotFoundError();
}
