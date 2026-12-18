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
 */

export interface CallHandlingSettings {
  autoReject: boolean;
  fallbackText: string;
  fallbackCooldownMinutes: number;
}

export type CallPublishEvent = 'new_message' | 'chat_updated' | 'call_updated';

export interface CallHandlerDeps {
  callLog: CallLogStore;
  settings: () => CallHandlingSettings;
  policyRevision: () => number;
  rejectCall: (callId: string, callFrom: string) => Promise<void>;
  sendFallbackText: (input: SendIntentInput) => Promise<SendResult>;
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

    try {
      const result = await this.deps.sendFallbackText({
        sourceKind: 'autopilot',
        sourceId: `call:${record.callId}`,
        sourceRevision: 1,
        actionKind: 'text',
        chatId: record.chatId,
        text,
        policyRevision: this.deps.policyRevision(),
      });
      const state = result.intent.state;
      if (SENT_STATES.has(state)) {
        const updated = this.deps.callLog.setFallbackOutcome(record.callId, 'sent', {
          intentId: result.intent.id, now: this.now(),
        });
        this.deps.publish('call_updated', updated);
        return;
      }
      if (state === 'uncertain') {
        // The ledger owns the ambiguity; resending could duplicate, so the
        // fallback counts as recorded with the uncertainty named.
        const updated = this.deps.callLog.setFallbackOutcome(record.callId, 'sent', {
          reason: 'delivery_uncertain', intentId: result.intent.id, now: this.now(),
        });
        this.deps.publish('call_updated', updated);
        return;
      }
      const reason = this.deps.sendFailureReason?.(result.intent.id);
      if (reason === 'chat_mode_revoked') return suppress('conversation_not_autopilot');
      if (reason === 'rate_limited' || reason === 'duplicate_suppressed') return suppress(reason);
      const updated = this.deps.callLog.setFallbackOutcome(record.callId, 'failed', {
        reason: reason ?? 'send_failed', intentId: result.intent.id, now: this.now(),
      });
      this.deps.publish('call_updated', updated);
    } catch (error) {
      if (error instanceof SendIntentConflictError) {
        // The ledger already holds this call's fallback (text edited since);
        // the recorded intent owns delivery, so this is a dedupe, not a failure.
        const updated = this.deps.callLog.setFallbackOutcome(record.callId, 'sent', {
          reason: 'duplicate_intent', now: this.now(),
        });
        this.deps.publish('call_updated', updated);
        return;
      }
      if (error instanceof Error && error.message.includes('chat mode is not autopilot')) {
        return suppress('conversation_not_autopilot');
      }
      const updated = this.deps.callLog.setFallbackOutcome(record.callId, 'failed', {
        reason: errorClass(error), now: this.now(),
      });
      logEvent('warn', 'call_fallback_failed', {
        chat: hashChatId(record.chatId),
        error: describeErrorDetail(error),
      });
      this.deps.publish('call_updated', updated);
    }
  }
}
