import type { AgentDraft } from './types';

/**
 * #948: the operating limits in force, and what is left of them, as one read-only answer.
 *
 * Three separate mechanisms decide what this agent will send: the outbound budget, the
 * per-chat autopilot reply cap, and the budget policies. Each one already exists and each
 * one already computes its own numbers; nothing gathered them, so the owner could not see
 * what was actually governing today's traffic. This module is the gathering, and it owns the
 * "what is left" arithmetic so the panel never subtracts anything itself.
 *
 * Read-only by construction: it takes facts and returns a value. Nothing here can pause,
 * resume, reset or raise a limit.
 */

/** The subset of `OutboundGate.health()` this view reads. */
export interface SendsFacts {
  effectivePerMinute: number;
  effectivePerHour: number;
  effectivePerDay: number;
  usedMinute: number;
  usedHour: number;
  usedDay: number;
  paused: boolean;
  pauseReason?: string;
  heldCount: number;
}

/** The subset of `BudgetPolicyState` this view reads. */
export interface BudgetFacts {
  policy: { scopeType: string; scopeId: string; windowKind: string; limitMicroUsd: number };
  spentMicroUsd: number;
  remainingMicroUsd: number | null;
  status: string;
  resetsAt: number;
}

export interface OperatingLimitsInput {
  asOf: number;
  /** Null when the outbound gate is not wired in this runtime. */
  sends: SendsFacts | null;
  /** The resolved `AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT`; 0 or null means not configured. */
  cap: number | null;
  /** Pending drafts, read for the ones the autopilot cap is holding. */
  drafts: ReadonlyArray<Pick<AgentDraft, 'chatId' | 'hold' | 'expiresAt'>>;
  /** Null when this runtime cannot read budget standing at all; empty means there are no policies. */
  budgets: readonly BudgetFacts[] | null;
}

export interface SendLimits {
  perMinute: number;
  usedMinute: number;
  remainingMinute: number;
  perHour: number;
  usedHour: number;
  remainingHour: number;
  perDay: number;
  usedDay: number;
  remainingDay: number;
  paused: boolean;
  pauseReason: string | undefined;
  heldCount: number;
}

export interface ChatAtCap {
  chatId: string;
  /** Null when the ledger could not verify the count for that chat. */
  used: number | null;
  cap: number;
  expiresAt: number | undefined;
}

export interface BudgetLimit {
  scopeType: string;
  scopeId: string;
  windowKind: string;
  limitMicroUsd: number;
  spentMicroUsd: number;
  remainingMicroUsd: number | null;
  status: string;
  resetsAt: number;
}

export interface OperatingLimits {
  asOf: number;
  sends: SendLimits | null;
  autopilotReplyCap: { cap: number | null; chatsAtCap: ChatAtCap[] };
  budgets: BudgetLimit[] | null;
}

/** What is left in a window: never negative, so an overshoot reads as nothing left. */
function remaining(limit: number, used: number): number {
  if (!Number.isFinite(limit) || !Number.isFinite(used)) return 0;
  return Math.max(0, limit - used);
}

export function buildOperatingLimits(input: OperatingLimitsInput): OperatingLimits {
  const chatsAtCap: ChatAtCap[] = [];
  let capFromDrafts = 0;
  for (const draft of input.drafts) {
    if (draft.hold?.kind !== 'reply_cap') continue;
    capFromDrafts = Math.max(capFromDrafts, draft.hold.cap);
    chatsAtCap.push({
      chatId: draft.chatId,
      used: draft.hold.used,
      cap: draft.hold.cap,
      expiresAt: draft.expiresAt,
    });
  }

  // A configured cap of 0 means "not configured"; when a draft was held anyway, the number
  // that actually held it is the truthful one to show.
  const configured = input.cap !== null && Number.isFinite(input.cap) ? input.cap : 0;
  const cap = configured > 0 ? configured : capFromDrafts > 0 ? capFromDrafts : null;

  return {
    asOf: input.asOf,
    sends: input.sends === null ? null : {
      perMinute: input.sends.effectivePerMinute,
      usedMinute: input.sends.usedMinute,
      remainingMinute: remaining(input.sends.effectivePerMinute, input.sends.usedMinute),
      perHour: input.sends.effectivePerHour,
      usedHour: input.sends.usedHour,
      remainingHour: remaining(input.sends.effectivePerHour, input.sends.usedHour),
      perDay: input.sends.effectivePerDay,
      usedDay: input.sends.usedDay,
      remainingDay: remaining(input.sends.effectivePerDay, input.sends.usedDay),
      paused: input.sends.paused,
      pauseReason: input.sends.pauseReason,
      heldCount: input.sends.heldCount,
    },
    autopilotReplyCap: { cap, chatsAtCap },
    budgets: input.budgets === null ? null : input.budgets.map((state) => ({
      scopeType: state.policy.scopeType,
      scopeId: state.policy.scopeId,
      windowKind: state.policy.windowKind,
      limitMicroUsd: state.policy.limitMicroUsd,
      spentMicroUsd: state.spentMicroUsd,
      remainingMicroUsd: state.remainingMicroUsd,
      status: state.status,
      resetsAt: state.resetsAt,
    })),
  };
}
