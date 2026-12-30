import type { CallLogStore, CallRecord } from '../domain/call-log-store';
import { SendIntentConflictError, type SendIntentInput } from '../domain/send-ledger';
import type { SendResult } from '../domain/send-intent-service';
import type { ChatMessage } from '../domain/types';
import type { NormalizedCallEvent } from '../transport/call-events';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';

/**
 * #500: call handling orchestration. One normalized transport event in, and
 * every surface the call touches moves together: the durable call log, the
 * auto-reject, the ledger-deduped fallback text, the conversation timeline
 * entry, SSE, and the call.received webhook.
 *
 * Decisions that shape the behavior:
 * - Auto-reject is a single attempt. A ringing call will not wait for
 *   retries, so a failed reject is recorded and the call ends on its own.
 * - The fallback text is an agent action, so it only goes out where the
 *   agent is the responder: direct chats in autopilot mode. Group calls,
 *   owner-answered calls, owner-rejected calls, and human/copilot chats are
 *   logged with the suppression reason instead of receiving text.
 * - The fallback fires once per call when the call ends unanswered (agent
 *   reject, timeout, or caller hang-up), deduped by the send ledger key
 *   `call:<callId>` so restarts and duplicate events cannot double-send.
 * - handle() never throws: a call event must not take the socket loop down.
 * - #1057: the owner can choose a voice note in the persona voice instead of, or ahead of, the
 *   text. Text stays the default, and a voice note whose audio cannot be made is withdrawn and
 *   replaced by the text, so the caller always hears back once.
 */

/** #1057: what an unanswered call gets back. `text` is the #500 behaviour and the default. */
export type CallFallbackMode = 'text' | 'voice' | 'voice+text';

export interface CallHandlingSettings {
  autoReject: boolean;
  fallbackText: string;
  fallbackCooldownMinutes: number;
  /** #1057: unset means `text`. */
  fallbackMode?: CallFallbackMode;
  /** #1057: the wording the voice note speaks; empty speaks the fallback text. */
  fallbackVoiceText?: string;
}

export type CallPublishEvent = 'new_message' | 'chat_updated' | 'call_updated';

export interface CallHandlerDeps {
  callLog: CallLogStore;
  settings: () => CallHandlingSettings;
  policyRevision: () => number;
  rejectCall: (callId: string, callFrom: string) => Promise<void>;
  sendFallbackText: (input: SendIntentInput) => Promise<SendResult>;
  /** #1057: the voice-note fallback through the send ledger; without it every fallback is text. */
  sendFallbackVoice?: (input: SendIntentInput) => Promise<SendResult>;
  /**
   * #1057: withdraws a queued voice note whose audio could not be made, so the text can go in its
   * place without the ledger's retry later sending both. True only when the note was withdrawn.
   */
  withdrawFallbackVoice?: (intentId: string) => boolean;
  /** Last ledger event reason for a failed intent, so suppressions stay honest. */
  sendFailureReason?: (intentId: string) => string | undefined;
  timeline: {
    save: (message: ChatMessage) => ChatMessage;
    updateText: (chatId: string, messageId: string, text: string) => boolean;
  };
  publish: (event: CallPublishEvent, data: unknown) => void;
  /** #492 catalog emission for call.received (webhook outbox + SSE parity). */
  onCallReceived?: (record: CallRecord) => void;
  now?: () => number;
}

const SENT_STATES = new Set(['accepted', 'delivered', 'read', 'queued', 'attempting']);

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** The stored timeline marker text; Arabic like the other stored placeholders. */
export function callTimelineText(record: CallRecord): string {
  const kind = record.isVideo ? 'مكالمة فيديو' : 'مكالمة صوتية';
  switch (record.status) {
    case 'offered': return `📞 ${kind} واردة`;
    case 'accepted': return `📞 ${kind} جارية`;
    case 'rejected':
      return record.rejectOutcome === 'rejected_by_agent'
        ? `📞 ${kind} مرفوضة تلقائياً`
        : `📞 ${kind} مرفوضة`;
    case 'timeout': return `📞 ${kind} فائتة`;
    case 'terminated':
      if (record.acceptedAt !== undefined && record.endedAt !== undefined) {
        return `📞 ${kind} تم الرد عليها (${formatDuration(record.endedAt - record.acceptedAt)})`;
      }
      return `📞 ${kind} فائتة`;
    default: return `📞 ${kind} واردة`;
  }
}

