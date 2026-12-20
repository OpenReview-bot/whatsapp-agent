import { ApiError } from './client';
import { boolean, fields, record, type ResponseContract } from './response-contracts';

const BASE = '/api/team-coordinator/v1';
const LIMIT = 20;

type Fields = Parameters<typeof fields>[0];
function exact<T extends Fields>(properties: T) {
  const shape = fields(properties);
  return (value: unknown): value is typeof shape extends ResponseContract<infer ShapeValue> ? ShapeValue : never =>
    shape(value) && record(value) && Object.keys(value).length === Object.keys(properties).length;
}

function oneOf<const T extends readonly (string | boolean)[]>(...choices: T): ResponseContract<T[number]> {
  return (value): value is T[number] => choices.some(choice => choice === value);
}

function nullable<T>(matches: ResponseContract<T>): ResponseContract<T | null> {
  return (value): value is T | null => value === null || matches(value);
}

function boundedArray<T>(matches: ResponseContract<T>, limit: number): ResponseContract<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.length <= limit && value.every(matches);
}

const uuid: ResponseContract<string> = (value): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const integer: ResponseContract<number> = (value): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const epoch: ResponseContract<number> = (value): value is number => integer(value) && value <= 8_640_000_000_000_000;
const zone: ResponseContract<string> = (value): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 100;

const taskFields = {
  taskId: uuid, objectiveId: uuid, state: oneOf('proposed', 'assigned', 'in_progress', 'submitted', 'completed', 'cancelled'),
  health: oneOf('on_track', 'at_risk', 'blocked', 'unknown'), dueAt: nullable(epoch), overdue: boolean,
};
const detailedFields = { ...taskFields, revision: integer, zone, criterionCount: integer };
const evidenceFields = {
  substantiation: oneOf('reviewed_complete', 'self_attested_complete', 'participant_claim', 'not_submitted', 'unknown'),
  evidence: boundedArray(exact({
    evidenceId: uuid, observedAt: epoch,
    kind: oneOf('participant_claim', 'message', 'artifact', 'connector', 'reviewer_decision', 'owner_correction'),
  }), 100),
  source: exact({ taskEventAt: nullable(epoch), observedAt: nullable(epoch), ageMs: nullable(integer) }),
};
const scope = { projectId: uuid, cutoffAt: epoch };
const taskCursor = exact({ objectiveId: uuid, taskId: uuid });
const revisionCursor = exact({ revision: integer });
const sourceAvailability = oneOf('available', 'unavailable');

function adjacent<T>(entry: ResponseContract<T>) {
  return nullable(exact({ items: boundedArray(entry, 5), hasMore: boolean }));
}

const digestResponse = exact({
  ...scope, workspaceId: uuid, sources: exact({ dependencies: sourceAvailability, approvals: sourceAvailability }),
  tasks: boundedArray(exact({
    ...taskFields, ...evidenceFields,
    blocker: nullable(oneOf('dependency_pending', 'reported_reason_unknown')),
    dependencies: adjacent(exact({ dependencyId: uuid, state: oneOf('requested', 'available', 'received', 'verified') })),
    decisions: adjacent(exact({ approvalId: uuid, proposedAt: epoch, expiresAt: epoch, eligibility: oneOf('unknown') })),
  }), LIMIT),
  nextCursor: nullable(taskCursor),
  counts: exact({ basis: oneOf('page'), onPage: integer, reviewedComplete: integer, selfAttestedComplete: integer,
    participantClaims: integer, unknown: integer, overdueOpen: integer }),
});
const taskListResponse = exact({ ...scope, tasks: boundedArray(exact(detailedFields), LIMIT), nextCursor: nullable(taskCursor) });
const taskDetailResponse = exact({ ...scope, ...detailedFields, ...evidenceFields });
const timelineResponse = exact({
  ...scope, taskId: uuid, revision: integer, blockedByCutoff: boolean, nextCursor: nullable(revisionCursor),
  events: boundedArray(exact({
    eventId: uuid, revision: integer, occurredAt: epoch,
    kind: oneOf('task.created', 'task.assigned', 'task.started', 'task.submitted', 'task.completed', 'task.reopened', 'task.cancelled'),
  }), LIMIT),
});
const objectiveResponse = exact({ objectives: boundedArray(exact({ id: uuid }), LIMIT), nextCursor: nullable(uuid) });
export const isCoordinatorProjectName: ResponseContract<string> = (value): value is string =>
  typeof value === 'string' && value === value.trim() && value.length >= 1 && value.length <= 100
  && !Array.from(value).some(ch => { const code = ch.charCodeAt(0); return code <= 0x1f || code === 0x7f; });
