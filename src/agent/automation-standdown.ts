import { createHash } from 'node:crypto';
import type {
  AgentDecision, AgentDraft, AutomationDispatchDisposition, AutomationReplyDispatch,
  AutomationStandDownTrace, AutomationTurnSignal, ChatMessage, DraftHold,
} from '../domain/types';

/**
 * #415: a held stand-down reply answers a message an automation already answered, so it
 * goes stale with the WhatsApp 24-hour service window. After that it expires and can
 * never be approved into a send.
 */
export const STANDDOWN_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const DISPATCHED_STATES = new Set(['accepted', 'delivered', 'read']);

/** Only a terminally failed intent proves nothing reached the customer; everything else may have. */
export function classifySendState(state: string | undefined): AutomationDispatchDisposition {
  if (state !== undefined && DISPATCHED_STATES.has(state)) return 'dispatched';
  if (state === 'failed') return 'failed';
  return 'unknown';
}

export function summarizeAutomationDispatches(dispatches: AutomationReplyDispatch[]): AutomationTurnSignal {
  const dispatchedCount = dispatches.filter((d) => d.disposition === 'dispatched').length;
  const failedCount = dispatches.filter((d) => d.disposition === 'failed').length;
  const unknownCount = dispatches.filter((d) => d.disposition === 'unknown').length;
  return {
    disposition: dispatchedCount > 0 ? 'dispatched' : unknownCount > 0 ? 'unknown' : failedCount > 0 ? 'failed' : 'none',
    ruleIds: [...new Set(dispatches.map((d) => d.ruleId).filter((id): id is string => Boolean(id)))],
    dispatches,
    dispatchedCount,
    failedCount,
    unknownCount,
  };
}

export function automationSignalFromLegacy(automationReplied: boolean | undefined): AutomationTurnSignal {
  return automationReplied
    ? summarizeAutomationDispatches([{ disposition: 'dispatched' }])
    : summarizeAutomationDispatches([]);
}

/**
 * The moderator stands down only when customer-visible automation output dispatched or
 * may have dispatched. On 'unknown' the reply is held as a draft, never sent and never
 * dropped, so a possibly-undelivered automation reply cannot double-text or vanish.
 */
export function shouldStandDown(signal: AutomationTurnSignal): boolean {
  return signal.disposition === 'dispatched' || signal.disposition === 'unknown';
}

/** One held draft per inbound message: duplicate deliveries reuse it instead of duplicating. */
export function standDownDraftId(chatId: string, messageId: string): string {
  return `draft_standdown_${createHash('sha256').update(`${chatId}:${messageId}`).digest('hex').slice(0, 24)}`;
}

/**
 * Deterministic owner-facing handoff note (no model call). #416's autopilot-cap handoff
 * reuses this builder with its own headline so both holds read the same way in the cockpit.
 */
export function buildHoldHandoffNote(headline: string, incomingText: string): string {
  const quote = incomingText.replace(/\s+/g, ' ').trim().slice(0, 160);
  return quote ? `${headline} Last customer message: "${quote}"` : headline;
}

export function buildStandDownHandoffNote(signal: AutomationTurnSignal, incomingText: string): string {
  const headline = signal.disposition === 'unknown'
    ? 'Automation reply delivery is unconfirmed, so the assistant reply is held for review instead of risking a double message.'
    : 'An automation already replied to this message, so the assistant reply is held for review.';
  return buildHoldHandoffNote(headline, incomingText);
}

export type StandDownPlan =
  | { kind: 'pass' }
  | { kind: 'suppressed'; decision: AgentDecision }
  | { kind: 'already_held'; decision: AgentDecision; draftId: string; hold: DraftHold; expiresAt: number }
  | { kind: 'draft'; decision: AgentDecision; draft: AgentDraft };

type TurnResult = { decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean };

function traceFor(signal: AutomationTurnSignal, outcome: 'draft' | 'suppressed', incomingText: string, extra: Partial<AutomationStandDownTrace> = {}): AutomationStandDownTrace {
  return {
    reason: signal.disposition === 'unknown' ? 'automation_dispatch_unknown' : 'automation_already_replied',
    outcome,
    disposition: signal.disposition === 'unknown' ? 'unknown' : 'dispatched',
    ruleIds: signal.ruleIds,
    dispatchedCount: signal.dispatchedCount,
    failedCount: signal.failedCount,
    unknownCount: signal.unknownCount,
    handoffNote: buildStandDownHandoffNote(signal, incomingText),
    ...extra,
  };
}

function holdFor(signal: AutomationTurnSignal, incomingText: string, now: number): DraftHold {
  const trace = traceFor(signal, 'draft', incomingText);
  return {
    kind: 'automation_standdown',
    reason: trace.reason,
    disposition: trace.disposition,
    ruleIds: trace.ruleIds,
    heldAt: now,
    handoffNote: trace.handoffNote,
  };
}

/**
 * Pure stand-down decision for one turn. The coordinator persists the plan (save, reuse,
 * annotate, supersede) and logs it; #416's cap can plan its hold through the same shapes.
 */
export function planStandDown(message: ChatMessage, result: TurnResult, signal: AutomationTurnSignal, now: number): StandDownPlan {
  if (!shouldStandDown(signal)) return { kind: 'pass' };
  const incomingText = message.text ?? '';
  if (!result.shouldSendImmediately) {
    if (result.draftCreated && result.decision.action === 'draft') {
      const expiresAt = now + STANDDOWN_DRAFT_TTL_MS;
      const hold = holdFor(signal, incomingText, now);
      return {
        kind: 'already_held',
        draftId: result.draftCreated.id,
        hold,
        expiresAt,
        decision: {
          ...result.decision, simulatedDelayMs: 0,
          automationStandDown: traceFor(signal, 'draft', incomingText, { heldDraftId: result.draftCreated.id, expiresAt, alreadyHeld: true }),
        },
      };
    }
    return { kind: 'pass' };
  }
  const base: AgentDecision = {
    ...result.decision, simulatedDelayMs: 0,
    reasoning: `${result.decision.reasoning} [stood down: ${signal.disposition === 'unknown' ? 'automation reply delivery unconfirmed' : 'an automation already replied to this message'}]`,
  };
  if (!base.replyText?.trim()) {
    return {
      kind: 'suppressed',
      decision: {
        ...base, action: 'ignore', suggestedReaction: undefined, sendAsVoiceNote: false,
        automationStandDown: traceFor(signal, 'suppressed', incomingText, { suppressedReaction: Boolean(base.suggestedReaction) }),
      },
    };
  }
  const expiresAt = now + STANDDOWN_DRAFT_TTL_MS;
  const hold = holdFor(signal, incomingText, now);
  const draft: AgentDraft = {
    id: standDownDraftId(message.chatId, message.id),
    chatId: message.chatId,
    incomingMessageId: message.id,
    incomingText,
    proposedReply: base.replyText,
    ...(base.poll ? { poll: base.poll } : {}),
    sendAsVoiceNote: base.sendAsVoiceNote,
    reasoning: base.reasoning,
    confidence: base.confidence,
    status: 'pending',
    createdAt: now,
    expiresAt,
    hold,
    intent: base.intent,
    gate: { action: 'draft', reason: 'automation_standdown' },
  };
  return {
    kind: 'draft',
    draft,
    decision: {
      ...base, action: 'draft', suggestedReaction: undefined,
      automationStandDown: traceFor(signal, 'draft', incomingText, {
        heldDraftId: draft.id, expiresAt, suppressedReaction: Boolean(base.suggestedReaction),
      }),
    },
  };
}
