import { isInsideWorkingHours, zonedSlot } from './zoned-time';

/**
 * #902: pure auto-assignment strategy rules for roster handoffs.
 *
 * Assignment routes notification ownership only; it never creates logins or
 * support-agent seats. `manual` stays the default so existing installs see
 * zero behavioral change until an operator opts in.
 */
export const ASSIGNMENT_STRATEGIES = ['manual', 'round_robin', 'load_balanced', 'pick_next'] as const;
export type AssignmentStrategy = (typeof ASSIGNMENT_STRATEGIES)[number];

export const DEFAULT_ASSIGNMENT_STRATEGY: AssignmentStrategy = 'manual';

export interface RosterAssignmentCandidate {
  readonly id: string;
  readonly workStartHour: number;
  readonly workEndHour: number;
  readonly active: boolean;
  readonly optedOut: boolean;
}

export interface BlindQueueItem {
  readonly ticketId: string;
  readonly position: number;
  readonly status: 'open' | 'pending';
  readonly waitingSince: number;
  readonly waitingMs: number;
  readonly isGroup: boolean;
}

export function parseAssignmentStrategy(value: unknown): AssignmentStrategy | undefined {
  return ASSIGNMENT_STRATEGIES.find((strategy) => strategy === value);
}

/** True when a roster member is active, not opted out, and inside their working hours in `timeZone`. */
export function isCandidateAvailable(
  candidate: RosterAssignmentCandidate,
  nowMs: number,
  timeZone: string | null | undefined,
): boolean {
  if (!candidate.active || candidate.optedOut) return false;
  const slot = zonedSlot(nowMs, timeZone);
  return isInsideWorkingHours(slot.hour, candidate.workStartHour, candidate.workEndHour);
}

export function filterAvailableCandidates<T extends RosterAssignmentCandidate>(
  candidates: readonly T[],
  nowMs: number,
  timeZone: string | null | undefined,
): T[] {
  return candidates.filter((candidate) => isCandidateAvailable(candidate, nowMs, timeZone));
}

function compareNullableTimestamp(a: number | null | undefined, b: number | null | undefined): number {
  const normA = a === null || a === undefined ? -1 : a;
  const normB = b === null || b === undefined ? -1 : b;
  return normA - normB;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Selects the candidate with the oldest `lastAssignedAt` (never-assigned first).
 * Ties break deterministically by member id ascending.
 */
export function pickRoundRobinCandidate<T extends RosterAssignmentCandidate>(
  available: readonly T[],
  lastAssignedByMember: ReadonlyMap<string, number | null>,
): T | undefined {
  if (available.length === 0) return undefined;
  return available.toSorted((a, b) => {
    const byTime = compareNullableTimestamp(lastAssignedByMember.get(a.id), lastAssignedByMember.get(b.id));
    if (byTime !== 0) return byTime;
    return compareIds(a.id, b.id);
  })[0];
}

/**
 * Selects the candidate with the fewest open/pending assigned conversations.
 * Ties break by oldest `lastAssignedAt`, then member id ascending.
 */
export function pickLoadBalancedCandidate<T extends RosterAssignmentCandidate>(
  available: readonly T[],
  openCountsByMember: ReadonlyMap<string, number>,
  lastAssignedByMember: ReadonlyMap<string, number | null>,
): T | undefined {
  if (available.length === 0) return undefined;
  return available.toSorted((a, b) => {
    const countA = openCountsByMember.get(a.id) ?? 0;
    const countB = openCountsByMember.get(b.id) ?? 0;
    if (countA !== countB) return countA - countB;
    const byTime = compareNullableTimestamp(lastAssignedByMember.get(a.id), lastAssignedByMember.get(b.id));
    if (byTime !== 0) return byTime;
    return compareIds(a.id, b.id);
  })[0];
}
