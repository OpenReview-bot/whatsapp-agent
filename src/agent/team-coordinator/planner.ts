import { createHash } from 'node:crypto';
import { DraftUnavailableError, type DraftModelRequest, type DraftModelResponse, type ObjectiveDraftModel } from '../../ai/providers/draft';
import { scrubCredentials } from '../../domain/credential-scrubber';
import { isRecord } from '../../domain/sqlite-values';
import { logEvent } from '../../observability/safe-log';
import { isEpochMillis, isTeamCoordinatorId } from './contracts';
import { objectiveDecompositionSkill } from './skills/objective-decomposition';

interface AllowedPerson { id: string; displayName: string }

export interface TrustedObjectiveDraftContext {
  principal: { role: string; id: string; workspaceId: string };
  project: { id: string; workspaceId: string; zone: string };
  allowedPeople: readonly AllowedPerson[];
}

interface DraftInput {
  brief: string;
  desiredDueAt: number | null;
  deadlineNotRequired: boolean;
  allowedPeople: AllowedPerson[];
}

export interface PreparedDraftReviewContext {
  readonly principal: Readonly<TrustedObjectiveDraftContext['principal']>;
  readonly project: Readonly<TrustedObjectiveDraftContext['project']>;
  readonly allowedPersonIds: readonly string[];
  readonly desiredDueAt: number | null;
  readonly deadlineNotRequired: boolean;
}

const preparedDraftRequest = Symbol('prepared objective draft request');
/** In-process capability. The digest binds admitted inputs and scope, not model policy or a durable reservation. */
export interface PreparedObjectiveDraftRequest {
  readonly [preparedDraftRequest]: true;
  readonly requestDigest: string;
  readonly reviewContext: PreparedDraftReviewContext;
}

interface PreparedDraftInput {
  readonly input: DraftInput;
  readonly inputJson: string;
}

type Unresolved = 'assignee' | 'due_date' | 'criteria';
/**
 * Why a task's assignee is what it is (#258 slice 11). The planner emits
 * `assigned`, `model_unresolved`, or `no_consented_members`; consent
 * degradations and owner decisions appear when the owner assignment flow
 * re-verifies a stored draft against the consented roster.
 */
export type AssigneeReason =
  | 'assigned'
  | 'model_unresolved'
  | 'no_consented_members'
  | 'consent_revoked'
  | 'consent_unverified'
  | 'identity_changed'
  | 'provider_unavailable'
  | 'owner_unassigned';
interface DraftTask {
  key: string;
  title: string;
  assigneeId: string | null;
  assigneeReason: AssigneeReason;
  suggestedCriteria: string[];
  dueAt: number | null;
  deadlineSource: 'owner_confirmed' | 'owner_no_deadline' | 'unresolved';
  unresolved: Unresolved[];
}

interface Dependency { prerequisite: string; dependent: string }

interface DraftProposal {
  objective: string;
  tasks: DraftTask[];
  dependencies: Dependency[];
  questions: string[];
}

export interface ObjectiveDraft extends DraftProposal {
  state: 'draft';
  activation: 'approval_required';
  /** Preview objective, task titles, suggested criteria, and questions as unconfirmed prose, not approved instructions or dates. */
  narrativeAuthority: 'unconfirmed_model_proposal';
  workspaceId: string;
  projectId: string;
  proposedBy: string;
  zone: string;
  desiredDueAt: number | null;
  provenance: {
    modelId: string;
    skillVersion: number;
    templateHash: string;
    outputHash: string;
    attempts: 1 | 2;
    elapsedMs: number;
  };
}

type DraftResult =
  | { status: 'draft'; draft: ObjectiveDraft }
  | { status: 'deferred'; reason: 'invalid_model_configuration' | 'draft_unavailable'; attempts: 0 }
  | { status: 'deferred'; reason: 'invalid_proposal' | 'model_unavailable'; attempts: 1 | 2 };

type InputErrorCode = 'owner_required' | 'scope_mismatch' | 'invalid_input' | 'invalid_prepared_request';