const namedProject = exact({ id: uuid, name: isCoordinatorProjectName });
const legacyProject = exact({ id: uuid });
const catalogProject: ResponseContract<{ id: string; name?: string }> = (value): value is { id: string; name?: string } =>
  namedProject(value) || legacyProject(value);
const projectResponse = exact({ projects: boundedArray(catalogProject, LIMIT), nextCursor: nullable(uuid) });
const hostStatus = exact({ state: oneOf('authentication_required', 'setup_required', 'restart_required', 'ready') });
const hostStorageFailure = exact({state: oneOf('storage_integrity_failure'), error: oneOf('TEAM_HOST_STORAGE_INTEGRITY_FAILURE')});
const hostConfigurationFailure = exact({state: oneOf('configuration_unavailable'), error: oneOf('TEAM_HOST_UNAVAILABLE')});
const setupReceipt = exact({ state: oneOf('restart_required', 'ready') });
const contextResponse = exact({ workspaceId: uuid, sessionEpoch: integer });
const capabilitiesResponse = exact({ objectives: oneOf(true), liveEffects: oneOf(false) });

const approvalDigest: ResponseContract<string> = (value): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const approvalPreview = exact({id:uuid,taskId:uuid,recipientMemberId:uuid,revision:integer,digest:approvalDigest,
  text:(value): value is string => typeof value==='string' && value.length>0 && value.length<=10000,expiresAt:epoch});
const approvalPage=exact({items:boundedArray(approvalPreview,LIMIT),nextCursor:nullable(uuid)});
const memberPage=exact({members:boundedArray(exact({memberId:uuid,revision:integer,revoked:boolean}),LIMIT),nextCursor:nullable(uuid)});
const approvalReceipt=exact({id:uuid,state:oneOf('approved','rejected'),revision:integer,resolvedAt:epoch});

type Output<T> = T extends ResponseContract<infer Value> ? Value : never;
export type TeamApprovalPage=Output<typeof approvalPage>;
export type TeamMemberPage=Output<typeof memberPage>;
export type TeamApprovalReceipt=Output<typeof approvalReceipt>;
export type TeamCoordinatorDigest = Output<typeof digestResponse>;
export type TeamCoordinatorTaskList = Output<typeof taskListResponse>;
export type TeamCoordinatorTaskDetail = Output<typeof taskDetailResponse>;
export type TeamCoordinatorTimeline = Output<typeof timelineResponse>;
export type TeamCoordinatorProjects = Output<typeof projectResponse>;
export type TeamCoordinatorObjectives = Output<typeof objectiveResponse>;
export type TeamCoordinatorBrowserContext = Output<typeof contextResponse>;
export type TeamCoordinatorMetadataCapabilities = Output<typeof capabilitiesResponse>;
export type TeamCoordinatorTaskCursor = Output<typeof taskCursor>;
export type TeamCoordinatorRevisionCursor = Output<typeof revisionCursor>;

interface ReadOptions { signal?: AbortSignal }
interface PageOptions<Cursor> extends ReadOptions { limit?: number; after?: Cursor }
type ReadFetch = (url: string, init: RequestInit) => Promise<Response>;

function invalidRequest(): never {
  throw new ApiError('Invalid team coordinator read request', 400);
}

function projectQuery(projectId: string, limit?: number) {
  if (!uuid(projectId) || (limit !== undefined && (!integer(limit) || limit < 1 || limit > LIMIT))) return invalidRequest();
  const query = new URLSearchParams({ projectId });
  if (limit !== undefined) query.set('limit', String(limit));
  return query;
}

