import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { AutonomousRunBrake } from '../src/agent/run-brake';
import { BUDGET_AGENT_IDS } from '../src/ai/budget-policy-store';
import { BudgetDeniedError, meterProvider } from '../src/ai/metered-provider';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { classifyLlmError, userTextMessage } from '../src/ai/providers/llm-provider';
import { DecisionQueueStore } from '../src/domain/decision-queues';
import { MemoryStore } from '../src/domain/memory-store';
import { SecretProposalStore } from '../src/security/secret-proposals';
import { ToolSafeguardAuditLedger } from '../src/security/tool-safeguard-audit';
import { registerControlPlaneRoutes } from '../src/server/control-plane-routes';

/** #215 slice 2: per-agent budget admission and usage recording at the provider seam. */
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const NOW = Date.UTC(2026, 11, 22, 12, 0);

function setup() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  let calls = 0;
  const base = createFakeLlmProvider(async () => {
    calls += 1;
    return { text: 'ok', toolCalls: [], usage: { promptTokens: 1_000_000, candidatesTokens: 0 }, modelId: 'gemini-2.5-flash' };
  });
  const ledger = memoryStore.getUsageLedger();
  const budgets = memoryStore.getBudgetPolicyStore();
  const meter = (agentId: 'broadcast' | 'team') => meterProvider(base, { agentId, workspaceId: 'shop', ledger, budgets, now: () => NOW });
  return { base, ledger, budgets, meter, calls: () => calls };
}

describe('metered provider (#215 slice 2)', () => {
  it('records each call under its agent id and releases its reservations', async () => {
    const { ledger, budgets, meter, calls } = setup();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'agent', scopeId: 'broadcast', windowKind: 'daily', limitMicroUsd: 1_000_000 }, NOW);
    const result = await meter('broadcast').generate([userTextMessage('hi')], { model: 'gemini-2.5-flash' });
    expect(result.text).toBe('ok');
    expect(calls()).toBe(1);
    expect(ledger.listRecent(1)[0]).toMatchObject({ accountId: 'shop', agentId: 'broadcast', model: 'gemini-2.5-flash', costMicroUsd: 150_000 });
    expect(budgets.listPolicies('shop')[0]?.reservedMicroUsd).toBe(0);
  });

  it('an exhausted agent budget stops the call before the provider with a typed, terminal error', async () => {
    const { ledger, budgets, meter, calls } = setup();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'agent', scopeId: 'broadcast', windowKind: 'daily', limitMicroUsd: 100_000 }, NOW);
    ledger.record({ accountId: 'shop', agentId: 'broadcast', provider: 'fake', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, NOW - 1000);
    let caught: unknown;
    try {
      await meter('broadcast').generate([userTextMessage('hi')], { model: 'gemini-2.5-flash' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BudgetDeniedError);
    expect(caught).toMatchObject({ agentId: 'broadcast', code: 'budget_exhausted' });
    expect(classifyLlmError(caught)).toBe('terminal');
    expect(calls()).toBe(0);
  });

  it('an agent policy counts only that agent\'s spend; the workspace policy counts everyone\'s', async () => {
    const { ledger, budgets, meter, calls } = setup();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'agent', scopeId: 'team', windowKind: 'daily', limitMicroUsd: 100_000 }, NOW);
    // Another agent spent heavily today; the team agent's own budget is untouched.
    ledger.record({ accountId: 'shop', agentId: 'moderator', provider: 'fake', model: 'gemini-2.5-flash', promptTokens: 5_000_000, completionTokens: 0 }, NOW - 1000);
    await meter('team').generate([userTextMessage('hi')], { model: 'gemini-2.5-flash' });
    expect(calls()).toBe(1);
    // A workspace cap sees all agents together and now stops the team agent too.
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'monthly', limitMicroUsd: 500_000 }, NOW);
    let denied = false;
    await meter('team').generate([userTextMessage('hi')], { model: 'gemini-2.5-flash' }).catch((error: unknown) => { denied = error instanceof BudgetDeniedError; });
    expect(denied).toBe(true);
    expect(calls()).toBe(1);
  });

  it('everything else passes through to the wrapped provider', () => {
    const { base, meter } = setup();
    const metered = meter('team');
    expect(metered.id).toBe(base.id);
    expect(metered.models).toBe(base.models);
    expect(metered.fallbackChainFor('gemini-2.5-flash')).toEqual(base.fallbackChainFor('gemini-2.5-flash'));
  });

  it('owner routes accept a budget for a known agent and refuse an unknown one', async () => {
    const { budgets } = setup();
    const app = new Hono();
    registerControlPlaneRoutes(app, {
      runBrake: new AutonomousRunBrake('shop', { consecutiveProviderRefusals: 2 }, 0),
      budgetPolicies: budgets, budgetWorkspaceId: 'shop',
      decisionQueues: new DecisionQueueStore(), safeguardAudits: new ToolSafeguardAuditLedger(), secretProposals: new SecretProposalStore(),
      isOwnerSession: () => true,
    });
    const put = (scopeId: string) => app.request('/api/costs/budgets', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeType: 'agent', scopeId, windowKind: 'daily', limitMicroUsd: 1000 }),
    });
    expect((await put('broadcast')).status).toBe(200);
    expect((await put('mystery-agent')).status).toBe(400);
    expect(BUDGET_AGENT_IDS).toContain('moderator');
  });

  it('a record without an agent id counts toward the workspace and toward no agent', () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    const ledger = memoryStore.getUsageLedger();
    ledger.record({ accountId: 'shop', provider: 'fake', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, NOW);
    // An untagged record counts toward workspace spend but toward no agent.
    expect(ledger.getAccountSpendMicroUsd('shop')).toBe(150_000);
    expect(ledger.getAccountSpendMicroUsd('shop', { agentId: 'moderator' })).toBe(0);
  });
});