export class ObjectiveDraftInputError extends Error {
  constructor(readonly code: InputErrorCode) {
    super(code);
    this.name = 'ObjectiveDraftInputError';
  }
}

/**
 * The draft model contract lives with the draft capability slot
 * (`src/ai/providers/draft.ts`, #258 slice 4); re-exported here for the
 * planner's existing callers.
 */
export type { DraftModelRequest, DraftModelResponse, ObjectiveDraftModel };

interface PlannerOptions {
  readonly modelId: string;
  readonly model: ObjectiveDraftModel;
}

const MAX_MODEL_MS = 15_000;
const MAX_PEOPLE = 30;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every(key => keys.includes(key));
}

function checkedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length > maxLength) return null;
  const clean = value.trim();
  return clean && scrubCredentials(clean) === clean ? clean : null;
}

function validZone(value: string): boolean {
  try {
    return /^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value) && !!Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return false;
  }
}

function admit(context: TrustedObjectiveDraftContext, value: unknown): DraftInput {
  const { principal, project, allowedPeople } = context;
  if (principal.role !== 'owner' || !isTeamCoordinatorId(principal.id) || !isTeamCoordinatorId(principal.workspaceId)) {
    throw new ObjectiveDraftInputError('owner_required');
  }
  if (!isTeamCoordinatorId(project.id) || principal.workspaceId !== project.workspaceId) {
    throw new ObjectiveDraftInputError('scope_mismatch');
  }
  if (!isRecord(value) || !hasOnlyKeys(value, ['brief', 'projectId', 'desiredDueAt', 'deadlineNotRequired', 'allowedPersonIds'])) {
    throw new ObjectiveDraftInputError('invalid_input');
  }
  if (value.projectId !== project.id) throw new ObjectiveDraftInputError('scope_mismatch');
  const rawBrief = value.brief;
  const desiredDueAt = value.desiredDueAt ?? null;
  const deadlineNotRequired = value.deadlineNotRequired ?? false;
  if (typeof deadlineNotRequired !== 'boolean' || (deadlineNotRequired && desiredDueAt !== null)) {
    throw new ObjectiveDraftInputError('invalid_input');
  }
  if (typeof rawBrief !== 'string' || rawBrief.length > 4000 || !rawBrief.trim() ||
      (desiredDueAt !== null && !isEpochMillis(desiredDueAt)) || !validZone(project.zone)) {
    throw new ObjectiveDraftInputError('invalid_input');
  }
  const requested = value.allowedPersonIds;
  if (allowedPeople.length > MAX_PEOPLE || (requested !== undefined && (!Array.isArray(requested) || requested.length > MAX_PEOPLE))) {
    throw new ObjectiveDraftInputError('invalid_input');
  }
  return {
    brief: scrubCredentials(rawBrief.trim()),
    desiredDueAt,
    deadlineNotRequired,
    allowedPeople: selectPeople(allowedPeople, requested),
  };
}

function selectPeople(allowedPeople: readonly AllowedPerson[], requested: unknown): AllowedPerson[] {
  const directory = new Map<string, AllowedPerson>();
  for (const person of allowedPeople) {
    const displayName = checkedText(person.displayName, 100);
    if (!displayName || !isTeamCoordinatorId(person.id) || directory.has(person.id)) {
      throw new ObjectiveDraftInputError('invalid_input');
    }
    directory.set(person.id, { id: person.id, displayName });
  }
  if (requested === undefined) return [...directory.values()];
  if (!Array.isArray(requested)) throw new ObjectiveDraftInputError('invalid_input');
  const selected = new Set<AllowedPerson>();
  for (const id of requested) {
    const person = isTeamCoordinatorId(id) ? directory.get(id) : undefined;
    if (!person || selected.has(person)) throw new ObjectiveDraftInputError('invalid_input');
    selected.add(person);
  }
  return [...selected];
}

function parseTextList(value: unknown, limit: number): string[] | null {
  if (!Array.isArray(value) || value.length > limit) return null;
  const texts: string[] = [];
  for (const entry of value) {
    const text = checkedText(entry, 400);
    if (!text || texts.includes(text)) return null;
    texts.push(text);
  }
  return texts;
}

