import type { Context, Hono } from 'hono';
import type { AutonomousRunBrake } from '../agent/run-brake';
import { BUDGET_AGENT_IDS, budgetStateFromLedger, isBudgetAgentId } from '../ai/budget-policy-store';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type {
  BudgetPolicyStore,
  BudgetScopeType,
  BudgetWindowKind,
} from '../ai/budget-policy-store';
import type { UnpricedUsagePolicy } from '../ai/usage-ledger';
import type {
  DecisionItemStatus,
  DecisionQueueKey,
  DecisionQueueStore,
} from '../domain/decision-queues';
import type {
  SecretProposalStatus,
  SecretProposalStore,
} from '../security/secret-proposals';
import type { ToolSafeguardAuditLedger } from '../security/tool-safeguard-audit';

export interface ControlPlaneRouteDeps {
  runBrake: AutonomousRunBrake;
  budgetPolicies: BudgetPolicyStore;
  /** #215: the workspace that moderator admission budgets under; budget reads and writes use it too. */
  budgetWorkspaceId?: string;
  /** #215: the usage ledger budget state is read from; without it the state list is omitted. */
  usageLedger?: AiUsageLedger;
  decisionQueues: DecisionQueueStore;
  safeguardAudits: ToolSafeguardAuditLedger;
  secretProposals: SecretProposalStore;
  /** Unified owner-session check; defaults to deny on mutations. */
  isOwnerSession?: (c: Context) => boolean;
}

const VALID_SCOPE_TYPES = new Set<string>(['workspace', 'account', 'channel', 'agent']);
const VALID_WINDOW_KINDS = new Set<string>(['daily', 'monthly']);
const VALID_UNPRICED_POLICIES = new Set<string>(['warn', 'block']);
const VALID_QUEUE_KEYS = new Set<string>(['replies', 'spend', 'rules', 'safety', 'tools']);
const VALID_DECISION_STATUSES = new Set<string>(['open', 'approved', 'rejected', 'snoozed', 'dismissed']);
const VALID_DECISION_RESOLUTIONS = new Set<string>(['approved', 'rejected', 'snoozed', 'dismissed']);
const VALID_PROPOSAL_STATUSES = new Set<string>(['pending', 'approved', 'rejected', 'withdrawn', 'expired']);
const VALID_PROPOSAL_RESOLUTIONS = new Set<string>(['approved', 'rejected', 'withdrawn']);

async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  const raw: unknown = await c.req.json().catch(() => ({}));
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return Object.fromEntries(Object.entries(raw));
  }
  return {};
}

function requireOwner(c: Context, deps: ControlPlaneRouteDeps): Response | null {
  if (!deps.isOwnerSession?.(c)) {
    return c.json({ error: 'Owner session required', code: 'owner_required' }, 403);
  }
  return null;
}

function isScopeType(value: unknown): value is BudgetScopeType {
  return typeof value === 'string' && VALID_SCOPE_TYPES.has(value);
}

function isWindowKind(value: unknown): value is BudgetWindowKind {
  return typeof value === 'string' && VALID_WINDOW_KINDS.has(value);
}

function isUnpricedPolicy(value: unknown): value is UnpricedUsagePolicy {
  return typeof value === 'string' && VALID_UNPRICED_POLICIES.has(value);
}

function isQueueKey(value: string | undefined): value is DecisionQueueKey {
  return typeof value === 'string' && VALID_QUEUE_KEYS.has(value);
}

function isDecisionStatus(value: string | undefined): value is DecisionItemStatus {
  return typeof value === 'string' && VALID_DECISION_STATUSES.has(value);
}

function isDecisionResolution(value: unknown): value is Exclude<DecisionItemStatus, 'open'> {
  return typeof value === 'string' && VALID_DECISION_RESOLUTIONS.has(value);
}

function isProposalStatus(value: string | undefined): value is SecretProposalStatus {
  return typeof value === 'string' && VALID_PROPOSAL_STATUSES.has(value);
}

function isProposalResolution(value: unknown): value is 'approved' | 'rejected' | 'withdrawn' {
  return typeof value === 'string' && VALID_PROPOSAL_RESOLUTIONS.has(value);
}

/**
 * Registers Wave 1-3 control-plane routes under the unified owner session
 * (`'default'` workspace scope; no secondary brand/token gates).
 */
