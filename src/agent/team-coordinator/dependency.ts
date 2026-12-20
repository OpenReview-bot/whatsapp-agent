/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { sqliteTransaction } from '../../domain/sqlite-values';
import type { ContactIdentityDirectory, RecipientBinding } from '../../identity/contact-directory';
import type { CurrentPolicyRevision } from './activation';
import { isEpochMillis, type TaskScope } from './contracts';
import {
  dependencyProjection, parseDependency, parseDependencyAdvance, parseDependencyRequest, requireDependencyId,
  type AdvanceDependency, type Dependency, type DependencyResult, type RequestDependency,
} from './dependency-contracts';
import { migrateDependencySchema } from './dependency-schema';
import { TeamPolicyStore, type TeamAuthority, type TeamPrincipal } from './policy-store';
import { TeamCoordinatorRepository } from './repository';
import { requireCoordinatorForeignKeys } from './schema';

type DependencyKey = [string, string, string, string];
type Endpoints = Pick<Dependency, 'upstreamMemberId' | 'downstreamMemberId'>;
type Edge = Pick<Dependency, 'upstreamTaskId' | 'downstreamTaskId' | 'requiredArtifactId'
  | 'grantId' | 'grantRevision' | 'policyRevision'> & TaskScope;
type StoreCommand = RequestDependency | AdvanceDependency;

const MAX_OBJECTIVE_EDGES = 250;

function scopeKey(scope: TaskScope): [string, string, string] {
  return [requireDependencyId(scope.workspaceId), requireDependencyId(scope.projectId), requireDependencyId(scope.objectiveId)];
}

function dependencyKey(scope: TaskScope, dependencyId: string): DependencyKey {
  return [...scopeKey(scope), requireDependencyId(dependencyId)];
}

function sameBinding(a: RecipientBinding, b: RecipientBinding | undefined): boolean {
  return b !== undefined && a.brandId === b.brandId && a.jid === b.jid && a.aliasId === b.aliasId
    && a.contactId === b.contactId && a.rawContactId === b.rawContactId && a.identityVersion === b.identityVersion;
}

function mutationDigest(actor: TeamPrincipal, input: StoreCommand): string {
  return createHash('sha256').update(JSON.stringify([actor.role, actor.actorId, input])).digest('hex');
}

export class DependencyStore {
  private readonly tasks: TeamCoordinatorRepository;
  private readonly policy: TeamPolicyStore;

  constructor(private readonly db: Database, authority: TeamAuthority,
    private readonly directory: ContactIdentityDirectory, private readonly currentPolicyRevision: CurrentPolicyRevision,
    private readonly clock: () => number = Date.now) {
    this.tasks = new TeamCoordinatorRepository(db);
    this.policy = new TeamPolicyStore(db, authority, directory);
    migrateDependencySchema(db);
  }

  request(actor: TeamPrincipal, raw: RequestDependency): DependencyResult {
    const input = parseDependencyRequest(raw);
    this.requirePrincipal(actor, input);
    if (actor.role !== 'owner') throw new Error('Dependency request requires owner');
    requireCoordinatorForeignKeys(this.db);
    const digest = mutationDigest(actor, input);
    return sqliteTransaction(this.db, 'immediate', () => {
      const now = this.currentTime(input.occurredAt);
      const receipt = this.replay(input, digest);
      if (receipt) return receipt;
      this.requireAcyclicEdge(input);
      const endpoints = this.requireEndpoints(input, now);
      const dependency: Dependency = {
        workspaceId: input.workspaceId, projectId: input.projectId, objectiveId: input.objectiveId,
        dependencyId: input.dependencyId, upstreamTaskId: input.upstreamTaskId, downstreamTaskId: input.downstreamTaskId,
        requiredArtifactId: input.requiredArtifactId, grantId: input.grantId, grantRevision: input.grantRevision,
        policyRevision: input.policyRevision, ...endpoints, state: 'requested', completeness: null,
        artifactEvidenceId: null, receiptEvidenceId: null, revision: 0, changedAt: input.occurredAt,
      };
      this.db.query(`
        INSERT INTO tc_dependencies (
          workspace_id, project_id, objective_id, dependency_id, upstream_task_id, downstream_task_id,
          state, revision, artifact_evidence_id, receipt_evidence_id, record_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'requested', 0, NULL, NULL, ?)
      `).run(...dependencyKey(dependency, dependency.dependencyId), dependency.upstreamTaskId,
        dependency.downstreamTaskId, JSON.stringify(dependency));
      return this.record(actor, input, digest, 'request', dependency);
    });
  }

