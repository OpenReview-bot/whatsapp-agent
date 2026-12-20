/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { createHash } from 'node:crypto';
import { scrubCredentials } from '../../domain/credential-scrubber';
import { isRecord } from '../../domain/sqlite-values';
import { isEpochMillis, isTeamCoordinatorId, type TaskScope } from './contracts';
import { isRevision } from './policy-store';
import type { ObjectiveDraft } from './planner';

const maxTasks = 10;
const maxCriteria = 10;

type ActivationCode = 'owner_required' | 'draft_not_found' | 'stale_draft' | 'already_activated'
  | 'invalid_confirmation' | 'dependencies_pending' | 'policy_not_current' | 'grant_not_current' | 'member_not_granted'
  | 'idempotency_conflict' | 'invalid_receipt';

export class ObjectiveActivationError extends Error {
  constructor(readonly code: ActivationCode) {
    super(code);
    this.name = 'ObjectiveActivationError';
  }
}

export type StageDraftInput = TaskScope & { draftId: string; expectedVersion: number; candidate: ObjectiveDraft };

interface ApprovedCriterion {
  criterionId: string;
  description: string;
  verification: 'reviewer_evidence' | 'self_attestation';
}

interface ApprovedTask {
  key: string;
  title: string;
  assigneeId: string;
  dueAt: number | null;
  criteria: ApprovedCriterion[];
}

export interface ActivateObjectiveInput extends TaskScope {
  draftId: string;
  expectedVersion: number;
  previewHash: string;
  grantId: string;
  expectedGrantRevision: number;
  policyRevision: number;
  idempotencyKey: string;
  reviewConfirmed: true;
  objectiveTitle: string;
  zone: string;
  tasks: ApprovedTask[];
}

export interface ActivationReceipt extends TaskScope {
  draftId: string;
  version: number;
  grantId: string;
  grantRevision: number;
  policyRevision: number;
  activatedBy: string;
  activatedAt: number;
  objectiveTitle: string;
  tasks: { key: string; taskId: string; criteria: ApprovedCriterion[] }[];
}

export interface DraftProjection {
  taskKeys: string[];
  hasDependencies: boolean;
  outputHash: string;
}

export function activationHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function invalid(): never { throw new ObjectiveActivationError('invalid_confirmation'); }

function requireId(value: unknown): string { return isTeamCoordinatorId(value) ? value : invalid(); }

function requireVersion(value: unknown, min: 0 | 1): number {
  return isRevision(value) && value >= min ? value : invalid();
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isTaskKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}

function requireText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max || !value.trim() || scrubCredentials(value) !== value) invalid();
  return value.trim();
}

function requireZone(value: unknown): string {
  const zone = requireText(value, 100);
  try {
    if (/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone) && Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone) return zone;
  } catch {
    invalid();
  }
  return invalid();
}