export function registerControlPlaneRoutes(app: Hono, deps: ControlPlaneRouteDeps): void {
  // B-01: Autonomous run brake
  app.get('/api/ops/run-brake', (c) => c.json(deps.runBrake.snapshot()));

  app.post('/api/ops/run-brake/reset', (c) => {
    const denied = requireOwner(c, deps);
    if (denied) return denied;
    return c.json(deps.runBrake.reset());
  });

  // B-02: Budget policies & incidents
  app.get('/api/costs/budgets', (c) => {
    const workspaceId = deps.budgetWorkspaceId ?? 'default';
    const ledger = deps.usageLedger;
    return c.json({
      policies: deps.budgetPolicies.listPolicies(workspaceId),
      incidents: deps.budgetPolicies.listIncidents(workspaceId),
      // #215: where each budget stands, from the ledger, including whether it is exhausted.
      ...(ledger ? { state: budgetStateFromLedger(deps.budgetPolicies, ledger, workspaceId) } : {}),
    });
  });

  app.put('/api/costs/budgets', async (c) => {
    const denied = requireOwner(c, deps);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!isScopeType(body.scopeType) || !isWindowKind(body.windowKind)) {
      return c.json({ error: 'Invalid scopeType or windowKind' }, 400);
    }
    const scopeId = typeof body.scopeId === 'string' ? body.scopeId.trim() : '';
    const limitMicroUsd = typeof body.limitMicroUsd === 'number' ? body.limitMicroUsd : NaN;
    if (!scopeId || !Number.isFinite(limitMicroUsd) || limitMicroUsd < 0) {
      return c.json({ error: 'Invalid scopeId or limitMicroUsd' }, 400);
    }
    // #215: an agent budget only means something for an agent that records its own usage.
    if (body.scopeType === 'agent' && !isBudgetAgentId(scopeId)) {
      return c.json({ error: `Unknown agent; one of ${BUDGET_AGENT_IDS.join(', ')}` }, 400);
    }
    const policy = deps.budgetPolicies.upsertPolicy({
      workspaceId: deps.budgetWorkspaceId ?? 'default',
      scopeType: body.scopeType,
      scopeId,
      windowKind: body.windowKind,
      limitMicroUsd,
      warnPercent: typeof body.warnPercent === 'number' ? body.warnPercent : undefined,
      hardStopEnabled: typeof body.hardStopEnabled === 'boolean' ? body.hardStopEnabled : undefined,
      unpricedPolicy: isUnpricedPolicy(body.unpricedPolicy) ? body.unpricedPolicy : undefined,
      isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
    });
    return c.json(policy);
  });

  app.post('/api/costs/incidents/:id/resolve', async (c) => {
    const denied = requireOwner(c, deps);
    if (denied) return denied;
    const body = await readJsonObject(c);
    const note = typeof body.note === 'string' ? body.note : undefined;
    const resolved = deps.budgetPolicies.resolveIncident(c.req.param('id'), note);
    if (!resolved) {
      return c.json({ error: 'Budget incident not found' }, 404);
    }
    return c.json(resolved);
  });

  // A-01: Unified owner decision queues
  app.get('/api/decisions', (c) => {
    const rawQueue = c.req.query('queue');
    const rawStatus = c.req.query('status');
    const items = deps.decisionQueues.list({
      queueKey: isQueueKey(rawQueue) ? rawQueue : undefined,
      status: isDecisionStatus(rawStatus) ? rawStatus : undefined,
    });
    return c.json({ items, counts: deps.decisionQueues.countsByQueue() });
  });

  app.post('/api/decisions/:id/resolve', async (c) => {
    const denied = requireOwner(c, deps);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!isDecisionResolution(body.status)) {
      return c.json({ error: 'Invalid resolution status' }, 400);
    }
    const note = typeof body.note === 'string' ? body.note : undefined;
    const resolved = deps.decisionQueues.resolve(c.req.param('id'), body.status, note);
    if (!resolved) {
      return c.json({ error: 'Decision item not found' }, 404);
    }
    return c.json(resolved);
  });

  // B-04: Contentless safeguard audit ledger
  app.get('/api/security/safeguard-audits', (c) => {
    const violationsOnly = c.req.query('violationsOnly') === 'true';
    const rawLimit = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    return c.json({ entries: deps.safeguardAudits.list({ violationsOnly, limit }) });
  });

  // A-03: Approval-gated secret proposals
  app.get('/api/security/secret-proposals', (c) => {
    const rawStatus = c.req.query('status');
    return c.json({
      proposals: deps.secretProposals.list({
        status: isProposalStatus(rawStatus) ? rawStatus : undefined,
      }),
    });
  });

  app.post('/api/security/secret-proposals/:id/resolve', async (c) => {
    const denied = requireOwner(c, deps);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!isProposalResolution(body.status)) {
      return c.json({ error: 'Invalid resolution status' }, 400);
    }
    const note = typeof body.note === 'string' ? body.note : undefined;
    const resolved = deps.secretProposals.resolve(c.req.param('id'), body.status, note);
    if (!resolved) {
      return c.json({ error: 'Secret proposal not found' }, 404);
    }
    return c.json(resolved);
  });
}