function parseDraftTask(value: unknown, allowedIds: ReadonlySet<string>, date: Pick<DraftInput, 'desiredDueAt' | 'deadlineNotRequired'>): DraftTask | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['key', 'title', 'assigneeId', 'criteria', 'deadline'])) return null;
  const { key, assigneeId, deadline } = value;
  const title = checkedText(value.title, 220);
  const suggestedCriteria = parseTextList(value.criteria, 10);
  if (typeof key !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(key) || !title || suggestedCriteria === null) return null;
  if (assigneeId !== null && (!isTeamCoordinatorId(assigneeId) || !allowedIds.has(assigneeId))) return null;
  if (deadline !== 'objective' && deadline !== 'unresolved' && deadline !== 'none') return null;
  const dueAt = deadline === 'objective' ? date.desiredDueAt : null;
  const deadlineSource = dueAt !== null ? 'owner_confirmed'
    : deadline === 'none' && date.deadlineNotRequired ? 'owner_no_deadline' : 'unresolved';
  const unresolved: Unresolved[] = [];
  if (assigneeId === null) unresolved.push('assignee');
  if (deadlineSource === 'unresolved') unresolved.push('due_date');
  unresolved.push('criteria');
  const assigneeReason: AssigneeReason = assigneeId !== null ? 'assigned'
    : allowedIds.size === 0 ? 'no_consented_members' : 'model_unresolved';
  return { key, title, assigneeId, assigneeReason, suggestedCriteria, dueAt, deadlineSource, unresolved };
}

function parseDependencies(value: unknown, keys: ReadonlySet<string>): Dependency[] | null {
  if (!Array.isArray(value) || value.length > 20) return null;
  const result: Dependency[] = [];
  const outgoing = new Map<string, string[]>();
  const reaches = (node: string, destination: string): boolean =>
    node === destination || (outgoing.get(node) ?? []).some(next => reaches(next, destination));
  for (const edge of value) {
    if (!isRecord(edge) || !hasOnlyKeys(edge, ['prerequisite', 'dependent'])) return null;
    const { prerequisite, dependent } = edge;
    if (typeof prerequisite !== 'string' || typeof dependent !== 'string' || !keys.has(prerequisite) || !keys.has(dependent)) return null;
    const neighbors = outgoing.get(prerequisite) ?? [];
    if (neighbors.includes(dependent) || reaches(dependent, prerequisite)) return null;
    outgoing.set(prerequisite, [...neighbors, dependent]);
    result.push({ prerequisite, dependent });
  }
  return result;
}

function parseProposal(text: string, input: DraftInput): DraftProposal | null {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 20_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !hasOnlyKeys(value, ['objective', 'tasks', 'dependencies', 'questions'])) return null;
  const objective = checkedText(value.objective, 500);
  const questions = parseTextList(value.questions, 5);
  if (!objective || questions === null || !Array.isArray(value.tasks) || value.tasks.length === 0 || value.tasks.length > 10) return null;
  const allowedIds = new Set(input.allowedPeople.map(person => person.id));
  const keys = new Set<string>();
  const tasks: DraftTask[] = [];
  for (const entry of value.tasks) {
    const task = parseDraftTask(entry, allowedIds, input);
    if (!task || keys.has(task.key)) return null;
    keys.add(task.key);
    tasks.push(task);
  }
  const dependencies = parseDependencies(value.dependencies, keys);
  return dependencies === null ? null : { objective, questions, tasks, dependencies };
}

export class ObjectiveDraftPlanner {
  readonly #prepared = new WeakMap<PreparedObjectiveDraftRequest, PreparedDraftInput>();

  constructor(private readonly options: PlannerOptions) {}

