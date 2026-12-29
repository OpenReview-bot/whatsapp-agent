/**
 * #948: the owner-facing view of the operating limits in force - the outbound budget, the
 * per-chat autopilot reply cap, and the budget policies - with what is left of each. Read-only:
 * the route takes facts other modules already computed and returns them, and nothing here can
 * pause, resume, reset or raise a limit.
 */
import type { Hono } from 'hono';
import { budgetStateFromLedger } from '../ai/budget-policy-store';
import { buildOperatingLimits, type SendsFacts } from '../domain/operating-limits';
import { resolveAutopilotReplyCap } from '../startup/agent-options';
import type { ApiDependencies } from './api';

export interface OwnerLimitsRouteContext {
  /** The live outbound gate's health, the same read the status route serves. */
  outboundHealth: () => SendsFacts;
}

export type OwnerLimitsRouteDeps = Pick<ApiDependencies, 'memoryStore'> &
  Partial<Pick<ApiDependencies, 'budgetPolicies' | 'usageLedger' | 'budgetWorkspaceId'>>;

export function registerOwnerLimitsRoutes(app: Hono, deps: OwnerLimitsRouteDeps, context: OwnerLimitsRouteContext): void {
  app.get('/api/owner/limits', (c) => {
    // #973: a budget policy only means something with a ledger to read the spend from. Without
    // one this runtime cannot read budget standing, which is null - not an empty list, which
    // would read as "the owner has no policies".
    const budgets = deps.budgetPolicies && deps.usageLedger
      ? budgetStateFromLedger(deps.budgetPolicies, deps.usageLedger, deps.budgetWorkspaceId ?? 'default')
      : null;
    return c.json(buildOperatingLimits({
      asOf: Date.now(),
      sends: context.outboundHealth(),
      cap: resolveAutopilotReplyCap({}),
      drafts: deps.memoryStore.getPendingDrafts(),
      budgets,
    }));
  });
}
