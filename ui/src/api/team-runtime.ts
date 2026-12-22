import { ApiError } from './client';

/**
 * #260 slice 4: browser client for the unified team follow-up path.
 *
 * Three owner surfaces: the per-project runtime controls the delivery fence reads, linking an
 * executive WhatsApp follow-up to a project task, and the linked follow-up messages waiting for
 * the owner's approval of their exact text. Every response is checked before the page uses it,
 * and nothing here sends a message: the server fence re-reads every fact at send time.
 */
const BASE = '/api/team-coordinator/v1';

export const TEAM_MODES = ['shadow', 'copilot', 'autopilot', 'paused'] as const;
export const TEAM_RISKS = ['standard', 'sensitive', 'employment'] as const;
export type TeamMode = typeof TEAM_MODES[number];
export type TeamRisk = typeof TEAM_RISKS[number];

export interface TeamRuntimeControlsView {
  projectId: string;
  stored: boolean;
  projectMode: TeamMode;
  paused: boolean;
  risk: TeamRisk;
  releaseApprovedAt: number | null;
  humanEscalationReady: boolean;
  updatedBy: string | null;
  updatedAt: number | null;
  optedInMemberIds: string[];
}

export interface TeamRuntimeControlsPatch {
  projectMode?: TeamMode;
  paused?: boolean;
  risk?: TeamRisk;
  releaseApproved?: boolean;
  humanEscalationReady?: boolean;
}

export interface TeamTaskLink { projectId: string; objectiveId: string; taskId: string; linkedAt: number }

export interface LinkableFollowUp {
  id: string;
  chatId: string;
  employeeName: string | null;
  taskSummary: string;
  status: 'active' | 'completed';
  teamTask: TeamTaskLink | null;
}

export interface FollowUpPage { items: LinkableFollowUp[]; total: number; nextOffset: number | null }

export interface PendingTeamProposal {
  approvalId: string;
  digest: string;
  projectId: string;
  threadId: string;
  chatId: string;
  text: string;
  expiresAt: number;
  createdAt: number;
}

/** Server error codes a page can explain to the owner; anything else reads as unavailable. */
export const TEAM_LINK_ERRORS = [
  'FOLLOW_UP_NOT_FOUND', 'FOLLOW_UP_NOT_ACTIVE', 'TASK_ALREADY_LINKED', 'CHAT_ALREADY_LINKED',
  'PROJECT_NOT_FOUND', 'TASK_NOT_FOUND', 'ASSIGNEE_MISMATCH', 'TEAM_LINK_CONFLICT',
] as const;
export type TeamLinkErrorCode = typeof TEAM_LINK_ERRORS[number];

const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const epoch = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 8_640_000_000_000_000;
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const oneOf = <T extends string>(choices: readonly T[], v: unknown): v is T => choices.some(choice => choice === v);
const nullableEpoch = (v: unknown): v is number | null => v === null || epoch(v);

export function isRuntimeControlsView(v: unknown): v is TeamRuntimeControlsView {
  return obj(v) && uuid(v.projectId) && typeof v.stored === 'boolean' && oneOf(TEAM_MODES, v.projectMode)
    && typeof v.paused === 'boolean' && oneOf(TEAM_RISKS, v.risk) && nullableEpoch(v.releaseApprovedAt)
    && typeof v.humanEscalationReady === 'boolean' && (v.updatedBy === null || uuid(v.updatedBy))
    && nullableEpoch(v.updatedAt) && Array.isArray(v.optedInMemberIds) && v.optedInMemberIds.length <= 500
    && v.optedInMemberIds.every(uuid);
}

function isTeamTaskLink(v: unknown): v is TeamTaskLink {
  return obj(v) && uuid(v.projectId) && uuid(v.objectiveId) && uuid(v.taskId) && epoch(v.linkedAt);
}

/** Keeps only the fields the link control needs; an unrecognised row is dropped, never guessed. */
function linkableFollowUp(v: unknown): LinkableFollowUp | undefined {
  if (!obj(v) || !text(v.id, 200) || v.id.length === 0 || !text(v.chatId, 200) || !text(v.taskSummary, 4000)
    || !(v.employeeName === null || v.employeeName === undefined || text(v.employeeName, 200))
    || (v.status !== 'active' && v.status !== 'completed')) return undefined;
  const teamTask = v.teamTask === undefined || v.teamTask === null ? null : v.teamTask;
  if (teamTask !== null && !isTeamTaskLink(teamTask)) return undefined;
  return { id: v.id, chatId: v.chatId, employeeName: v.employeeName ?? null, taskSummary: v.taskSummary, status: v.status, teamTask };
}

