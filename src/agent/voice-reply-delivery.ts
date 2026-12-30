import type { SendIntentService } from '../domain/send-intent-service';
import type { PacingRecord, SendIntentInput } from '../domain/send-ledger';
import type { VoiceCompanionSplit } from '../domain/voice-reply-plan';
import { logEvent } from '../observability/safe-log';

/**
 * #1040: sends an automatic reply as a voice note, then its companion text (links, numbers and
 * codes) chained after it, so the text waits for the voice note and is withdrawn with it.
 */
export interface VoiceReplyDelivery {
  readonly sendIntents: Pick<SendIntentService, 'sendVoice' | 'sendText'>;
  readonly plan: VoiceCompanionSplit;
  readonly chatId: string;
  readonly messageId: string;
  readonly answeredIngress: number;
  readonly policyRevision: number;
  /** #508: when the voice note may start sending (its recording indicator included). */
  readonly notBeforeAt?: number;
  readonly pacing?: PacingRecord;
  readonly promptStamp: Pick<SendIntentInput, 'promptHash' | 'promptVersionIds'>;
}

export async function deliverVoiceReply(input: VoiceReplyDelivery): Promise<void> {
  const answeredIngress = input.answeredIngress > 0 ? input.answeredIngress : undefined;
  const voiceResult = await input.sendIntents.sendVoice({
    sourceKind: 'autopilot',
    sourceId: `${input.chatId}:${input.messageId}:voice`,
    sourceRevision: 1,
    actionKind: 'voice',
    chatId: input.chatId,
    text: input.plan.spoken,
    replyToMessageId: input.messageId,
    answeredIngress,
    ...(input.notBeforeAt !== undefined ? { notBeforeAt: input.notBeforeAt } : {}),
    pacing: input.pacing,
    policyRevision: input.policyRevision,
    ...input.promptStamp
  });
  if (voiceResult.intent.state !== 'accepted') {
    logEvent('warn', 'voice_delivery_pending', { state: voiceResult.intent.state });
  }
  if (!input.plan.companion) return;
  const companionResult = await input.sendIntents.sendText({
    sourceKind: 'autopilot',
    sourceId: `${input.chatId}:${input.messageId}:voice-companion`,
    sourceRevision: 1,
    actionKind: 'text',
    chatId: input.chatId,
    text: input.plan.companion,
    answeredIngress,
    afterIntentId: voiceResult.intent.id,
    policyRevision: input.policyRevision
  });
  if (!['accepted', 'delivered', 'read', 'queued'].includes(companionResult.intent.state)) {
    logEvent('warn', 'voice_companion_delivery_pending', { state: companionResult.intent.state });
  }
}