function taskPageQuery(projectId: string, options?: PageOptions<TeamCoordinatorTaskCursor>) {
  const query = projectQuery(projectId, options?.limit);
  if (options?.after !== undefined) {
    if (!taskCursor(options.after)) invalidRequest();
    query.set('afterObjectiveId', options.after.objectiveId);
    query.set('afterTaskId', options.after.taskId);
  }
  return query;
}

function taskPath(taskId: string): string {
  if (!uuid(taskId)) return invalidRequest();
  return '/tasks/' + taskId;
}

export function createTeamCoordinatorReadClient(readFetch: ReadFetch = (url, init) => fetch(url, init)) {
  async function get<T>(
    path: string, query: URLSearchParams, matches: ResponseContract<T>, signal?: AbortSignal, relevant?: (value: T) => boolean,
  ): Promise<T> {
    signal?.throwIfAborted();
    const search = query.toString();
    const res = await readFetch(`${BASE}${path}${search ? '?' + search : ''}`, {
      method: 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
    });
    signal?.throwIfAborted();
    // HTTP status is useful to callers. Do not surface arbitrary server-provided error bodies.
    if (!res.ok) throw new ApiError('Team coordinator read failed', res.status);
    const invalid = () => new ApiError('Invalid team coordinator read response', res.status);
    if (!/^application\/json(?:\s*;|\s*$)/i.test(res.headers.get('content-type') ?? '')) throw invalid();
    let value: unknown;
    try {
      value = await res.json();
    } catch (error: unknown) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw invalid();
    }
    signal?.throwIfAborted();
    if (!matches(value) || (relevant && !relevant(value))) throw invalid();
    return value;
  }

  return {
    async getContext(options?: ReadOptions) {
      return get('/context', new URLSearchParams(), contextResponse, options?.signal);
    },
    async listProjects(options?: PageOptions<string>) {
      const query = new URLSearchParams();
      const { limit, after } = options ?? {};
      if (limit !== undefined) {
        if (!integer(limit) || limit < 1 || limit > LIMIT) invalidRequest();
        query.set('limit', String(limit));
      }
      if (after !== undefined) {
        if (!uuid(after)) invalidRequest();
        query.set('afterProjectId', after);
      }
      return get('/projects', query, projectResponse, options?.signal, page => {
        let previous = after ?? '';
        for (const project of page.projects) {
          if (project.id <= previous) return false;
          previous = project.id;
        }
        return page.projects.length <= (limit ?? LIMIT)
          && (page.nextCursor === null || page.nextCursor === page.projects.at(-1)?.id);
      });
    },
    async listApprovals(projectId:string,options?:PageOptions<string>){
      const query=projectQuery(projectId,options?.limit);
      if(options?.after!==undefined){if(!uuid(options.after))invalidRequest();query.set('afterApprovalId',options.after);}
      return get('/approvals',query,approvalPage,options?.signal,value=>{
        let previous=options?.after??'';
        for(const item of value.items){if(item.id<=previous||item.revision!==0)return false;previous=item.id;}
        return value.items.length<=(options?.limit??LIMIT)&&(value.nextCursor===null||value.nextCursor> (options?.after??'')&&value.nextCursor>=previous);
      });
    },
    async listMembers(projectId:string,options?:PageOptions<string>){
      const query=projectQuery(projectId,options?.limit);
      if(options?.after!==undefined){if(!uuid(options.after))invalidRequest();query.set('afterMemberId',options.after);}
      return get('/members',query,memberPage,options?.signal,value=>{
        let previous=options?.after??'';
        for(const item of value.members){if(item.memberId<=previous||item.revision<1)return false;previous=item.memberId;}
        return value.members.length<=(options?.limit??LIMIT)&&(value.nextCursor===null||value.nextCursor===value.members.at(-1)?.memberId);
      });
    },
    async digest(projectId: string, options?: PageOptions<TeamCoordinatorTaskCursor>) {
      return get('/digest', taskPageQuery(projectId, options), digestResponse, options?.signal, value => value.projectId === projectId);
    },
    async listTasks(projectId: string, options?: PageOptions<TeamCoordinatorTaskCursor>) {
      return get('/tasks', taskPageQuery(projectId, options), taskListResponse, options?.signal, value => value.projectId === projectId);
    },
    async getTask(projectId: string, taskId: string, options?: ReadOptions) {
      return get(taskPath(taskId), projectQuery(projectId), taskDetailResponse, options?.signal,
        value => value.projectId === projectId && value.taskId === taskId);
    },
    async getTimeline(projectId: string, taskId: string, options?: PageOptions<TeamCoordinatorRevisionCursor>) {
      const query = projectQuery(projectId, options?.limit);
      if (options?.after !== undefined) {
        if (!revisionCursor(options.after)) invalidRequest();
        query.set('afterRevision', String(options.after.revision));
      }
      return get(taskPath(taskId) + '/timeline', query, timelineResponse, options?.signal,
        value => value.projectId === projectId && value.taskId === taskId);
    },
    async listObjectives(projectId: string, options?: PageOptions<string>) {
      const query = projectQuery(projectId, options?.limit);
      if (options?.after !== undefined) {
        if (!uuid(options.after)) invalidRequest();
        query.set('afterObjectiveId', options.after);
      }
      return get('/objectives', query, objectiveResponse, options?.signal);
    },
    async getCapabilities(projectId: string, options?: ReadOptions) {
      return get('/capabilities', projectQuery(projectId), capabilitiesResponse, options?.signal);
    },
  };
}