function isPendingProposal(v: unknown): v is PendingTeamProposal {
  return obj(v) && uuid(v.approvalId) && typeof v.digest === 'string' && /^[a-f0-9]{64}$/.test(v.digest)
    && uuid(v.projectId) && text(v.threadId, 200) && text(v.chatId, 200) && typeof v.text === 'string'
    && v.text.length > 0 && v.text.length <= 10_000 && epoch(v.expiresAt) && epoch(v.createdAt);
}

const invalid = () => new ApiError('Invalid team runtime response', 200);
function controlsPath(projectId: string): string {
  if (!uuid(projectId)) throw new TypeError('invalid_project');
  return `/projects/${projectId}/runtime-controls`;
}

type Send = (url: string, init: RequestInit) => Promise<Response>;

export function createTeamRuntimeClient(send: Send = (url, init) => fetch(url, init)) {
  async function request(path: string, method: 'GET' | 'PATCH' | 'PUT' | 'DELETE', body: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const response = await send(BASE + path, {
      method, cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    signal?.throwIfAborted();
    const json = /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '');
    const value: unknown = json ? await response.json().catch(() => undefined) : undefined;
    signal?.throwIfAborted();
    if (!response.ok) {
      const code = obj(value) && typeof value.error === 'string' ? value.error : undefined;
      throw new ApiError('Team runtime request failed', response.status, code);
    }
    if (!json) throw new ApiError('Invalid team runtime response', response.status);
    return value;
  }
  return {
    async getControls(projectId: string, signal?: AbortSignal): Promise<TeamRuntimeControlsView> {
      const value = await request(controlsPath(projectId), 'GET', undefined, signal);
      if (!isRuntimeControlsView(value) || value.projectId !== projectId) throw invalid();
      return value;
    },
    async updateControls(projectId: string, patch: TeamRuntimeControlsPatch, signal?: AbortSignal): Promise<TeamRuntimeControlsView> {
      if (Object.keys(patch).length === 0) throw new TypeError('empty_patch');
      const value = await request(controlsPath(projectId), 'PATCH', patch, signal);
      if (!isRuntimeControlsView(value) || value.projectId !== projectId) throw invalid();
      return value;
    },
    async setOptIn(projectId: string, memberId: string, optedIn: boolean, signal?: AbortSignal): Promise<void> {
      if (!uuid(memberId)) throw new TypeError('invalid_member');
      const value = await request(`${controlsPath(projectId)}/opt-ins/${memberId}`, optedIn ? 'PUT' : 'DELETE', {}, signal);
      if (!obj(value) || value.ok !== true || value.projectId !== projectId || value.memberId !== memberId || value.optedIn !== optedIn) throw invalid();
    },
    async listFollowUps(offset = 0, signal?: AbortSignal): Promise<FollowUpPage> {
      if (!count(offset)) throw new TypeError('invalid_offset');
      const value = await request(`/executive/followups?status=active&offset=${offset}`, 'GET', undefined, signal);
      if (!obj(value) || !Array.isArray(value.items) || value.items.length > 20 || !count(value.total)
        || !(value.nextOffset === null || count(value.nextOffset))) throw invalid();
      return { items: value.items.flatMap(item => linkableFollowUp(item) ?? []), total: value.total, nextOffset: value.nextOffset };
    },
    async linkFollowUp(threadId: string, link: Omit<TeamTaskLink, 'linkedAt'>, signal?: AbortSignal): Promise<LinkableFollowUp> {
      if (!uuid(link.projectId) || !uuid(link.objectiveId) || !uuid(link.taskId)) throw new TypeError('invalid_link');
      const value = await request(`/executive/followups/${encodeURIComponent(threadId)}/team-task`, 'PUT',
        { projectId: link.projectId, objectiveId: link.objectiveId, taskId: link.taskId }, signal);
      const thread = obj(value) ? linkableFollowUp(value.thread) : undefined;
      if (!thread || thread.id !== threadId || thread.teamTask?.taskId !== link.taskId || thread.teamTask.projectId !== link.projectId) throw invalid();
      return thread;
    },
    async unlinkFollowUp(threadId: string, signal?: AbortSignal): Promise<LinkableFollowUp> {
      const value = await request(`/executive/followups/${encodeURIComponent(threadId)}/team-task`, 'DELETE', undefined, signal);
      const thread = obj(value) ? linkableFollowUp(value.thread) : undefined;
      if (!thread || thread.id !== threadId || thread.teamTask !== null) throw invalid();
      return thread;
    },
    async listTeamProposals(signal?: AbortSignal): Promise<PendingTeamProposal[]> {
      const value = await request('/executive/team-proposals', 'GET', undefined, signal);
      if (!obj(value) || !Array.isArray(value.items) || value.items.length > 200 || !value.items.every(isPendingProposal)) throw invalid();
      return value.items;
    },
  };
}

export const teamRuntimeApi = createTeamRuntimeClient();
