import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { AutonomousRunBrake } from '../src/agent/run-brake';
import { BudgetPolicyStore } from '../src/ai/budget-policy-store';
import { DecisionQueueStore } from '../src/domain/decision-queues';
import { SecretProposalStore } from '../src/security/secret-proposals';
import { ToolSafeguardAuditLedger } from '../src/security/tool-safeguard-audit';
import { registerControlPlaneRoutes } from '../src/server/control-plane-routes';
import { ProcessLifecycleCoordinator } from '../src/server/lifecycle';

async function readRecord(res: Response): Promise<Record<string, unknown>> {
  const raw: unknown = await res.json();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Expected JSON object response');
  }
  return Object.fromEntries(Object.entries(raw));
}

function setupApp(ownerAllowed: boolean) {
  const app = new Hono();
  const runBrake = new AutonomousRunBrake('default', { consecutiveProviderRefusals: 2 }, 0);
  const budgetPolicies = new BudgetPolicyStore();
  const decisionQueues = new DecisionQueueStore();
  const safeguardAudits = new ToolSafeguardAuditLedger();
  const secretProposals = new SecretProposalStore();

  registerControlPlaneRoutes(app, {
    runBrake,
    budgetPolicies,
    decisionQueues,
    safeguardAudits,
    secretProposals,
    isOwnerSession: () => ownerAllowed,
  });

  return { app, runBrake, budgetPolicies, decisionQueues, safeguardAudits, secretProposals };
}

describe('registerControlPlaneRoutes integration', () => {
  it('denies mutating routes when owner session is missing (403)', async () => {
    const { app } = setupApp(false);
    expect((await app.request('/api/ops/run-brake/reset', { method: 'POST' })).status).toBe(403);
    expect(
      (
        await app.request('/api/costs/budgets', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scopeType: 'workspace', scopeId: 'default', windowKind: 'daily', limitMicroUsd: 100 }),
        })
      ).status,
    ).toBe(403);
    expect((await app.request('/api/decisions/dec_1/resolve', { method: 'POST' })).status).toBe(403);
    expect((await app.request('/api/security/secret-proposals/secp_1/resolve', { method: 'POST' })).status).toBe(403);
  });

  it('serves and mutates run-brake, budgets, decisions, audits, and secret proposals for owner', async () => {
    const { app, runBrake, budgetPolicies, decisionQueues, safeguardAudits, secretProposals } = setupApp(true);

    // Run brake trip + reset
    runBrake.recordOutcome({ runId: 'r1', at: 0, outcome: 'provider_refusal' });
    runBrake.recordOutcome({ runId: 'r2', at: 100, outcome: 'provider_refusal' });
    expect((await readRecord(await app.request('/api/ops/run-brake'))).state).toBe('open');
    expect((await readRecord(await app.request('/api/ops/run-brake/reset', { method: 'POST' }))).state).toBe('closed');

    // Budget policy upsert + incident resolution
    const putRes = await app.request('/api/costs/budgets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scopeType: 'workspace',
        scopeId: 'default',
        windowKind: 'daily',
        limitMicroUsd: 50_000,
        unpricedPolicy: 'block',
      }),
    });
    expect(putRes.status).toBe(200);
    const blocked = budgetPolicies.reserve({
      scopeType: 'workspace',
      scopeId: 'default',
      windowKind: 'daily',
      observedSpendMicroUsd: 0,
      estimatedCostMicroUsd: 1_000,
      isModelPriced: false,
    });
    const incId = blocked.incident?.id;
    expect(incId).toBeDefined();
    const resolveInc = await app.request(`/api/costs/incidents/${incId}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'model priced' }),
    });
    expect(resolveInc.status).toBe(200);

    // Decision queue list + resolve
    const dec = decisionQueues.enqueue({
      sourceKind: 'rule_compaction',
      sourceId: 'cmp_1',
      title: 'Compact workbook',
      createdByType: 'system',
    });
    const decList = await readRecord(await app.request('/api/decisions?queue=rules&status=open'));
    expect(Array.isArray(decList.items) ? decList.items : []).toHaveLength(1);
    expect(decList.counts).toMatchObject({ rules: 1 });
    const decRes = await app.request(`/api/decisions/${dec.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    });
    expect(decRes.status).toBe(200);

    // Safeguard audit filtering
    safeguardAudits.record({
      toolName: 'crm.sync',
      actorType: 'agent',
      actorId: 'copilot',
      policyVersion: 'v1',
      model: 'safeguard-20b',
      status: 'succeeded',
      violation: true,
      findings: ['prompt_injection'],
    });
    const audits = await readRecord(await app.request('/api/security/safeguard-audits?violationsOnly=true'));
    expect(Array.isArray(audits.entries) ? audits.entries : []).toHaveLength(1);

    // Secret proposal resolution scrubs ciphertext
    const prop = secretProposals.propose({
      proposedKey: 'WEBHOOK_SIGNING_KEY',
      targetScope: 'connector',
      justification: 'verify webhooks',
      valueCiphertext: ['enc', 'v1', 'payload'].join(':'),
      proposedByType: 'agent',
      proposedById: 'copilot',
    });
    const propRes = await app.request(`/api/security/secret-proposals/${prop.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    });
    expect(propRes.status).toBe(200);
    const resolvedProp = await readRecord(propRes);
    expect(resolvedProp.status).toBe('approved');
    expect(resolvedProp.valueCiphertext).toBeNull();
  });

  it('registers and cleanly stops EventLoopStallMonitor on ProcessLifecycleCoordinator', async () => {
    const lifecycle = new ProcessLifecycleCoordinator({ timeoutMs: 2_000 });
    lifecycle.registerEventLoopStallMonitor({ intervalMs: 100, thresholdMs: 500 });
    expect(await lifecycle.shutdown('TEST')).toBe(0);
  });

  it('#215: budget routes read and write the same workspace that moderator admission uses', async () => {
    const app = new Hono();
    const budgetPolicies = new BudgetPolicyStore();
    registerControlPlaneRoutes(app, {
      runBrake: new AutonomousRunBrake('shop', { consecutiveProviderRefusals: 2 }, 0),
      budgetPolicies,
      budgetWorkspaceId: 'shop',
      decisionQueues: new DecisionQueueStore(),
      safeguardAudits: new ToolSafeguardAuditLedger(),
      secretProposals: new SecretProposalStore(),
      isOwnerSession: () => true,
    });
    const put = await app.request('/api/costs/budgets', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeType: 'workspace', scopeId: 'shop', windowKind: 'monthly', limitMicroUsd: 500 }),
    });
    expect(put.status).toBe(200);
    expect(await readRecord(put)).toMatchObject({ workspaceId: 'shop', windowKind: 'monthly' });
    const listed = await readRecord(await app.request('/api/costs/budgets'));
    expect(Array.isArray(listed.policies) ? listed.policies.length : 0).toBe(1);
    // The stored policy is the one admission for workspace 'shop' consults.
    const admission = budgetPolicies.admit({ workspaceId: 'shop', accountId: 'shop', spendSince: () => 900, estimatedCostMicroUsd: 0, isModelPriced: true });
    expect(admission).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
  });
});