export const teamCoordinatorReadApi = createTeamCoordinatorReadClient();

export type CoordinatorHostStatus = Output<typeof hostStatus>['state'] | 'storage_integrity_failure' | 'configuration_unavailable';

/** Provisioning and project creation are independent of the execution-authority APIs. */
export function createTeamCoordinatorHostClient(send: ReadFetch = (url, init) => fetch(url, init)) {
  async function request<T>(path: string, matches: ResponseContract<T>, signal?: AbortSignal, body?: unknown): Promise<T> {
    signal?.throwIfAborted();
    const response = await send(BASE + '/host/' + path, {
      method: body === undefined ? 'GET' : 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    });
    signal?.throwIfAborted();
    if (!response.ok) throw new ApiError('Team Coordinator setup unavailable', response.status);
    const invalid = () => new ApiError('Invalid Team Coordinator host response', response.status);
    if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) throw invalid();
    const value: unknown = await response.json().catch(() => undefined);
    signal?.throwIfAborted();
    if (!matches(value)) throw invalid();
    return value;
  }
  return {
    async status(options?: ReadOptions): Promise<{state: CoordinatorHostStatus}> {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const response = await send(BASE + '/host/status', {method:'GET',cache:'no-store',credentials:'same-origin',redirect:'error',signal});
      signal?.throwIfAborted();
      const value: unknown = /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')
        ? await response.json().catch(() => undefined) : undefined;
      signal?.throwIfAborted();
      if (response.ok && hostStatus(value)) return value;
      if (response.status === 503 && (hostStorageFailure(value) || hostConfigurationFailure(value))) return {state:value.state};
      throw new ApiError('Team Coordinator setup unavailable',response.status);
    },
    setup: (options?: ReadOptions) => request('setup', setupReceipt, options?.signal, { confirm: true }),
    async createProject(input: { name: string; requestId: string }, options?: ReadOptions) {
      if (!isCoordinatorProjectName(input.name) || !uuid(input.requestId)) invalidRequest();
      const result = await request('projects', namedProject, options?.signal, { name: input.name, requestId: input.requestId });
      if (result.name !== input.name) throw new ApiError('Project creation receipt could not be confirmed', 200);
      return result;
    },
  };
}
export const teamCoordinatorHostApi = createTeamCoordinatorHostClient();
export function createTeamApprovalClient(send: ReadFetch=(url,init)=>fetch(url,init)){
  return {async decide(projectId:string,input:{approvalId:string;digest:string;expectedRevision:number;mutationId:string;decision:'approve'|'reject'},options?:ReadOptions){
    if(!uuid(projectId)||!uuid(input.approvalId)||!uuid(input.mutationId)||!approvalDigest(input.digest)||input.expectedRevision!==0||!['approve','reject'].includes(input.decision))invalidRequest();
    const {approvalId,...body}=input;
    options?.signal?.throwIfAborted();
    const response=await send(BASE+'/approvals/'+approvalId+'/decide',{method:'POST',cache:'no-store',credentials:'same-origin',redirect:'error',signal:options?.signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({projectId,...body})});
    options?.signal?.throwIfAborted();
    if(!response.ok)throw new ApiError('Team approval unavailable',response.status);
    const value:unknown=await response.json();
    options?.signal?.throwIfAborted();
    if(!approvalReceipt(value)||value.id!==approvalId||value.revision!==1||value.state!==(input.decision==='approve'?'approved':'rejected'))throw new ApiError('Team approval receipt could not be confirmed',response.status);
    return value;
  }};
}
export const teamApprovalApi=createTeamApprovalClient();

