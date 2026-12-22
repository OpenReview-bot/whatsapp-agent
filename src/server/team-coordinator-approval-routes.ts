import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { TeamApprovalStore, type ApprovalDecision } from '../agent/team-coordinator/approval-store';
import { isEpochMillis, isTeamCoordinatorId } from '../agent/team-coordinator/contracts';
import { isTeamTextInput, teamApprovalDigest, type TeamTextInput } from '../agent/team-coordinator/delivery';
import type { TeamPolicyRuntime } from '../agent/team-coordinator/policy';
import type { TeamAuthority } from '../agent/team-coordinator/policy-store';
import { isRecord, sqliteTransaction } from '../domain/sqlite-values';
import type { ContactIdentityDirectory } from '../identity/contact-directory';

type DashboardOwner = Readonly<{ workspaceId: string; actorId: string }>;
type OwnerProject = DashboardOwner & Readonly<{ projectId: string }>;
type ApprovalScope = OwnerProject & Readonly<{ approvalId: string }>;

export interface TeamCoordinatorApprovalRoutes {
  readonly database: Database;
  readonly directory: ContactIdentityDirectory;
  readonly authority: TeamAuthority;
  /** Host mapping of the credential validated by registerDashboardAuth, never from the request body. */
  readonly dashboardOwner: DashboardOwner;
  readonly now?: () => number;
  /** Authorize the exact project with host-owned state on the provided transaction. */
  readonly canDecideProject: (scope: OwnerProject, db: Database) => boolean;
  /** Load the original proposal and current policy facts from trusted state; never construct it from the request digest. */
  readonly resolveApproval: (scope: ApprovalScope, db: Database, now: number) => {
    input: TeamTextInput;
    runtime: Omit<TeamPolicyRuntime, 'now'>;
  } | undefined;
  /** Runs after a decision is committed, outside the transaction (e.g. to release an approved send). Must not throw. */
  readonly onDecided?: (approvalId: string, state: 'approved' | 'rejected', now: number) => void;
}

const PATH = '/api/team-coordinator/v1/approvals/:id/decide';
const MAX_BODY_BYTES = 1024;
const FIELDS = new Set(['projectId', 'digest', 'mutationId', 'expectedRevision', 'decision']);

async function parseDecision(request: Request): Promise<(ApprovalDecision & { projectId: string; digest: string }) | undefined> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '') || !request.body) return undefined;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let count = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (count + chunk.value.byteLength > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      bytes.set(chunk.value, count);
      count += chunk.value.byteLength;
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || Object.keys(data).length !== FIELDS.size
      || !Object.keys(data).every(field => FIELDS.has(field))
      || !isTeamCoordinatorId(data.projectId) || !isTeamCoordinatorId(data.mutationId)
      || typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest)
      || typeof data.expectedRevision !== 'number' || !Number.isSafeInteger(data.expectedRevision) || data.expectedRevision < 0
      || (data.decision !== 'approve' && data.decision !== 'reject')) return undefined;
    // All accepted values are scalars. Count the decoded object's syntactic keys to reject duplicate members.
    let members = 0;
    for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"/gu)) {
      if (/^\s*:/.test(raw.slice(token.index + token[0].length))) members++;
    }
    if (members !== FIELDS.size) return undefined;
    return { projectId: data.projectId, digest: data.digest, mutationId: data.mutationId,
      expectedRevision: data.expectedRevision, decision: data.decision };
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

/** Only explicitly registered host configurations can resolve decisions; this does not mount the route in the app. */
export function registerTeamCoordinatorApprovalRoutes(
  app: Hono,
  isVerifiedDashboardOwner: (context: Context) => boolean,
  configuration?: TeamCoordinatorApprovalRoutes,
): TeamApprovalStore | undefined {
  const config = configuration && Object.freeze({ ...configuration });
  const owner = config && Object.freeze({ ...config.dashboardOwner });
  const approvals = config && owner && isTeamCoordinatorId(owner.actorId) && isTeamCoordinatorId(owner.workspaceId)
    && config.authority.ownerId === owner.actorId && config.authority.workspaceId === owner.workspaceId
    ? new TeamApprovalStore(config.database, config.authority, config.directory) : undefined;

  app.post(PATH, async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!config || !owner || !approvals) return c.json({ error: 'TEAM_APPROVAL_UNAVAILABLE' }, 503);
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);

    const approvalId = c.req.param('id');
    if (!isTeamCoordinatorId(approvalId) || new URL(c.req.url).search) return c.json({ error: 'INVALID_TEAM_APPROVAL_DECISION' }, 400);
    const command = await parseDecision(c.req.raw);
    if (!command) return c.json({ error: 'INVALID_TEAM_APPROVAL_DECISION' }, 400);
    try {
      const receipt = sqliteTransaction(config.database, 'immediate', () => {
        const project = Object.freeze({ ...owner, projectId: command.projectId });
        if (!Object.is(config.canDecideProject(project, config.database), true)) return undefined;
        const now = config.now?.() ?? Date.now();
        if (!isEpochMillis(now)) throw new Error('Invalid approval clock');
        const resolved = config.resolveApproval(Object.freeze({ ...project, approvalId }), config.database, now);
        if (!resolved || !isTeamTextInput(resolved.input) || resolved.input.team.approvalId !== approvalId
          || resolved.input.team.workspaceId !== project.workspaceId || resolved.input.team.projectId !== project.projectId
          || teamApprovalDigest(resolved.input) !== command.digest) return undefined;
        const { mutationId, expectedRevision, decision } = command;
        const result = approvals.decide({ ...owner, role: 'owner' }, resolved.input,
          { mutationId, expectedRevision, decision }, { ...resolved.runtime, now });
        return { id: result.id, state: result.state, revision: result.revision, resolvedAt: result.resolvedAt, now };
      });
      if (!receipt) return c.json({ error: 'TEAM_APPROVAL_NOT_FOUND' }, 404);
      const { now, ...view } = receipt;
      if (view.state === 'approved' || view.state === 'rejected') {
        config.onDecided?.(approvalId, view.state, now);
      }
      return c.json(view);
    } catch (error: unknown) {
      if (error instanceof Error && error.message === 'Coordinator approval unavailable') {
        return c.json({ error: 'TEAM_APPROVAL_NOT_FOUND' }, 404);
      }
      if (error instanceof Error && error.message === 'Coordinator approval conflict') {
        return c.json({ error: 'TEAM_APPROVAL_CONFLICT' }, 409);
      }
      return c.json({ error: 'TEAM_APPROVAL_UNAVAILABLE' }, 503);
    }
  });
  return approvals;
}