export function callTimelineMessage(record: CallRecord): ChatMessage {
  return {
    id: `call:${record.callId}`,
    chatId: record.chatId,
    sender: record.chatId,
    text: callTimelineText(record),
    timestamp: record.offeredAt,
    isFromMe: false,
    type: 'call',
    status: 'delivered',
  };
}

/** How one fallback send ended, before it is written to the call log. */
type FallbackDelivery =
  | { kind: 'sent'; intentId?: string; reason?: string }
  | { kind: 'suppressed'; reason: string }
  | { kind: 'failed'; reason: string; intentId?: string };

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export class CallHandler {
  private readonly now: () => number;

  constructor(private readonly deps: CallHandlerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async handle(event: NormalizedCallEvent): Promise<void> {
    try {
      await this.handleEvent(event);
    } catch (error) {
      logEvent('warn', 'call_handling_failed', {
        chat: hashChatId(event.chatId),
        error: describeErrorDetail(error),
      });
    }
  }

  private async handleEvent(event: NormalizedCallEvent): Promise<void> {
    const { record, created, statusChanged } = this.deps.callLog.recordEvent({
      callId: event.callId,
      chatId: event.chatId,
      callerJid: event.callFrom,
      isVideo: event.isVideo,
      isGroup: event.isGroup,
      status: event.status,
      timestamp: event.timestamp,
    });

    if (created) {
      const message = this.deps.timeline.save(callTimelineMessage(record));
      this.deps.publish('new_message', message);
      this.deps.onCallReceived?.(record);
    } else if (statusChanged) {
      this.syncTimeline(record);
      this.deps.publish('call_updated', record);
    }
    this.deps.publish('chat_updated', { chatId: record.chatId });

    const afterReject = await this.maybeAutoReject(event, record);
    await this.maybeSendFallback(afterReject);
  }

  private syncTimeline(record: CallRecord): void {
    this.deps.timeline.updateText(record.chatId, `call:${record.callId}`, callTimelineText(record));
  }

  private async maybeAutoReject(event: NormalizedCallEvent, record: CallRecord): Promise<CallRecord> {
    const settings = this.deps.settings();
    const ringing = event.status === 'offer' || event.status === 'ringing';
    if (!settings.autoReject || !ringing || record.status !== 'offered' || record.rejectOutcome !== 'not_attempted') {
      return record;
    }
    try {
      await this.deps.rejectCall(event.callId, event.callFrom);
      const rejected = this.deps.callLog.markAgentRejected(event.callId, this.now());
      this.syncTimeline(rejected);
      this.deps.publish('call_updated', rejected);
      return rejected;
    } catch (error) {
      const failed = this.deps.callLog.markRejectFailed(event.callId, errorClass(error), this.now());
      logEvent('warn', 'call_reject_failed', {
        chat: hashChatId(event.chatId),
        error: describeErrorDetail(error),
      });
      this.deps.publish('call_updated', failed);
      return failed;
    }
  }

  private async maybeSendFallback(record: CallRecord): Promise<void> {
    if (record.fallbackOutcome !== 'pending') return;
    const suppress = (reason: string) => {
      const updated = this.deps.callLog.setFallbackOutcome(record.callId, 'suppressed', { reason, now: this.now() });
      this.deps.publish('call_updated', updated);
    };

    if (record.isGroup) return suppress('group_call');
    if (record.status === 'accepted') return suppress('answered_by_owner');
    if (record.status === 'rejected' && record.rejectOutcome === 'rejected_by_owner_device') {
      return suppress('owner_rejected');
    }
    const endedUnanswered =
      (record.status === 'rejected' && record.rejectOutcome === 'rejected_by_agent') ||
      record.status === 'timeout' ||
      (record.status === 'terminated' && record.acceptedAt === undefined);
    if (record.status === 'terminated' && record.acceptedAt !== undefined) {
      return suppress('answered_by_owner');
    }
    if (!endedUnanswered) return; // still ringing; a later event decides

    const settings = this.deps.settings();
    const text = settings.fallbackText.trim();
    if (!text) return suppress('no_fallback_text');

    const cooldownMs = Math.max(0, settings.fallbackCooldownMinutes) * 60_000;
    if (cooldownMs > 0) {
      const lastSentAt = this.deps.callLog.lastFallbackSentAt(record.chatId);
      if (lastSentAt !== undefined && this.now() - lastSentAt < cooldownMs) {
        return suppress('cooldown');
      }
    }

    const outcome = await this.deliverFallback(record, settings, text);
    if (outcome.kind === 'suppressed') return suppress(outcome.reason);
    const updated = this.deps.callLog.setFallbackOutcome(record.callId, outcome.kind, {
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.intentId ? { intentId: outcome.intentId } : {}),
      now: this.now(),
    });
    this.deps.publish('call_updated', updated);
  }

  /**
   * #1057: a voice note when the owner chose one, with the text after it for `voice+text`. A voice
   * note that cannot be made or sent falls back to the text, so the caller still hears back; only
   * one of each goes out per call, deduped by the ledger keys `call:<callId>` and `call:<callId>:text`.
   */
  private async deliverFallback(record: CallRecord, settings: CallHandlingSettings, text: string): Promise<FallbackDelivery> {
    const mode = settings.fallbackMode ?? 'text';
    const sendVoice = this.deps.sendFallbackVoice;
    if (mode === 'text') return this.sendOnce(record, 'text', text, this.deps.sendFallbackText);
    if (!sendVoice) return this.withReason(await this.sendOnce(record, 'text', text, this.deps.sendFallbackText), 'voice_unavailable');
    const spoken = settings.fallbackVoiceText?.trim() || text;
    const voice = await this.sendOnce(record, 'voice', spoken, sendVoice);
    if (voice.kind === 'suppressed') return voice;
    if (voice.kind === 'failed') {
      logEvent('warn', 'call_voice_fallback_failed', { chat: hashChatId(record.chatId), reason: voice.reason });
      return this.withReason(await this.sendOnce(record, 'text', text, this.deps.sendFallbackText, ':text'), 'voice_failed');
    }
    if (mode === 'voice+text') {
      const companion = await this.sendOnce(record, 'text', text, this.deps.sendFallbackText, ':text', voice.intentId);
      if (companion.kind !== 'sent') return { ...voice, reason: `text_${companion.reason ?? 'not_sent'}` };
    }
    return voice;
  }

  /** A sent fallback keeps the reason it went out the way it did; anything else keeps its own. */
  private withReason(outcome: FallbackDelivery, reason: string): FallbackDelivery {
    return outcome.kind === 'sent' ? { ...outcome, reason: outcome.reason ?? reason } : outcome;
  }

  private async sendOnce(
    record: CallRecord, actionKind: 'text' | 'voice', text: string,
    send: (input: SendIntentInput) => Promise<SendResult>, keySuffix = '', afterIntentId?: string,
  ): Promise<FallbackDelivery> {
    try {
      const result = await send({
        sourceKind: 'autopilot',
        sourceId: `call:${record.callId}${keySuffix}`,
        sourceRevision: 1,
        actionKind,
        chatId: record.chatId,
        text,
        ...(afterIntentId ? { afterIntentId } : {}),
        policyRevision: this.deps.policyRevision(),
      });
      const state = result.intent.state;
      // #1057: a voice note whose audio could not be made waits for a retry; withdrawn, the text replaces it.
      if (actionKind === 'voice' && state === 'queued' && this.deps.sendFailureReason?.(result.intent.id) === 'pre_network_retry'
        && this.deps.withdrawFallbackVoice?.(result.intent.id)) {
        return { kind: 'failed', reason: 'voice_not_prepared', intentId: result.intent.id };
      }
      if (SENT_STATES.has(state)) return { kind: 'sent', intentId: result.intent.id };
      // The ledger owns the ambiguity; resending could duplicate, so the
      // fallback counts as recorded with the uncertainty named.
      if (state === 'uncertain') return { kind: 'sent', intentId: result.intent.id, reason: 'delivery_uncertain' };
      const reason = this.deps.sendFailureReason?.(result.intent.id);
      if (reason === 'chat_mode_revoked') return { kind: 'suppressed', reason: 'conversation_not_autopilot' };
      if (reason === 'rate_limited' || reason === 'duplicate_suppressed') return { kind: 'suppressed', reason };
      return { kind: 'failed', reason: reason ?? 'send_failed', intentId: result.intent.id };
    } catch (error) {
      // The ledger already holds this call's fallback (text edited since);
      // the recorded intent owns delivery, so this is a dedupe, not a failure.
      if (error instanceof SendIntentConflictError) return { kind: 'sent', reason: 'duplicate_intent' };
      if (error instanceof Error && error.message.includes('chat mode is not autopilot')) {
        return { kind: 'suppressed', reason: 'conversation_not_autopilot' };
      }
      logEvent('warn', 'call_fallback_failed', {
        chat: hashChatId(record.chatId),
        error: describeErrorDetail(error),
      });
      return { kind: 'failed', reason: errorClass(error) };
    }
  }
}