  advance(actor: TeamPrincipal, raw: AdvanceDependency): DependencyResult {
    const input = parseDependencyAdvance(raw);
    this.requirePrincipal(actor, input);
    requireCoordinatorForeignKeys(this.db);
    const digest = mutationDigest(actor, input);
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.readRecord(input, input.dependencyId);
      if (!current) throw new Error('Scoped dependency not found');
      const now = this.currentTime(input.occurredAt);
      this.requireActor(actor, current, input.kind);
      if (actor.role === 'participant') this.requireUnchangedEndpoints(current, now);
      const receipt = this.replay(input, digest);
      if (receipt) return receipt;
      if (actor.role === 'owner') this.requireUnchangedEndpoints(current, now);
      if (current.revision !== input.expectedRevision || current.revision === Number.MAX_SAFE_INTEGER
        || input.occurredAt < current.changedAt) throw new Error('Dependency revision or timestamp conflict');
      const next = this.next(current, input);
      const changed = this.db.query(`
        UPDATE tc_dependencies SET state = ?, revision = ?, artifact_evidence_id = ?, receipt_evidence_id = ?, record_json = ?
        WHERE workspace_id = ? AND project_id = ? AND objective_id = ? AND dependency_id = ? AND revision = ?
      `).run(next.state, next.revision, next.artifactEvidenceId, next.receiptEvidenceId, JSON.stringify(next),
        ...dependencyKey(next, next.dependencyId), current.revision);
      if (changed.changes !== 1) throw new Error('Dependency revision conflict');
      return this.record(actor, input, digest, input.kind, next);
    });
  }

  read(actor: TeamPrincipal, scope: TaskScope, dependencyId: string): DependencyResult['dependency'] | null {
    if (!this.policy.isTrustedPrincipal(actor) || actor.workspaceId !== scope.workspaceId) return null;
    const current = this.readRecord(scope, dependencyId);
    if (!current) return null;
    if (actor.role === 'owner') return dependencyProjection(current);
    if (actor.role !== 'participant') return null;
    try {
      this.requireUnchangedEndpoints(current, this.currentTime());
      this.requireActor(actor, current, actor.actorId === current.upstreamMemberId ? 'offer' : 'receive');
      return dependencyProjection(current);
    } catch {
      return null;
    }
  }

  private currentTime(occurredAt?: number): number {
    const now = this.clock();
    if (!isEpochMillis(now) || (occurredAt !== undefined && occurredAt > now)) {
      throw new Error('Invalid trusted dependency clock or event timestamp');
    }
    return now;
  }

  private requireUnchangedEndpoints(current: Dependency, now: number): void {
    const live = this.requireEndpoints(current, now);
    if (live.upstreamMemberId !== current.upstreamMemberId || live.downstreamMemberId !== current.downstreamMemberId) {
      throw new Error('Dependency endpoint changed');
    }
  }

  private requirePrincipal(actor: TeamPrincipal, scope: TaskScope): void {
    if (!this.policy.isTrustedPrincipal(actor) || actor.workspaceId !== scope.workspaceId) {
      throw new Error('Dependency principal outside workspace');
    }
  }

  private requireActor(actor: TeamPrincipal, current: Dependency, kind: AdvanceDependency['kind']): void {
    if (kind === 'verify' || kind === 'reopen') {
      if (actor.role !== 'owner') throw new Error('Dependency review requires owner');
      return;
    }
    const endpoint = kind === 'offer' ? current.upstreamMemberId : current.downstreamMemberId;
    const enrollment = this.policy.readEnrollment(current, endpoint);
    if (actor.role !== 'participant' || actor.actorId !== endpoint || !enrollment?.active
      || !sameBinding(enrollment.binding, actor.binding) || !this.liveDirectBinding(enrollment.binding)) {
      throw new Error('Dependency action requires exact verified endpoint');
    }
  }

  private requireEndpoints(edge: Edge, now: number): Endpoints {
    const upstream = this.tasks.getTask(edge, edge.upstreamTaskId);
    const downstream = this.tasks.getTask(edge, edge.downstreamTaskId);
    if (!upstream || !downstream || upstream.state === 'cancelled' || upstream.state === 'proposed'
      || downstream.state === 'cancelled' || downstream.state === 'completed' || downstream.state === 'proposed') {
      throw new Error('Missing, inactive, or foreign dependency endpoint');
    }
    const grant = this.policy.readGrant(edge, edge.grantId);
    if (!grant || grant.ownerId !== this.policy.authority.ownerId || grant.revokedAt !== null
      || grant.mode === 'paused' || grant.revision !== edge.grantRevision || grant.policyRevision !== edge.policyRevision
      || this.currentPolicyRevision({ workspaceId: edge.workspaceId, projectId: edge.projectId }, this.db) !== edge.policyRevision || !grant.actions.includes('request_handoff')
      || now < grant.startsAt || now >= grant.endsAt) throw new Error('Dependency grant is not current');
    for (const memberId of new Set([upstream.assigneeId, downstream.assigneeId])) {
      const enrolled = this.policy.readEnrollment(edge, memberId);
      if (!enrolled?.active || enrolled.transportAccountId !== this.policy.authority.transportAccountId
        || !grant.memberConsent.some(entry => entry.memberId === memberId
          && entry.generation === enrolled.consentGeneration && entry.contactId === enrolled.binding.contactId)
        || !this.liveDirectBinding(enrolled.binding)) throw new Error('Dependency endpoint is not enrolled or granted');
    }
    return { upstreamMemberId: upstream.assigneeId, downstreamMemberId: downstream.assigneeId };
  }

  private liveDirectBinding(binding: RecipientBinding): boolean {
    try {
      if (binding.brandId !== this.policy.authority.brandId) return false;
      const jid = this.directory.revalidateRecipient(binding);
      const live = this.directory.resolve({ brandId: binding.brandId, jid });
      return live?.kind === 'direct' && live.verified && live.version === binding.identityVersion
        && live.contactId === binding.contactId && live.aliasId === binding.aliasId;
    } catch {
      return false;
    }
  }

  private requireAcyclicEdge(edge: Edge): void {
    if (edge.upstreamTaskId === edge.downstreamTaskId) throw new Error('Dependency cycle');
    const key = scopeKey(edge);
    const matches = this.db.query(`
      SELECT 1 FROM tc_dependencies WHERE workspace_id = ? AND project_id = ? AND objective_id = ?
      AND upstream_task_id = ? AND downstream_task_id = ? LIMIT 1
    `).get(...key, edge.upstreamTaskId, edge.downstreamTaskId);
    if (matches !== null) throw new Error('Dependency edge already exists');
    const count = this.db.query<{ total: number }, [string, string, string]>(`
      SELECT count(*) AS total FROM tc_dependencies WHERE workspace_id = ? AND project_id = ? AND objective_id = ?
    `).get(...key)?.total;
    if (count === undefined || count >= MAX_OBJECTIVE_EDGES) throw new Error('Dependency objective edge limit reached');
    const cycle = this.db.query(`
      WITH RECURSIVE reachable(task_id) AS (
        VALUES (?)
        UNION
        SELECT edges.downstream_task_id FROM tc_dependencies edges JOIN reachable
          ON edges.upstream_task_id = reachable.task_id
        WHERE edges.workspace_id = ? AND edges.project_id = ? AND edges.objective_id = ?
      )
      SELECT 1 FROM reachable WHERE task_id = ? LIMIT 1
    `).get(edge.downstreamTaskId, ...key, edge.upstreamTaskId);
    if (cycle !== null) throw new Error('Dependency cycle');
  }

  private next(current: Dependency, input: AdvanceDependency): Dependency {
    const next = { ...current, revision: current.revision + 1, changedAt: input.occurredAt };
    switch (input.kind) {
      case 'offer': {
        if (current.state !== 'requested' && !(current.completeness === 'partial' && input.completeness === 'complete'
          && current.artifactEvidenceId !== input.evidenceId)) throw new Error('Dependency offer out of order');
        const evidence = this.tasks.getEvidence(current, current.upstreamTaskId, input.evidenceId);
        if (!evidence || evidence.kind !== 'artifact' || evidence.authorId !== current.upstreamMemberId
          || evidence.sourceId !== current.requiredArtifactId || evidence.recordedAt > input.occurredAt) {
          throw new Error('Dependency offer requires scoped artifact evidence');
        }
        if (current.artifactEvidenceId !== null) {
          const previous = this.tasks.getEvidence(current, current.upstreamTaskId, current.artifactEvidenceId);
          if (!previous || previous.excerptHash === evidence.excerptHash) throw new Error('Complete handoff requires new artifact proof');
        }
        return { ...next, state: 'available', completeness: input.completeness, artifactEvidenceId: evidence.id, receiptEvidenceId: null };
      }
      case 'receive': {
        if (current.state !== 'available' || current.artifactEvidenceId !== input.artifactEvidenceId) {
          throw new Error('Dependency receipt must identify currently offered artifact');
        }
        const receipt = this.tasks.getEvidence(current, current.downstreamTaskId, input.evidenceId);
        if (!receipt || (receipt.kind !== 'message' && receipt.kind !== 'participant_claim')
          || receipt.authorId !== current.downstreamMemberId || receipt.sourceId !== input.artifactEvidenceId
          || receipt.recordedAt > input.occurredAt) throw new Error('Dependency receipt requires scoped downstream evidence');
        return { ...next, state: 'received', receiptEvidenceId: receipt.id };
      }
      case 'verify':
        if (current.state !== 'received' || current.completeness !== 'complete'
          || current.artifactEvidenceId !== input.artifactEvidenceId || current.receiptEvidenceId !== input.receiptEvidenceId) {
          throw new Error('Dependency review requires the exact complete handoff and downstream receipt');
        }
        return { ...next, state: 'verified' };
      case 'reopen':
        if (current.state !== 'verified') throw new Error('Only a verified dependency can reopen');
        return { ...next, state: 'requested', completeness: null, artifactEvidenceId: null, receiptEvidenceId: null };
      default:
        throw new TypeError('Invalid dependency transition kind');
    }
  }

  private replay(input: StoreCommand, digest: string): DependencyResult | null {
    const row = this.db.query<{ receipt_json: string; input_digest: string }, [string, string]>(`
      SELECT receipt_json, input_digest FROM tc_dependency_events WHERE workspace_id = ? AND mutation_id = ?
    `).get(input.workspaceId, input.mutationId);
    if (!row) return null;
    if (row.input_digest !== digest) throw new Error('Dependency mutation conflict');
    return { status: 'replayed', dependency: dependencyProjection(parseDependency(JSON.parse(row.receipt_json))) };
  }

  private readRecord(scope: TaskScope, dependencyId: string): Dependency | null {
    const row = this.db.query<{ record_json: string }, DependencyKey>(`
      SELECT record_json FROM tc_dependencies WHERE workspace_id = ? AND project_id = ? AND objective_id = ? AND dependency_id = ?
    `).get(...dependencyKey(scope, dependencyId));
    if (!row) return null;
    const record = parseDependency(JSON.parse(row.record_json));
    if (record.workspaceId !== scope.workspaceId || record.projectId !== scope.projectId
      || record.objectiveId !== scope.objectiveId || record.dependencyId !== dependencyId) throw new Error('Invalid dependency scope');
    return record;
  }

  private record(
    actor: TeamPrincipal, input: StoreCommand, digest: string, kind: string, dependency: Dependency,
  ): DependencyResult {
    this.db.query(`
      INSERT INTO tc_dependency_events (
        workspace_id, project_id, objective_id, dependency_id, mutation_id, actor_id,
        kind, revision, occurred_at, input_digest, receipt_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...dependencyKey(dependency, dependency.dependencyId), input.mutationId, actor.actorId, kind,
      dependency.revision, input.occurredAt, digest, JSON.stringify(dependency));
    return { status: 'committed', dependency: dependencyProjection(dependency) };
  }
}