function keysMatch(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function readScope(value: Record<string, unknown> | TaskScope): TaskScope {
  return { workspaceId: requireId(value.workspaceId), projectId: requireId(value.projectId), objectiveId: requireId(value.objectiveId) };
}

function readCriterion(value: unknown): ApprovedCriterion {
  if (!keysMatch(value, ['criterionId', 'description', 'verification'])
    || (value.verification !== 'reviewer_evidence' && value.verification !== 'self_attestation')) invalid();
  return { criterionId: requireId(value.criterionId), description: requireText(value.description, 400), verification: value.verification };
}

function readTask(value: unknown): ApprovedTask {
  if (!keysMatch(value, ['key', 'title', 'assigneeId', 'dueAt', 'criteria']) || !isTaskKey(value.key)
    || (value.dueAt !== null && !isEpochMillis(value.dueAt))
    || !Array.isArray(value.criteria) || value.criteria.length < 1 || value.criteria.length > maxCriteria) invalid();
  return {
    key: value.key, title: requireText(value.title, 220), assigneeId: requireId(value.assigneeId),
    dueAt: value.dueAt, criteria: value.criteria.map(readCriterion),
  };
}

export function parseActivatedInput(value: unknown): ActivateObjectiveInput {
  if (!keysMatch(value, [
    'workspaceId', 'projectId', 'objectiveId', 'draftId', 'expectedVersion', 'previewHash', 'grantId',
    'expectedGrantRevision', 'policyRevision', 'idempotencyKey', 'reviewConfirmed', 'objectiveTitle', 'zone', 'tasks',
  ]) || value.reviewConfirmed !== true || !isHash(value.previewHash)
    || !Array.isArray(value.tasks) || value.tasks.length < 1 || value.tasks.length > maxTasks) invalid();
  const tasks = value.tasks.map(readTask).toSorted((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  if (new Set(tasks.map(task => task.key)).size !== tasks.length) invalid();
  const criterionIds = tasks.flatMap(task => task.criteria.map(criterion => criterion.criterionId));
  if (new Set(criterionIds).size !== criterionIds.length) invalid();
  return {
    ...readScope(value), draftId: requireId(value.draftId), expectedVersion: requireVersion(value.expectedVersion, 1),
    previewHash: value.previewHash, grantId: requireId(value.grantId), expectedGrantRevision: requireVersion(value.expectedGrantRevision, 1),
    policyRevision: requireVersion(value.policyRevision, 0), idempotencyKey: requireId(value.idempotencyKey),
    reviewConfirmed: true, objectiveTitle: requireText(value.objectiveTitle, 500), zone: requireZone(value.zone), tasks,
  };
}

export function stageProjection(input: StageDraftInput, ownerId: string): DraftProjection {
  const draft = input.candidate;
  requireId(input.draftId);
  requireVersion(input.expectedVersion, 0);
  if (draft.state !== 'draft' || draft.activation !== 'approval_required'
    || draft.narrativeAuthority !== 'unconfirmed_model_proposal' || input.workspaceId !== draft.workspaceId
    || input.projectId !== draft.projectId || draft.proposedBy !== ownerId || !isHash(draft.provenance.outputHash)
    || draft.tasks.length < 1 || draft.tasks.length > maxTasks) invalid();
  const taskKeys = draft.tasks.map(task => task.key);
  if (!taskKeys.every(isTaskKey) || new Set(taskKeys).size !== taskKeys.length) invalid();
  return { taskKeys, outputHash: draft.provenance.outputHash, hasDependencies: draft.dependencies.length > 0 };
}

function decodeTaskReceipt(value: unknown): ActivationReceipt['tasks'][number] {
  if (!keysMatch(value, ['key', 'taskId', 'criteria']) || !isTaskKey(value.key)
    || !Array.isArray(value.criteria) || value.criteria.length < 1 || value.criteria.length > maxCriteria) invalid();
  return { key: value.key, taskId: requireId(value.taskId), criteria: value.criteria.map(readCriterion) };
}

export function decodeReceipt(json: string, input: ActivateObjectiveInput, actorId: string): ActivationReceipt {
  try {
    const value: unknown = JSON.parse(json);
    if (!keysMatch(value, ['workspaceId', 'projectId', 'objectiveId', 'draftId', 'version', 'grantId', 'grantRevision',
      'policyRevision', 'activatedBy', 'activatedAt', 'objectiveTitle', 'tasks']) || !isEpochMillis(value.activatedAt)
      || !Array.isArray(value.tasks) || value.tasks.length !== input.tasks.length
      || value.workspaceId !== input.workspaceId || value.projectId !== input.projectId || value.objectiveId !== input.objectiveId
      || value.draftId !== input.draftId || value.version !== input.expectedVersion || value.grantId !== input.grantId
      || value.grantRevision !== input.expectedGrantRevision || value.policyRevision !== input.policyRevision
      || value.activatedBy !== actorId || value.objectiveTitle !== input.objectiveTitle) invalid();
    const tasks = value.tasks.map(decodeTaskReceipt);
    if (!tasks.every((task, i) => task.key === input.tasks[i]?.key
      && JSON.stringify(task.criteria) === JSON.stringify(input.tasks[i]?.criteria))) invalid();
    return {
      ...readScope(input), draftId: input.draftId, version: input.expectedVersion, grantId: input.grantId,
      grantRevision: input.expectedGrantRevision, policyRevision: input.policyRevision,
      activatedBy: actorId, activatedAt: value.activatedAt, objectiveTitle: input.objectiveTitle, tasks,
    };
  } catch {
    throw new ObjectiveActivationError('invalid_receipt');
  }
}
