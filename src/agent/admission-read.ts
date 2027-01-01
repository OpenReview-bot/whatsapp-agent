import { InboundJobLedger } from '../domain/inbound-job-ledger';
import type { MemoryStore } from '../domain/memory-store';
import type { ChatMessage } from '../domain/types';
import { describeError, logEvent } from '../observability/safe-log';

/**
 * #331: admission-time read receipts. The burst is admitted for agent processing, so the
 * customer's message is marked read now, not only when a reply happens to go out. Human-mode chats
 * stay unmarked (the owner has not seen them), and the job ledger makes the mark idempotent across
 * recovery re-drives. Failures never block the turn.
 */
export interface AdmissionReadStore {
  getChat(chatId: string): Pick<NonNullable<ReturnType<MemoryStore['getChat']>>, 'agentMode'> | undefined;
  getInboundJobLedger(): Pick<InboundJobLedger, 'readMarkedAt' | 'markReadMarked'>;
}

export interface AdmissionReadDeps {
  readonly readReceipts: boolean;
  readonly readReceiptsTiming?: 'on_arrival' | 'at_reply';
  readonly memoryStore: AdmissionReadStore;
  readonly metaClient: { markRead(messageId: string): Promise<boolean> } | undefined;
  readonly whatsappClient: { markRead(chatId: string, messageId: string): Promise<boolean> } | undefined;
}

/** When the burst's newest message was marked read, if it was. */
export async function markAdmissionRead(deps: AdmissionReadDeps, message: Pick<ChatMessage, 'chatId' | 'id'>): Promise<number | undefined> {
  const mode = deps.memoryStore.getChat(message.chatId)?.agentMode;
  if (!deps.readReceipts || deps.readReceiptsTiming === 'at_reply' || (mode !== 'autopilot' && mode !== 'copilot')) return undefined;
  const jobs = deps.memoryStore.getInboundJobLedger();
  const jobId = InboundJobLedger.jobIdFor(message.chatId, message.id);
  const already = jobs.readMarkedAt(jobId);
  if (already !== undefined) return already;
  try {
    const marked = deps.metaClient
      ? await deps.metaClient.markRead(message.id)
      : deps.whatsappClient ? await deps.whatsappClient.markRead(message.chatId, message.id) : false;
    if (!marked) return undefined;
    const at = Date.now();
    jobs.markReadMarked(jobId, at);
    return at;
  } catch (err) {
    logEvent('warn', 'admission_read_receipt_failed', { error: describeError(err) });
    return undefined;
  }
}