export const TEAM_DRAFT_BRIEF_LIMIT = 4000;

function draftText(max: number): ResponseContract<string> {
  return (value): value is string => typeof value === 'string' && value.length <= max && Boolean(value.trim());
}
const draftHash: ResponseContract<string> = (value): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const draftKey: ResponseContract<string> = (value): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
const assigneeReason = oneOf('assigned', 'model_unresolved', 'no_consented_members', 'consent_revoked',
  'consent_unverified', 'identity_changed', 'provider_unavailable', 'owner_unassigned');
const draftTask = exact({
  key: draftKey, title: draftText(220), assigneeId: nullable(uuid), assigneeReason, suggestedCriteria: boundedArray(draftText(400), 10),
  dueAt: nullable(epoch), deadlineSource: oneOf('owner_confirmed', 'owner_no_deadline', 'unresolved'),
  unresolved: boundedArray(oneOf('assignee', 'due_date', 'criteria'), 3),
});
const draftReview = exact({
  state: oneOf('draft'), activation: oneOf('approval_required'), narrativeAuthority: oneOf('unconfirmed_model_proposal'),
  workspaceId: uuid, projectId: uuid, proposedBy: uuid, zone, desiredDueAt: nullable(epoch), objective: draftText(500),
  tasks: boundedArray(draftTask, 10), dependencies: boundedArray(exact({ prerequisite: draftKey, dependent: draftKey }), 20),
  provenance: exact({ skillVersion: integer, templateHash: draftHash, outputHash: draftHash }),
});
const draftArtifact = exact({ artifactDigest: draftHash, review: draftReview });
const completedDraft = exact({ status: oneOf('completed'), artifact: draftArtifact });
const otherDraft = exact({ status: oneOf('pending', 'failed', 'uncertain') });
export type TeamCoordinatorDraftArtifact = Output<typeof draftArtifact>;
export type TeamCoordinatorDraftResult = Output<typeof completedDraft> | Output<typeof otherDraft>;
export interface TeamCoordinatorDraftInput { projectId: string; requestId: string; brief: string }
interface DraftOptions extends ReadOptions { expectedWorkspaceId: string }

/** Starts or reads one unconfirmed draft request, not the general read client or an activation API. */
export function createTeamCoordinatorDraftClient(sendDraft: ReadFetch = (url, init) => fetch(url, init)) {
  return {
    async propose(input: TeamCoordinatorDraftInput, { signal, expectedWorkspaceId }: DraftOptions): Promise<TeamCoordinatorDraftResult> {
      const { projectId, requestId, brief } = input;
      signal?.throwIfAborted();
      if (!uuid(projectId) || !uuid(requestId) || !uuid(expectedWorkspaceId) || !draftText(TEAM_DRAFT_BRIEF_LIMIT)(brief)) {
        throw new ApiError('Invalid team draft request', 400);
      }
      const response = await sendDraft(BASE + '/objectives/propose', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, requestId, brief }),
      });
      signal?.throwIfAborted();
      if (!response.ok) {
        // Surface the API's typed refusal (e.g. TEAM_DRAFT_SLOT_UNAVAILABLE)
        // so the composer can say drafting is unconfigured, not just down.
        const failure: unknown = await response.json().catch(() => null);
        const code = record(failure) && typeof failure.error === 'string' ? failure.error : undefined;
        throw new ApiError('Team draft request unavailable', response.status, code);
      }
      const invalid = () => new ApiError('Invalid team draft response', response.status);
      if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) throw invalid();
      let value: unknown;
      try {
        value = await response.json();
      } catch (error: unknown) {
        signal?.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw invalid();
      }
      signal?.throwIfAborted();
      if (otherDraft(value)) return value;
      if (!completedDraft(value)) throw invalid();
      const { review } = value.artifact;
      if (review.workspaceId !== expectedWorkspaceId || review.projectId !== projectId || review.tasks.length === 0
        || new Set(review.tasks.map(task => task.key)).size !== review.tasks.length) throw invalid();
      return value;
    },
  };
}

