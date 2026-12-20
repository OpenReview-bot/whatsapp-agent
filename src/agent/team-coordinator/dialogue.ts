/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { scrubCredentials } from '../../domain/credential-scrubber';
import { isEpochMillis, isTeamCoordinatorId, type TaskScope, type TaskState } from './contracts';
import { parseDialogueInterpretation, type ProgressPatch } from './dialogue-interpretation';
import type { TeamInboundRoute } from './routing';

type TeamRoute = Extract<TeamInboundRoute, { kind: 'team' }>;
type TaskAndMember = TaskScope & { taskId: string; memberId: string };
type Binding = TaskAndMember & {
  episodeId: string;
  ownerId: string;
  taskRevision: number;
  enrollmentRevision: number;
  policyRevision: number;
  grantRevision: number;
};

/** Current host-assembled routing, task and grant snapshots. Never model/participant fields. */
export interface DialogueAuthority {
  route: TeamInboundRoute;
  episodeId: string;
  ownerId: string;
  taskState: TaskState;
  policyRevision: number;
  grantRevision: number;
  authorized: unknown;
  approvedInstructionIds: readonly string[];
}

export interface DialogueSource { sourceId: string; observedAt: number }
export interface ApprovedGuidance extends TaskAndMember {
  instructionId: string;
  approvedBy: string;
  revision: number;
  policyRevision: number;
  grantRevision: number;
  expiresAt: number;
  text: string;
}
/** Reads from the existing approved owner brief only; no fallback memory retrieval. */
export type ApprovedGuidanceReader = (instructionId: string, scope: Readonly<TaskAndMember>) => ApprovedGuidance | undefined;
const FOLLOW_UP_FIELDS = ['remaining', 'eta', 'blocker'] as const;
type FollowUpField = typeof FOLLOW_UP_FIELDS[number];
type Facts = { [K in keyof ProgressPatch]?: DialogueSource & { value: NonNullable<ProgressPatch[K]> | Extract<ProgressPatch[K], null> } };
export interface DialogueState {
  readonly binding: Readonly<Binding>;
  readonly limit: number;
  readonly turns: number;
  readonly seen: readonly string[];
  readonly lastObservedAt: number | null;
  /** Source-attributed participant reports, not verified evidence or task completion. */
  readonly facts: Readonly<Facts>;
  readonly asked: readonly FollowUpField[];
  readonly evidenceRequested: boolean;
  readonly escalated: boolean;
}
export type DialogueProposal =
  | { kind: 'ask'; field: FollowUpField }
  | { kind: 'draft_guidance'; instructionId: string; revision: number; text: string }
  | { kind: 'owner_review'; reason: 'guidance_not_approved' }
  | { kind: 'escalate'; reason: 'turn_budget' }
  | { kind: 'wait' | 'unresolved' | 'request_evidence' };
export interface DialogueResult { state: DialogueState; proposal: DialogueProposal }

const MAX_TURNS = 6;
const revision = (n: number) => Number.isSafeInteger(n) && n >= 0;
const sameScope = (a: TaskAndMember, b: TaskAndMember) => a.workspaceId === b.workspaceId && a.projectId === b.projectId
  && a.objectiveId === b.objectiveId && a.taskId === b.taskId && a.memberId === b.memberId;

function scope(route: TeamRoute): TaskAndMember {
  const { workspaceId, projectId, objectiveId, taskId, memberId } = route;
  return { workspaceId, projectId, objectiveId, taskId, memberId };
}

function binding(authority: DialogueAuthority): Binding | undefined {
  const { route, episodeId, ownerId, taskState, policyRevision, grantRevision } = authority;
  if (route.kind !== 'team' || authority.authorized !== true
    || (taskState !== 'assigned' && taskState !== 'in_progress' && taskState !== 'submitted')
    || ![episodeId, ownerId, ...Object.values(scope(route))].every(isTeamCoordinatorId)
    || ![route.taskRevision, route.enrollmentRevision, policyRevision, grantRevision].every(revision)) return undefined;
  return { ...scope(route), episodeId, ownerId, taskRevision: route.taskRevision,
    enrollmentRevision: route.enrollmentRevision, policyRevision, grantRevision };
}

function current(a: Binding, b: Binding): boolean {
  return sameScope(a, b) && a.episodeId === b.episodeId && a.ownerId === b.ownerId && a.taskRevision === b.taskRevision
    && a.enrollmentRevision === b.enrollmentRevision && a.policyRevision === b.policyRevision && a.grantRevision === b.grantRevision;
}

