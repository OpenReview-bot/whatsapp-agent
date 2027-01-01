import type { SendIntent } from '../domain/send-ledger';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

/**
 * #331: the work before an automatic reply bubble goes out: mark the customer's message read once
 * and run the bubble's planned typing wait. On Baileys the wait shows "typing…" for its whole
 * length, because the transport's own composing signal only flashes once the wait is over.
 */
/** The fields of a reply bubble the preparation reads. */
export type ReplyTextBubble = Pick<SendIntent, 'id' | 'chatId' | 'batchOrdinal' | 'batchId' | 'simulatedDelayMs' | 'pacing'>;

export interface ReplyTextLedger {
  batchFirst(id: string): Pick<SendIntent, 'id' | 'pacing'> | undefined;
  markPacingRead(id: string, atMs: number): unknown;
}

export interface ReplyTextMetaClient {
  sendTypingIndicator(messageId: string): Promise<unknown>;
  markRead(messageId: string): Promise<unknown>;
}

export interface ReplyTextBaileysClient {
  markRead(chatId: string, messageId: string): Promise<boolean>;
  sendChatPresence(chatId: string, state: 'composing' | 'paused'): Promise<void>;
}

export interface ReplyTextPreparationDeps {
  readonly readReceipts: () => boolean;
  readonly ledger: () => ReplyTextLedger;
  readonly metaClient: ReplyTextMetaClient | undefined;
  readonly whatsappClient: ReplyTextBaileysClient | undefined;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

async function presence(client: ReplyTextBaileysClient, chatId: string, state: 'composing' | 'paused'): Promise<boolean> {
  try {
    await client.sendChatPresence(chatId, state);
    return true;
  } catch (err) {
    logEvent('warn', 'reply_typing_presence_failed', { error: describeErrorDetail(err) });
    return false;
  }
}

export interface ReplyReadMarkDeps {
  readonly readReceipts: () => boolean;
  readonly ledger: () => ReplyTextLedger;
  readonly metaClient: Pick<ReplyTextMetaClient, 'markRead'> | undefined;
  readonly whatsappClient: Pick<ReplyTextBaileysClient, 'markRead'> | undefined;
  readonly now?: () => number;
}

/**
 * #1040: shared idempotent read-receipt helper used before dispatching text, voice,
 * interactive, or poll replies when `readReceiptsTiming` is `at_reply` (or when
 * admission-time marking was skipped or failed).
 */
export async function markReplyReadIfNeeded(
  deps: ReplyReadMarkDeps,
  intent: Pick<SendIntent, 'id' | 'chatId' | 'batchOrdinal' | 'batchId' | 'pacing'>,
  inboundId: string,
): Promise<boolean> {
  if (!deps.readReceipts() || !inboundId || intent.batchOrdinal !== 0) return false;
  const now = deps.now ?? Date.now;
  const ledger = deps.ledger();
  const timeline = intent.pacing ?? (intent.batchId ? ledger.batchFirst(intent.id)?.pacing : undefined);
  if (timeline?.readMarkedAt !== undefined) return false;
  const targetId = intent.batchId ? ledger.batchFirst(intent.id)?.id ?? intent.id : intent.id;
  if (deps.metaClient) {
    await deps.metaClient.markRead(inboundId);
    ledger.markPacingRead(targetId, now());
    return true;
  }
  if (!deps.whatsappClient) return false;
  const marked = await deps.whatsappClient.markRead(intent.chatId, inboundId);
  if (marked) ledger.markPacingRead(targetId, now());
  return marked;
}

export function createReplyTextPreparation(deps: ReplyTextPreparationDeps) {
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  return async (intent: ReplyTextBubble, inboundId: string): Promise<void> => {
    const readReceipts = deps.readReceipts();
    const typingMs = Math.max(0, intent.simulatedDelayMs ?? 0);
    // #331: the durable timeline records the read mark, so a resume after
    // admission marking (or an earlier bubble) never marks read twice.
    const ledger = deps.ledger();
    const timeline = intent.pacing ?? (intent.batchId ? ledger.batchFirst(intent.id)?.pacing : undefined);
    const alreadyRead = timeline?.readMarkedAt !== undefined;
    const metaClient = deps.metaClient;
    if (metaClient) {
      const startedAt = now();
      // Meta's typing indicator necessarily marks the inbound read, so respect the owner's privacy switch.
      if (readReceipts) {
        if (typingMs > 0) await metaClient.sendTypingIndicator(inboundId);
        else if (intent.batchOrdinal === 0 && !alreadyRead) await metaClient.markRead(inboundId);
        if (!alreadyRead && (typingMs > 0 || intent.batchOrdinal === 0)) {
          ledger.markPacingRead(intent.batchId ? ledger.batchFirst(intent.id)?.id ?? intent.id : intent.id, now());
        }
      }
      const remaining = Math.max(0, typingMs - (now() - startedAt));
      if (remaining > 0) await sleep(remaining);
      return;
    }
    const client = deps.whatsappClient;
    if (readReceipts && intent.batchOrdinal === 0 && client && !alreadyRead) {
      const marked = await client.markRead(intent.chatId, inboundId);
      if (marked) ledger.markPacingRead(intent.id, now());
    }
    if (typingMs <= 0) return;
    const typing = client ? await presence(client, intent.chatId, 'composing') : false;
    try {
      await sleep(typingMs);
    } finally {
      // A newer customer message can withdraw the bubble after this wait, before any send runs,
      // so typing is cleared here instead of being left to the transport.
      if (typing && client) await presence(client, intent.chatId, 'paused');
    }
  };
}
