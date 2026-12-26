import {
  greetingWireId,
  planBusinessHours,
  resolveBusinessHoursConfig,
  type BusinessHoursConfig,
} from '../domain/business-hours';
import { disclosureText, resolveDisclosurePolicy } from '../ai/disclosure-policy';
import { SendIntentConflictError, type SendIntentInput } from '../domain/send-ledger';
import type { SendResult } from '../domain/send-intent-service';
import type {
  AgentMode,
  AutomationReplyDispatch,
  AutomationTurnSignal,
  ChatMessage,
  DisclosurePolicy,
} from '../domain/types';
import { classifySendState } from './automation-standdown';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';

/**
 * #906: executes the business-hours plan for one inbound burst. The notice
 * or greeting is a ledgered send keyed `business-hours:<chat>:<message>`,
 * so retries and restarts cannot double-send it, and the session-start
 * gate in the planner bounds it to once per session window.
 *
 * Interplay with #415 is two-sided and prevents double-texting both ways:
 * when an automation already replied (or may have), this lane sends
 * nothing; when this lane does send, its dispatch joins the automation
 * signal so the moderator's own reply is held as a draft instead of
 * following the notice. A terminally failed notice leaves the signal
 * 'failed', so the moderator answers as usual and nobody is left silent.
 */

export interface BusinessHoursLaneDeps {
  config: () => BusinessHoursConfig;
  sendText: (input: SendIntentInput) => Promise<SendResult>;
  sendInteractive: (input: SendIntentInput) => Promise<SendResult>;
  policyRevision: () => number;
  /** Appends the owner's AI disclosure exactly as ordinary replies carry it. */
  disclose?: (text: string) => string;
}

export interface BusinessHoursLaneInput {
  chatId: string;
  /** Session-anchor inbound message id; part of the ledger dedup key. */
  messageId: string;
  messageTimestamp: number;
  /** Previous inbound message time in this chat, when one exists. */
  lastInboundAt: number | undefined;
  agentMode: AgentMode;
  isGroup: boolean;
  /** A matched interactive tap is already oriented; never greet over it. */
  hasInteractiveSelection: boolean;
  /** #415 signal so far: a dispatched/unknown automation reply wins the turn. */
  automationDisposition: AutomationTurnSignal['disposition'];
}

/**
 * Runs the lane for one burst. Returns the dispatch to merge into the
 * automation signal, or undefined when the lane sent nothing. Never
 * throws: a lane failure must not take the inbound turn down with it.
 */
export async function runBusinessHoursLane(
  deps: BusinessHoursLaneDeps,
  input: BusinessHoursLaneInput,
): Promise<AutomationReplyDispatch | undefined> {
  const config = deps.config();
  if (!config.enabled) return undefined;
  if (input.isGroup || input.agentMode !== 'autopilot' || input.hasInteractiveSelection) return undefined;
  if (input.automationDisposition === 'dispatched' || input.automationDisposition === 'unknown') {
    logEvent('info', 'business_hours_lane', {
      chat: hashChatId(input.chatId), outcome: 'skipped_automation_replied',
      disposition: input.automationDisposition,
    });
    return undefined;
  }
  const plan = planBusinessHours({
    config,
    nowMs: input.messageTimestamp,
    lastInboundAt: input.lastInboundAt,
  });
  if (plan.kind === 'none') return undefined;

  const text = deps.disclose ? deps.disclose(plan.text) : plan.text;
  const sourceId = `business-hours:${input.chatId}:${input.messageId}`;
  try {
    const result = plan.kind === 'greeting' && plan.buttons.length > 0
      ? await deps.sendInteractive({
          sourceKind: 'autopilot',
          sourceId,
          sourceRevision: 1,
          actionKind: 'interactive',
          chatId: input.chatId,
          text,
          interactive: {
            kind: 'buttons',
            body: text,
            buttons: plan.buttons.map((button) => ({ id: greetingWireId(button.id), title: button.title })),
          },
          replyToMessageId: input.messageId,
          policyRevision: deps.policyRevision(),
        })
      : await deps.sendText({
          sourceKind: 'autopilot',
          sourceId,
          sourceRevision: 1,
          actionKind: 'text',
          chatId: input.chatId,
          text,
          replyToMessageId: input.messageId,
          policyRevision: deps.policyRevision(),
        });
    const disposition = classifySendState(result.intent.state);
    logEvent('info', 'business_hours_lane', {
      chat: hashChatId(input.chatId), outcome: plan.kind, disposition, state: result.intent.state,
    });
    return { ruleId: 'business_hours', disposition, intentId: result.intent.id, state: result.intent.state };
  } catch (error) {
    if (error instanceof SendIntentConflictError) {
      // The ledger already holds this session's notice/greeting (owner text
      // edited since); the recorded intent owns delivery, so this is a
      // dedupe and the moderator still stands down.
      logEvent('info', 'business_hours_lane', {
        chat: hashChatId(input.chatId), outcome: plan.kind, disposition: 'dispatched', state: 'duplicate_intent',
      });
      return { ruleId: 'business_hours', disposition: 'dispatched', state: 'duplicate_intent' };
    }
    // Nothing provably reached the customer; report 'failed' so the
    // moderator answers the turn instead of the customer hearing silence.
    logEvent('warn', 'business_hours_lane_failed', {
      chat: hashChatId(input.chatId), outcome: plan.kind, error: describeError(error),
    });
    return { ruleId: 'business_hours', disposition: 'failed', state: 'send_error' };
  }
}

