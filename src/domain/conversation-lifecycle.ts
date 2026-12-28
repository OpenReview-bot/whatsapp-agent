import { CONVERSATION_STATUSES, type ConversationStatus, type DurationAggregate } from './types';

/**
 * #419: pure conversation-lifecycle rules shared by the store, API, MCP and UI contracts.
 *
 * Status is orthogonal to agentMode (autopilot/copilot/human): a pending conversation can
 * still be answered by autopilot, and resolving a conversation never changes its mode.
 *
 * Transition matrix (same-status writes are idempotent no-ops):
 *   open     -> pending | resolved
 *   pending  -> open | resolved
 *   resolved -> open        (manual reopen, or guarded reopen on inbound)
 * A resolved conversation must reopen to open before it can be parked as pending again.
 */
const TRANSITIONS: Readonly<Record<ConversationStatus, readonly ConversationStatus[]>> = {
  open: ['pending', 'resolved'],
  pending: ['open', 'resolved'],
  resolved: ['open'],
};

export function parseConversationStatus(value: unknown): ConversationStatus | undefined {
  return CONVERSATION_STATUSES.find((status) => status === value);
}

export function canTransitionConversation(from: ConversationStatus, to: ConversationStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export function allowedConversationTransitions(from: ConversationStatus): readonly ConversationStatus[] {
  return TRANSITIONS[from];
}

/** The reserved assignee for the workspace owner. */
export const OWNER_ASSIGNEE = 'owner';

/**
 * Roster member ids are team-coordinator UUIDs (isTeamCoordinatorId in
 * src/agent/team-coordinator/contracts.ts) or executive roster phone ids (`member_<digits>`);
 * the same shape is accepted here so an assignment always names the owner or a roster member.
 */
const ROSTER_MEMBER_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|member_\d{6,20})$/;

export function isValidAssignee(value: unknown): value is string {
  return value === OWNER_ASSIGNEE || (typeof value === 'string' && ROSTER_MEMBER_ID_RE.test(value));
}

/** A conversation needs attention while it is open or pending (not resolved). */
export function conversationNeedsAttention(status: ConversationStatus | undefined): boolean {
  return status === undefined || status === 'open' || status === 'pending';
}

/** Attention ordering for merges: open outranks pending, which outranks resolved. */
const ATTENTION_RANK: Readonly<Record<ConversationStatus, number>> = { open: 2, pending: 1, resolved: 0 };

export function mostAttentiveStatus(a: ConversationStatus, b: ConversationStatus): ConversationStatus {
  return ATTENTION_RANK[a] >= ATTENTION_RANK[b] ? a : b;
}

export function aggregateDurations(durationsMs: readonly number[]): DurationAggregate {
  const valid = durationsMs.filter((d) => Number.isFinite(d) && d >= 0).toSorted((x, y) => x - y);
  if (valid.length === 0) return { count: 0 };
  const sum = valid.reduce((acc, d) => acc + d, 0);
  const mid = Math.floor(valid.length / 2);
  const median = valid.length % 2 === 1 ? (valid[mid] ?? 0) : ((valid[mid - 1] ?? 0) + (valid[mid] ?? 0)) / 2;
  return { count: valid.length, averageMs: Math.round(sum / valid.length), medianMs: Math.round(median) };
}
