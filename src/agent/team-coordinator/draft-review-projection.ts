import { scrubCredentials } from '../../domain/credential-scrubber';
import { isRecord } from '../../domain/sqlite-values';
import { isEpochMillis, isTeamCoordinatorId } from './contracts';
import type { AssigneeReason, ObjectiveDraft, TrustedObjectiveDraftContext } from './planner';

const ASSIGNEE_REASONS: readonly AssigneeReason[] = [
  'assigned', 'model_unresolved', 'no_consented_members', 'consent_revoked',
  'consent_unverified', 'identity_changed', 'provider_unavailable', 'owner_unassigned',
];

/** Supply the admitted owner, project, people and structured deadline facts, never the candidate's own claims. */
export interface TrustedDraftReviewContext extends Pick<TrustedObjectiveDraftContext, 'principal' | 'project'> {
  readonly allowedPersonIds: readonly string[];
  readonly desiredDueAt: number | null;
  readonly deadlineNotRequired: boolean;
}

export type DraftReviewProjection = Omit<ObjectiveDraft, 'questions' | 'provenance'> & {
  provenance: Pick<ObjectiveDraft['provenance'], 'skillVersion' | 'templateHash' | 'outputHash'>;
};

type DraftTask = ObjectiveDraft['tasks'][number];
type Dependency = ObjectiveDraft['dependencies'][number];
// The planner admits at most 20,000 bytes of model output; the review also carries scope and task status.
const MAX_REVIEW_BYTES = 24_000;
const HASH = /^[0-9a-f]{64}$/;
const ADDITIONAL_CREDENTIAL = /(?:\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----)/;
const TASK_KEY = /^[a-z][a-z0-9_-]{0,31}$/;
const ROOT_FIELDS = [
  'state', 'activation', 'narrativeAuthority', 'workspaceId', 'projectId', 'proposedBy', 'zone', 'desiredDueAt',
  'objective', 'tasks', 'dependencies', 'questions', 'provenance',
];

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// The planner already trims validated proposals. Reject any noncanonical text instead of altering review bytes.
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && scrubCredentials(value) === value && !ADDITIONAL_CREDENTIAL.test(value);
}

function textList(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > limit) return undefined;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!text(entry, 400) || seen.has(entry)) return undefined;
    seen.add(entry);
  }
  return [...seen];
}

function zoneMatches(zone: unknown, expected: string): zone is string {
  if (zone !== expected || !text(zone, 100) || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)) return false;
  try { return Boolean(Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone); }
  catch { return false; }
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && HASH.test(value);
}

function provenance(value: unknown): DraftReviewProjection['provenance'] | undefined {
  if (!exactKeys(value, ['modelId', 'skillVersion', 'templateHash', 'outputHash', 'attempts', 'elapsedMs'])
    || !text(value.modelId, 200) || typeof value.skillVersion !== 'number' || !Number.isSafeInteger(value.skillVersion)
    || value.skillVersion < 1 || !hash(value.templateHash) || !hash(value.outputHash)
    || (value.attempts !== 1 && value.attempts !== 2) || typeof value.elapsedMs !== 'number'
    || !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0) return undefined;
  // Hashes identify the original template/model output. They are not digests of this projected artifact.
  return { skillVersion: value.skillVersion, templateHash: value.templateHash, outputHash: value.outputHash };
}

function task(
  value: unknown,
  people: ReadonlySet<string>,
  date: Pick<TrustedDraftReviewContext, 'desiredDueAt' | 'deadlineNotRequired'>,
): DraftTask | undefined {
  // Pre-slice-11 artifacts carry no assigneeReason; derive it so stored
  // reviews keep replaying instead of being invalidated by the new field.
  const legacy = isRecord(value) && !Object.hasOwn(value, 'assigneeReason');
  if (!exactKeys(value, legacy
    ? ['key', 'title', 'assigneeId', 'suggestedCriteria', 'dueAt', 'deadlineSource', 'unresolved']
    : ['key', 'title', 'assigneeId', 'assigneeReason', 'suggestedCriteria', 'dueAt', 'deadlineSource', 'unresolved'])
    || typeof value.key !== 'string' || !TASK_KEY.test(value.key) || !text(value.title, 220)) return undefined;
  const { key, title, assigneeId, dueAt, deadlineSource } = value;
  if (assigneeId !== null && (!isTeamCoordinatorId(assigneeId) || !people.has(assigneeId))) return undefined;
  const assigneeReason: AssigneeReason | undefined = legacy
    ? (assigneeId !== null ? 'assigned' : people.size === 0 ? 'no_consented_members' : 'model_unresolved')
    : ASSIGNEE_REASONS.find(reason => reason === value.assigneeReason);
  if (!assigneeReason || (assigneeReason === 'assigned') !== (assigneeId !== null)) return undefined;
  if (deadlineSource === 'owner_confirmed') {
    if (!isEpochMillis(dueAt) || dueAt !== date.desiredDueAt) return undefined;
  } else if (dueAt !== null || (deadlineSource !== 'unresolved'
    && (deadlineSource !== 'owner_no_deadline' || !date.deadlineNotRequired))) return undefined;
  const suggestedCriteria = textList(value.suggestedCriteria, 10);
  if (!suggestedCriteria) return undefined;
  const unresolved: DraftTask['unresolved'] = [];
  if (assigneeId === null) unresolved.push('assignee');
  if (deadlineSource === 'unresolved') unresolved.push('due_date');
  unresolved.push('criteria');
  const claimedUnresolved = value.unresolved;
  if (!Array.isArray(claimedUnresolved) || claimedUnresolved.length !== unresolved.length
    || !unresolved.every((label, index) => claimedUnresolved[index] === label)) return undefined;
  return { key, title, assigneeId, assigneeReason, dueAt, deadlineSource, unresolved, suggestedCriteria };
}