/** Structural ports the burst pipeline supplies; kept narrow so tests can stub them. */
export interface BusinessHoursBurstDeps {
  persona: () => { businessHours?: BusinessHoursConfig; disclosure?: DisclosurePolicy; name: string; language: string };
  personaConfigured: () => boolean;
  policyRevision: () => number;
  history: (chatId: string) => ChatMessage[];
  agentMode: (chatId: string) => AgentMode;
  sendText: (input: SendIntentInput) => Promise<SendResult>;
  sendInteractive: (input: SendIntentInput) => Promise<SendResult>;
}

/**
 * Burst-level wiring: derives the session anchor and disclosure from the
 * stored history, then runs the lane. WA-AUDIT-09 parity: before the
 * persona is saved the agent only drafts, so the lane must not send.
 */
export async function runBusinessHoursForBurst(
  deps: BusinessHoursBurstDeps,
  input: {
    chatId: string;
    messageId: string;
    messageTimestamp: number;
    burstMessageIds: readonly string[];
    hasInteractiveSelection: boolean;
    automationDisposition: AutomationTurnSignal['disposition'];
  },
): Promise<AutomationReplyDispatch | undefined> {
  const persona = deps.persona();
  if (!resolveBusinessHoursConfig(persona).enabled || !deps.personaConfigured()) return undefined;
  const burstIds = new Set(input.burstMessageIds);
  const history = deps.history(input.chatId);
  const lastInboundAt = history.findLast(
    (entry) => !entry.isFromMe && !burstIds.has(entry.id) && entry.timestamp < input.messageTimestamp,
  )?.timestamp;
  const firstReplyInChat = !history.some((entry) => entry.isFromMe);
  const disclosure = resolveDisclosurePolicy(persona.disclosure);
  return runBusinessHoursLane(
    {
      config: () => resolveBusinessHoursConfig(deps.persona()),
      sendText: deps.sendText,
      sendInteractive: deps.sendInteractive,
      policyRevision: deps.policyRevision,
      disclose: (text) => disclosure.mode === 'off' ||
        (disclosure.mode === 'first_message' && !firstReplyInChat)
        ? text
        : `${text}\n\n${disclosureText(disclosure, persona)}`,
    },
    {
      chatId: input.chatId,
      messageId: input.messageId,
      messageTimestamp: input.messageTimestamp,
      lastInboundAt,
      agentMode: deps.agentMode(input.chatId),
      isGroup: input.chatId.endsWith('@g.us'),
      hasInteractiveSelection: input.hasInteractiveSelection,
      automationDisposition: input.automationDisposition,
    },
  );
}
