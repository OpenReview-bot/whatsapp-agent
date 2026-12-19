export type ConcurrencyPolicy = 'coalesce_if_active' | 'skip_if_active' | 'allow_parallel';
export type CatchUpPolicy = 'skip_missed' | 'run_once';
export type ActivityGatePolicy = 'always' | 'require_new_activity';

export interface RoutinePolicyConfig {
  concurrencyPolicy: ConcurrencyPolicy;
  catchUpPolicy: CatchUpPolicy;
  activityGatePolicy: ActivityGatePolicy;
}

export interface RoutineTickInput {
  isActiveRun: boolean;
  missedTicks: number;
  lastActivityAt: number;
  lastRunAt: number;
}

export interface RoutineTickDecision {
  shouldRun: boolean;
  coalesce: boolean;
  reason:
    | 'admitted'
    | 'coalesced_active_run'
    | 'skipped_active_run'
    | 'skipped_missed_ticks'
    | 'skipped_no_new_activity';
}

export const DEFAULT_ROUTINE_POLICY: Readonly<RoutinePolicyConfig> = Object.freeze({
  concurrencyPolicy: 'coalesce_if_active',
  catchUpPolicy: 'skip_missed',
  activityGatePolicy: 'require_new_activity',
});

/**
 * Deterministic gate for recurring agent routines (follow-ups, reflections,
 * proactive sweeps). Prevents restart storms, duplicate concurrent runs, and
 * wasted tokens on idle chats.
 */
export function evaluateRoutineTick(
  policy: RoutinePolicyConfig,
  tick: RoutineTickInput,
): RoutineTickDecision {
  if (tick.missedTicks > 1 && policy.catchUpPolicy === 'skip_missed') {
    return { shouldRun: false, coalesce: false, reason: 'skipped_missed_ticks' };
  }

  if (tick.isActiveRun) {
    if (policy.concurrencyPolicy === 'coalesce_if_active') {
      return { shouldRun: false, coalesce: true, reason: 'coalesced_active_run' };
    }
    if (policy.concurrencyPolicy === 'skip_if_active') {
      return { shouldRun: false, coalesce: false, reason: 'skipped_active_run' };
    }
  }

  if (policy.activityGatePolicy === 'require_new_activity' && tick.lastActivityAt <= tick.lastRunAt) {
    return { shouldRun: false, coalesce: false, reason: 'skipped_no_new_activity' };
  }

  return { shouldRun: true, coalesce: false, reason: 'admitted' };
}