  /** Context must be created by an authenticated caller from authorized project records, never from a request or model. */
  prepareObjective(context: TrustedObjectiveDraftContext, value: unknown): PreparedObjectiveDraftRequest {
    const { principal: owner, project: source, allowedPeople } = context;
    const principal = Object.freeze({ role: owner.role, id: owner.id, workspaceId: owner.workspaceId });
    const project = Object.freeze({ id: source.id, workspaceId: source.workspaceId, zone: source.zone });
    const input = admit({ principal, project, allowedPeople }, value);
    const inputJson = JSON.stringify({ ...input, zone: project.zone });
    const requestDigest = hash(JSON.stringify(['tc-draft-request-v1', principal.workspaceId, project.id, principal.id, inputJson]));
    const reviewContext = Object.freeze({
      principal, project, allowedPersonIds: Object.freeze(input.allowedPeople.map(person => person.id)),
      desiredDueAt: input.desiredDueAt, deadlineNotRequired: input.deadlineNotRequired,
    });
    const prepared: PreparedObjectiveDraftRequest = Object.freeze({
      [preparedDraftRequest]: true as const, requestDigest, reviewContext,
    });
    this.#prepared.set(prepared, { input, inputJson });
    return prepared;
  }

  /** Compatibility path for existing callers that don't reserve a request receipt. */
  async proposeObjective(context: TrustedObjectiveDraftContext, value: unknown): Promise<DraftResult> {
    return this.proposePreparedObjective(this.prepareObjective(context, value));
  }

  /** Accepts only this instance's unused handle. The caller owns any authorization recheck and reservation. */
  async proposePreparedObjective(prepared: PreparedObjectiveDraftRequest): Promise<DraftResult> {
    const admitted = this.#prepared.get(prepared);
    if (!admitted) throw new ObjectiveDraftInputError('invalid_prepared_request');
    this.#prepared.delete(prepared);
    const { input, inputJson } = admitted;
    const { principal, project } = prepared.reviewContext;
    const { id: projectId, workspaceId, zone } = project;
    const proposedBy = principal.id;
    const { model, modelId } = this.options;
    if (!checkedText(modelId, 200) || modelId !== modelId.trim()) {
      return { status: 'deferred', reason: 'invalid_model_configuration', attempts: 0 };
    }
    const startedAt = performance.now();
    for (const attempts of [1, 2] as const) {
      const remaining = Math.floor(MAX_MODEL_MS - (performance.now() - startedAt));
      if (remaining <= 0) return { status: 'deferred', reason: 'model_unavailable', attempts: 1 };
      const template = this.template(attempts);
      let response: DraftModelResponse;
      try {
        response = await model.generateOnce({
          modelId,
          inputJson,
          systemInstruction: template,
          responseFormat: 'json',
          maxOutputTokens: 2600,
          temperature: 0,
          deadlineMs: remaining,
          signal: AbortSignal.timeout(remaining),
        });
      } catch (err) {
        // An unavailable slot refuses before any provider call, so no model
        // attempt happened and the outcome is configuration, not uncertainty.
        if (err instanceof DraftUnavailableError) {
          return { status: 'deferred', reason: 'draft_unavailable', attempts: 0 };
        }
        logEvent('warn', 'objective_draft_model_unavailable', {
          workspaceId,
          projectId,
          attempts,
          errorType: err instanceof Error ? err.name : 'UnknownError',
        });
        return { status: 'deferred', reason: 'model_unavailable', attempts };
      }
      if (response.actualModelId !== modelId) return { status: 'deferred', reason: 'model_unavailable', attempts };
      const proposal = response.functionCalls?.length ? null : parseProposal(response.text, input);
      if (proposal) return { status: 'draft', draft: {
        ...proposal,
        state: 'draft',
        activation: 'approval_required',
        narrativeAuthority: 'unconfirmed_model_proposal',
        workspaceId,
        projectId,
        proposedBy,
        zone,
        desiredDueAt: input.desiredDueAt,
        provenance: {
          modelId: response.actualModelId,
          skillVersion: objectiveDecompositionSkill.version,
          templateHash: hash(template),
          outputHash: hash(response.text),
          attempts,
          elapsedMs: Math.round(performance.now() - startedAt),
        },
      } };
    }
    return { status: 'deferred', reason: 'invalid_proposal', attempts: 2 };
  }

  private template(attempts: 1 | 2): string {
    const { instruction, correction } = objectiveDecompositionSkill;
    return attempts === 2 ? `${instruction}\n${correction}` : instruction;
  }
}
