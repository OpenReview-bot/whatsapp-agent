/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { isRecord, readChoice } from '../../domain/sqlite-values';
import { isEpochMillis, isTeamCoordinatorId, type TaskScope } from './contracts';

const completeness = ['partial', 'complete'] as const;
const states = ['requested', 'available', 'received', 'verified'] as const;

type Completeness = typeof completeness[number];
type State = typeof states[number];

interface Mutation extends TaskScope {
  dependencyId: string;
  mutationId: string;
  /** Recorded by the trusted host, never by the participant or model. */
  occurredAt: number;
}

export interface RequestDependency extends Mutation {
  upstreamTaskId: string;
  downstreamTaskId: string;
  requiredArtifactId: string;
  grantId: string;
  grantRevision: number;
  policyRevision: number;
}

type Step = { kind: 'offer'; evidenceId: string; completeness: Completeness }
  | { kind: 'receive'; evidenceId: string; artifactEvidenceId: string }
  | { kind: 'verify'; artifactEvidenceId: string; receiptEvidenceId: string }
  | { kind: 'reopen' };

export type AdvanceDependency = Mutation & Step & { expectedRevision: number };

export interface Dependency extends TaskScope {
  dependencyId: string;
  upstreamTaskId: string;
  upstreamMemberId: string;
  downstreamTaskId: string;
  downstreamMemberId: string;
  requiredArtifactId: string;
  grantId: string;
  grantRevision: number;
  policyRevision: number;
  state: State;
  completeness: Completeness | null;
  artifactEvidenceId: string | null;
  receiptEvidenceId: string | null;
  revision: number;
  changedAt: number;
}

export interface DependencyResult {
  status: 'committed' | 'replayed';
  dependency: Dependency & { blocking: boolean };
}

const scopeFields = ['workspaceId', 'projectId', 'objectiveId'] as const;
const mutationFields = [...scopeFields, 'dependencyId', 'mutationId', 'occurredAt'] as const;
const stepFields = [...mutationFields, 'kind', 'expectedRevision'] as const;

function checkShape(record: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(record).some(key => !fields.includes(key))) throw new TypeError('Unknown dependency field');
}

export function requireDependencyId(value: unknown): string {
  if (!isTeamCoordinatorId(value)) throw new TypeError('Invalid dependency identifier');
  return value;
}

function requireEpoch(value: unknown): number {
  if (!isEpochMillis(value)) throw new TypeError('Invalid dependency timestamp');
  return value;
}

function requireRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Invalid dependency revision');
  }
  return value;
}

function readScope(record: Record<string, unknown>): TaskScope {
  return { workspaceId: requireDependencyId(record.workspaceId), projectId: requireDependencyId(record.projectId),
    objectiveId: requireDependencyId(record.objectiveId) };
}

function readMutation(record: Record<string, unknown>): Mutation {
  return { ...readScope(record), dependencyId: requireDependencyId(record.dependencyId),
    mutationId: requireDependencyId(record.mutationId), occurredAt: requireEpoch(record.occurredAt) };
}

function readEdge(record: Record<string, unknown>) {
  return {
    upstreamTaskId: requireDependencyId(record.upstreamTaskId), downstreamTaskId: requireDependencyId(record.downstreamTaskId),
    requiredArtifactId: requireDependencyId(record.requiredArtifactId), grantId: requireDependencyId(record.grantId),
    grantRevision: requireRevision(record.grantRevision), policyRevision: requireRevision(record.policyRevision),
  };
}

export function parseDependencyRequest(value: unknown): RequestDependency {
  if (!isRecord(value)) throw new TypeError('Invalid dependency request');
  checkShape(value, [...mutationFields, 'upstreamTaskId', 'downstreamTaskId', 'requiredArtifactId', 'grantId',
    'grantRevision', 'policyRevision']);
  return { ...readMutation(value), ...readEdge(value) };
}

export function parseDependencyAdvance(value: unknown): AdvanceDependency {
  if (!isRecord(value)) throw new TypeError('Invalid dependency transition');
  const base = { ...readMutation(value), expectedRevision: requireRevision(value.expectedRevision) };
  switch (value.kind) {
    case 'offer':
      checkShape(value, [...stepFields, 'evidenceId', 'completeness']);
      return { ...base, kind: value.kind, evidenceId: requireDependencyId(value.evidenceId),
        completeness: readChoice(value.completeness, completeness, 'handoff completeness') };
    case 'receive':
      checkShape(value, [...stepFields, 'evidenceId', 'artifactEvidenceId']);
      return { ...base, kind: value.kind, evidenceId: requireDependencyId(value.evidenceId),
        artifactEvidenceId: requireDependencyId(value.artifactEvidenceId) };
    case 'verify':
      checkShape(value, [...stepFields, 'artifactEvidenceId', 'receiptEvidenceId']);
      return { ...base, kind: value.kind, artifactEvidenceId: requireDependencyId(value.artifactEvidenceId),
        receiptEvidenceId: requireDependencyId(value.receiptEvidenceId) };
    case 'reopen':
      checkShape(value, stepFields);
      return { ...base, kind: value.kind };
    default:
      throw new TypeError('Invalid dependency transition kind');
  }
}

export function parseDependency(value: unknown): Dependency {
  if (!isRecord(value)) throw new TypeError('Invalid recorded dependency');
  const state = readChoice(value.state, states, 'dependency state');
  const artifactEvidenceId = value.artifactEvidenceId === null ? null : requireDependencyId(value.artifactEvidenceId);
  const receiptEvidenceId = value.receiptEvidenceId === null ? null : requireDependencyId(value.receiptEvidenceId);
  const handoff = value.completeness === null ? null : readChoice(value.completeness, completeness, 'handoff completeness');
  if ((artifactEvidenceId === null) !== (state === 'requested') || (handoff === null) !== (state === 'requested')
    || (receiptEvidenceId !== null) !== (state === 'received' || state === 'verified')
    || (state === 'verified' && handoff !== 'complete')) throw new Error('Inconsistent recorded dependency');
  return { ...readScope(value), ...readEdge(value), dependencyId: requireDependencyId(value.dependencyId),
    upstreamMemberId: requireDependencyId(value.upstreamMemberId), downstreamMemberId: requireDependencyId(value.downstreamMemberId),
    state, artifactEvidenceId, receiptEvidenceId, completeness: handoff, revision: requireRevision(value.revision),
    changedAt: requireEpoch(value.changedAt) };
}

export function dependencyProjection(dependency: Dependency): Dependency & { blocking: boolean } {
  return { ...dependency, blocking: dependency.state !== 'verified' };
}
