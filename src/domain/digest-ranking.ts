/**
 * #307: the order of the CEO's digest. Today it is the order the rows came back in, so a stuck task on
 * this week's launch can be cut at five lines while a routine item is shown. This ranks the open work
 * first by what it needs from the CEO, then by deadline risk, then by how long it has been sitting.
 *
 * It ranks work, never people, and it is a pure function of the rows and the clock.
 */

export type DigestReason = 'decision_needed' | 'overdue' | 'due_soon' | 'waiting';

/** The facts this ranking needs from a follow-up thread. */
export interface RankableTask {
  state: string;
  /** The time agreed with the employee, which is the deadline the system actually has. */
  etaAt: number | null;
  updatedAt: number;
  lastEmployeeReplyAt?: number | null;
  /**
   * #307: the rank of the CEO priority this task serves, 1 being the most important. Absent or null
   * means the task is untagged, which puts it after the tagged ones inside its band.
   */
  priorityRank?: number | null;
}

export interface RankedTask<T> {
  task: T;
  reason: DigestReason;
  /** What the sort used, so a line can say why it is where it is. */
  order: { band: number; priority: number; eta: number; updatedAt: number };
}

const BAND: Record<DigestReason, number> = { decision_needed: 0, overdue: 1, due_soon: 2, waiting: 3 };
const DEFAULT_DUE_SOON_MS = 24 * 60 * 60 * 1000;
/** States that are waiting on the CEO rather than on the employee. */
const DECISION_STATES = new Set(['escalated', 'blocked', 'sick_snoozed', 'awaiting_verification']);

/** Which band a task falls in, from its state and the time it was promised for. */
export function digestReason(task: RankableTask, now: number, dueSoonMs = DEFAULT_DUE_SOON_MS): DigestReason {
  if (DECISION_STATES.has(task.state)) return 'decision_needed';
  if (task.etaAt !== null) {
    if (task.etaAt < now) return 'overdue';
    if (task.etaAt - now <= dueSoonMs) return 'due_soon';
  }
  return 'waiting';
}

/**
 * The open work in the order the digest should show it: what needs the CEO first, then what is late,
 * then what is nearly late, then the rest - and inside a band the owner's priority first (untagged work
 * after it), then the nearest promised time, then the task that has been untouched longest. The sort is stable, so equal rows keep the order they arrived in.
 */
export function rankDigestItems<T extends RankableTask>(
  tasks: readonly T[],
  options: { now: number; dueSoonMs?: number }
): RankedTask<T>[] {
  const dueSoonMs = options.dueSoonMs ?? DEFAULT_DUE_SOON_MS;
  return tasks
    .map((task) => {
      const reason = digestReason(task, options.now, dueSoonMs);
      return {
        task,
        reason,
        order: {
          band: BAND[reason],
          // #307: inside a band the owner's priority decides, and untagged work comes after it.
          priority: task.priorityRank ?? Number.MAX_SAFE_INTEGER,
          eta: task.etaAt ?? Number.MAX_SAFE_INTEGER,
          updatedAt: task.updatedAt,
        },
      };
    })
    .toSorted((left, right) =>
      left.order.band - right.order.band ||
      left.order.priority - right.order.priority ||
      left.order.eta - right.order.eta ||
      left.order.updatedAt - right.order.updatedAt);
}