export function startDialogue(authority: DialogueAuthority, limit = MAX_TURNS): DialogueState {
  const bound = binding(authority);
  if (!bound || !Number.isInteger(limit) || limit < 1 || limit > MAX_TURNS) throw new Error('Invalid dialogue authority or budget');
  return { binding: Object.freeze(bound), limit, turns: 0, seen: [], lastObservedAt: null, facts: {},
    asked: [], evidenceRequested: false, escalated: false };
}

function fact<T>(previous: (DialogueSource & { value: T }) | undefined, value: T | undefined, source: DialogueSource) {
  return value === undefined || previous?.value === value || (previous && source.observedAt <= previous.observedAt)
    ? previous : { value, sourceId: source.sourceId, observedAt: source.observedAt };
}

function updateFacts(facts: Readonly<Facts>, input: ProgressPatch, source: DialogueSource): Facts {
  const remaining = fact(facts.remaining, input.remaining, source);
  const eta = fact(facts.eta, input.eta, source);
  const blocker = fact(facts.blocker, input.blocker, source);
  const completed = fact(facts.completed, input.completed, source);
  const nextStep = fact(facts.nextStep, input.nextStep, source);
  return { ...(remaining ? { remaining } : {}), ...(eta ? { eta } : {}), ...(blocker ? { blocker } : {}),
    ...(completed ? { completed } : {}), ...(nextStep ? { nextStep } : {}) };
}

function guide(authority: DialogueAuthority, bound: Binding, instructionId: string, now: number,
  read: ApprovedGuidanceReader): DialogueProposal {
  const unavailable = { kind: 'owner_review', reason: 'guidance_not_approved' } as const;
  if (!Array.isArray(authority.approvedInstructionIds) || authority.approvedInstructionIds.length > 100
    || !authority.approvedInstructionIds.every(isTeamCoordinatorId)
    || !authority.approvedInstructionIds.includes(instructionId) || authority.route.kind !== 'team') return unavailable;
  let found: ApprovedGuidance | undefined;
  try { found = read(instructionId, Object.freeze(scope(authority.route))); }
  catch { return unavailable; }
  if (!found || found.instructionId !== instructionId || !sameScope(bound, found) || found.approvedBy !== bound.ownerId
    || found.policyRevision !== bound.policyRevision || found.grantRevision !== bound.grantRevision
    || !revision(found.revision) || !isEpochMillis(found.expiresAt) || found.expiresAt <= now
    || typeof found.text !== 'string' || !found.text.trim() || found.text.length > 4096
    || scrubCredentials(found.text) !== found.text) return unavailable;
  return { kind: 'draft_guidance', instructionId, revision: found.revision, text: found.text };
}

/** Proposes next dialogue action only. It cannot change a task, schedule, send, or record completion. */
export function advanceDialogue(state: DialogueState, authority: DialogueAuthority, source: DialogueSource,
  raw: unknown, now: number, read: ApprovedGuidanceReader): DialogueResult {
  const latest = binding(authority);
  if (!latest || !current(state.binding, latest) || !isEpochMillis(now)
    || !isEpochMillis(source.observedAt) || source.observedAt > now
    || typeof source.sourceId !== 'string' || !source.sourceId.trim() || source.sourceId.length > 512) {
    return { state, proposal: { kind: 'unresolved' } };
  }
  if (state.escalated || state.seen.includes(source.sourceId)
    || (state.lastObservedAt !== null && source.observedAt < state.lastObservedAt)) return { state, proposal: { kind: 'wait' } };
  const parsed = parseDialogueInterpretation(raw, source.observedAt);
  if (!parsed || parsed.kind === 'ambiguous') return { state, proposal: { kind: 'unresolved' } };
  if (state.turns >= state.limit) {
    return { state: { ...state, escalated: true }, proposal: { kind: 'escalate', reason: 'turn_budget' } };
  }

  const next = { ...state, turns: state.turns + 1, seen: [...state.seen, source.sourceId], lastObservedAt: source.observedAt };
  if (parsed.kind === 'guidance') return { state: next, proposal: guide(authority, latest, parsed.instructionId, now, read) };
  if (parsed.kind === 'reported_done') return state.evidenceRequested
    ? { state: next, proposal: { kind: 'wait' } }
    : { state: { ...next, evidenceRequested: true }, proposal: { kind: 'request_evidence' } };
  if (parsed.kind !== 'progress') return { state, proposal: { kind: 'unresolved' } };

  const facts = updateFacts(state.facts, parsed, source);
  const field = FOLLOW_UP_FIELDS.find(item => facts[item] === undefined && !state.asked.includes(item));
  if (!field) return { state: { ...next, facts }, proposal: { kind: 'wait' } };
  return { state: { ...next, facts, asked: [...state.asked, field] }, proposal: { kind: 'ask', field } };
}