export const teamCoordinatorDraftApi = createTeamCoordinatorDraftClient();

/** #258 slice 11: consented-roster reads and owner draft assignments. Slice 12: entries carry their owner partition. */
const rosterEntry = exact({
  ownerId: uuid,
  memberId: nullable(uuid), enrollmentId: nullable(uuid), displayName: draftText(200),
  consentState: oneOf('consented', 'pending_consent', 'declined', 'revoked', 'consent_unverified', 'identity_changed', 'provider_unavailable'),
  assignable: boolean, reason: nullable(draftText(64)), consentGeneration: nullable(integer), revision: nullable(integer),
});
const rosterPage = exact({ items: boundedArray(rosterEntry, 50), nextCursor: nullable(uuid) });
const draftAssignment = exact({
  taskKey: draftKey, assigneeId: nullable(uuid), source: oneOf('model', 'owner', 'none'), reason: assigneeReason,
});
const resolvedAssignments = exact({
  artifactDigest: draftHash, review: draftReview, assignments: boundedArray(draftAssignment, 10),
});
export type TeamConsentedRosterEntry = Output<typeof rosterEntry>;
export type TeamDraftAssignments = Output<typeof resolvedAssignments>;

export function createTeamCoordinatorRosterClient(send: ReadFetch = (url, init) => fetch(url, init)) {
  const read = async (url: string, init: RequestInit, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const response = await send(url, { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal, ...init });
    signal?.throwIfAborted();
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => null);
      const code = record(failure) && typeof failure.error === 'string' ? failure.error : undefined;
      throw new ApiError('Team roster request unavailable', response.status, code);
    }
    return response.json() as Promise<unknown>;
  };
  return {
    async roster(projectId: string, options?: ReadOptions): Promise<Output<typeof rosterPage>> {
      if (!uuid(projectId)) throw new ApiError('Invalid team roster request', 400);
      const value = await read(`${BASE}/consented-roster?projectId=${encodeURIComponent(projectId)}`, { method: 'GET' }, options?.signal);
      if (!rosterPage(value)) throw new ApiError('Invalid team roster response', 200);
      return value;
    },
    async assignments(projectId: string, requestId: string, options?: ReadOptions): Promise<TeamDraftAssignments> {
      if (!uuid(projectId) || !uuid(requestId)) throw new ApiError('Invalid draft assignment request', 400);
      const value = await read(
        `${BASE}/objectives/draft-assignments?projectId=${encodeURIComponent(projectId)}&requestId=${encodeURIComponent(requestId)}`,
        { method: 'GET' }, options?.signal);
      if (!resolvedAssignments(value) || value.review.projectId !== projectId) throw new ApiError('Invalid draft assignment response', 200);
      return value;
    },
    async assign(
      input: { projectId: string; requestId: string; taskKey: string; assigneeId: string | null },
      options?: ReadOptions,
    ): Promise<TeamDraftAssignments> {
      if (!uuid(input.projectId) || !uuid(input.requestId) || !draftKey(input.taskKey)
        || (input.assigneeId !== null && !uuid(input.assigneeId))) throw new ApiError('Invalid draft assignment request', 400);
      const value = await read(`${BASE}/objectives/draft-assignments`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      }, options?.signal);
      if (!resolvedAssignments(value) || value.review.projectId !== input.projectId) throw new ApiError('Invalid draft assignment response', 200);
      return value;
    },
  };
}

export const teamCoordinatorRosterApi = createTeamCoordinatorRosterClient();
