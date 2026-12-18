import type { CeoFollowUpThread } from './ceo-settings';

/**
 * #289: a nudge that has come due is a plan item, not a timer. This decides one disposition from the
 * thread and what happened in the conversation since the scan, with no model call, so the same input
 * always gives the same answer and every decision can be recorded and explained.
 */
export type NudgeDisposition =
  | { kind: 'send'; reason: string }
  | { kind: 'wait'; until: number; reason: string }
  | { kind: 'revise'; reason: string; blocker: string }
  | { kind: 'withdraw'; reason: string };

export interface NudgeDueInput {
  thread: Pick<CeoFollowUpThread, 'status' | 'state' | 'blockerReason' | 'etaAt' | 'updatedAt' | 'snoozedUntil' | 'taskSummary'>;
  /** The thread's `updatedAt` when the scan read it; a different value now means the plan is stale. */
  scanRevision: number;
  now: number;
  /** The employee's own messages on this chat, newest last. */
  recentEmployeeMessages: ReadonlyArray<{ at: number; text: string }>;
  /** The CEO's messages to this employee, newest last. */
  recentCeoMessages: ReadonlyArray<{ at: number }>;
  /** A nudge is premature while the employee or the CEO wrote within this window. */
  quietWindowMs: number;
}

const newest = (messages: ReadonlyArray<{ at: number }>): number =>
  messages.reduce((latest, message) => Math.max(latest, message.at), 0);

export function decideDueNudge(input: NudgeDueInput): NudgeDisposition {
  const { thread, now } = input;

  // The thread moved after the scan: the task may be done, reassigned or replaced, so nothing goes out.
  if (thread.status !== 'active' || thread.state === 'completed') {
    return { kind: 'withdraw', reason: 'the task is no longer active' };
  }
  // #305: the employee says it is done and the verifier has it. Asking them where it is would be wrong.
  if (thread.state === 'awaiting_verification') {
    return { kind: 'withdraw', reason: 'the claim is waiting for verification' };
  }
  if (thread.updatedAt !== input.scanRevision) {
    return { kind: 'withdraw', reason: 'the thread changed after the scan' };
  }

  // Someone just wrote: the conversation is live, so the nudge waits instead of interrupting.
  const lastActivity = Math.max(newest(input.recentEmployeeMessages), newest(input.recentCeoMessages));
  if (lastActivity > 0 && now - lastActivity < input.quietWindowMs) {
    return { kind: 'wait', until: lastActivity + input.quietWindowMs, reason: 'the conversation is active right now' };
  }

  // An agreed time that has not arrived yet is not late, whatever the nudge interval says.
  if (thread.etaAt !== null && now < thread.etaAt) {
    return { kind: 'wait', until: thread.etaAt + 30 * 60_000, reason: 'the agreed time has not passed' };
  }

  // The employee already told us what is in the way: the nudge has to reflect it, not ignore it.
  if (thread.state === 'blocked' && thread.blockerReason) {
    return { kind: 'revise', reason: 'the employee reported a blocker', blocker: thread.blockerReason };
  }

  return { kind: 'send', reason: 'nothing new since the scan' };
}
