import type { SendIntentService, SendResult } from '../../../domain/send-intent-service';
import { SENT_STATES, SendIntentConflictError, type SendIntentInput, type SendLedger } from '../../../domain/send-ledger';

/**
 * #254 (WA-AUDIT-24): the Executive Assistant sends through the S01 ledger with a
 * logical ID per message (a nudge number of one task, a digest slot, a CEO command's
 * message ID). A second call for the same logical message reuses the recorded intent,
 * so a crash or retry between "sent" and "state saved" never sends it twice.
 */
export type ExecutiveSend = (chatId: string, text: string, logicalId: string) => Promise<void>;

export interface ExecutiveSenderDeps {
  getService: () => SendIntentService | undefined;
  getLedger: () => SendLedger;
  policyRevision: () => number;
  /**
   * #260 slice 3: the team route for chats whose follow-up the owner linked to a Team
   * Coordinator task. It returns true when it delivered the message, false when the chat is not
   * linked, and throws when a linked message is waiting for approval or was refused.
   */
  teamRoute?: () => ((chatId: string, text: string, logicalId: string, actionKind: 'text' | 'voice') => Promise<boolean>) | undefined;
}

export function createExecutiveSenders(deps: ExecutiveSenderDeps): { sendText: ExecutiveSend; sendVoice: ExecutiveSend } {
  const send = async (actionKind: 'text' | 'voice', chatId: string, text: string, logicalId: string): Promise<void> => {
    if (!logicalId.trim()) throw new Error('Executive send requires a logical message ID');
    const teamRoute = deps.teamRoute?.();
    if (teamRoute && await teamRoute(chatId, text, logicalId, actionKind)) return;
    const service = deps.getService();
    if (!service) throw new Error('Send service not initialized');
    const input: SendIntentInput = {
      sourceKind: 'autopilot',
      sourceId: `${actionKind === 'voice' ? 'exec_voice' : 'exec'}:${logicalId}`,
      sourceRevision: 1,
      actionKind,
      chatId,
      text,
      policyRevision: deps.policyRevision(),
      // #257: executive sends are agent-initiated and count against the
      // number's outbound budget like every other proactive path.
      sendClass: 'initiated',
    };
    let result: SendResult;
    try {
      result = actionKind === 'voice' ? await service.sendVoice(input) : await service.sendText(input);
    } catch (error) {
      // The same logical message was recorded first with other wording (a policy or
      // locale change between the crash and the retry). The first recording stands.
      if (!(error instanceof SendIntentConflictError)) throw error;
      const existing = deps.getLedger().getBySource(input);
      if (!existing) throw error;
      result = await service.dispatch(existing.id);
    }
    if (!SENT_STATES.has(result.intent.state)) {
      throw new Error(`${actionKind === 'voice' ? 'Voice delivery' : 'Delivery'} state: ${result.intent.state}`);
    }
  };
  return {
    sendText: (chatId, text, logicalId) => send('text', chatId, text, logicalId),
    sendVoice: (chatId, text, logicalId) => send('voice', chatId, text, logicalId),
  };
}