function dependencies(value: unknown, keys: ReadonlySet<string>): Dependency[] | undefined {
  if (!Array.isArray(value) || value.length > 20) return undefined;
  const edges: Dependency[] = [];
  const outgoing = new Map<string, string[]>();
  function extendsPath(node: string, destination: string, visited: Set<string>): boolean {
    if (node === destination) return true;
    if (visited.has(node)) return false;
    visited.add(node);
    return (outgoing.get(node) ?? []).some(next => extendsPath(next, destination, visited));
  }
  for (const edge of value) {
    if (!exactKeys(edge, ['prerequisite', 'dependent'])) return undefined;
    const { prerequisite, dependent } = edge;
    if (typeof prerequisite !== 'string' || typeof dependent !== 'string' || !keys.has(prerequisite) || !keys.has(dependent)) {
      return undefined;
    }
    const neighbors = outgoing.get(prerequisite) ?? [];
    if (neighbors.includes(dependent) || extendsPath(dependent, prerequisite, new Set())) return undefined;
    outgoing.set(prerequisite, [...neighbors, dependent]);
    edges.push({ prerequisite, dependent });
  }
  return edges;
}

/**
 * Pure owner-review projection. It does not authenticate the caller, approve prose, or persist an artifact.
 * Text remains unconfirmed model output; known credential checks are not a guarantee of safe disclosure.
 */
export function projectDraftForReview(context: TrustedDraftReviewContext, candidate: unknown): DraftReviewProjection | undefined {
  const { principal, project, allowedPersonIds, desiredDueAt, deadlineNotRequired } = context;
  if (principal.role !== 'owner' || ![principal.id, principal.workspaceId, project.id].every(isTeamCoordinatorId)
    || project.workspaceId !== principal.workspaceId || !Array.isArray(allowedPersonIds) || allowedPersonIds.length > 30
    || typeof deadlineNotRequired !== 'boolean'
    || (desiredDueAt !== null && (!isEpochMillis(desiredDueAt) || deadlineNotRequired))) return undefined;
  const people = new Set(allowedPersonIds);
  if (people.size !== allowedPersonIds.length || ![...people].every(isTeamCoordinatorId)
    || !exactKeys(candidate, ROOT_FIELDS)) return undefined;

  const { state, activation, narrativeAuthority, workspaceId, projectId, proposedBy, zone, objective } = candidate;
  if (state !== 'draft' || activation !== 'approval_required' || narrativeAuthority !== 'unconfirmed_model_proposal'
    || workspaceId !== principal.workspaceId || projectId !== project.id || proposedBy !== principal.id
    || !zoneMatches(zone, project.zone) || candidate.desiredDueAt !== desiredDueAt || !text(objective, 500)
    || !textList(candidate.questions, 5) || !Array.isArray(candidate.tasks)
    || candidate.tasks.length < 1 || candidate.tasks.length > 10) return undefined;
  const source = provenance(candidate.provenance);
  if (!source) return undefined;

  const tasks: DraftTask[] = [];
  const keys = new Set<string>();
  for (const entry of candidate.tasks) {
    const item = task(entry, people, context);
    if (!item || keys.has(item.key)) return undefined;
    keys.add(item.key);
    tasks.push(item);
  }
  const edges = dependencies(candidate.dependencies, keys);
  if (!edges) return undefined;
  const review = {
    state, activation, narrativeAuthority, workspaceId, projectId, proposedBy, zone, desiredDueAt, objective,
    tasks, dependencies: edges, provenance: source,
  } satisfies DraftReviewProjection;
  return Buffer.byteLength(JSON.stringify(review), 'utf8') <= MAX_REVIEW_BYTES ? review : undefined;
}
