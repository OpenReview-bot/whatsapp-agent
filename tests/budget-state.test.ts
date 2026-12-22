import { afterEach, describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { AutonomousRunBrake } from '../src/agent/run-brake';
import { BudgetPolicyStore, budgetStateFromLedger, nextWindowStart } from '../src/ai/budget-policy-store';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { DecisionQueueStore } from '../src/domain/decision-queues';
import { MemoryStore } from '../src/domain/memory-store';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { TOOL_TIERS } from '../src/mcp/trifecta-guard';
import { SecretProposalStore } from '../src/security/secret-proposals';
import { ToolSafeguardAuditLedger } from '../src/security/tool-safeguard-audit';
import { registerControlPlaneRoutes } from '../src/server/control-plane-routes';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #215 slice 3 / AC-20: budget exhaustion is visible and the state matches the ledger. */
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const NOW = Date.UTC(2026, 11, 22, 12, 0);
const FLASH_1M = 150_000; // micro-USD for one million flash prompt tokens

function seeded() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const ledger = memoryStore.getUsageLedger();
  const budgets = memoryStore.getBudgetPolicyStore();
  const spend = (agentId: string, at: number) =>
    ledger.record({ accountId: 'shop', agentId, provider: 'fake', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, at);
  return { memoryStore, ledger, budgets, spend };
}

describe('budget state (#215 slice 3)', () => {
  it('reports window spend from the ledger, what remains, status and reset time', () => {
    const { ledger, budgets, spend } = seeded();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 1_000_000, warnPercent: 20 }, NOW);
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'agent', scopeId: 'broadcast', windowKind: 'monthly', limitMicroUsd: 200_000 }, NOW);
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'agent', scopeId: 'team', windowKind: 'daily', limitMicroUsd: 100_000, hardStopEnabled: false }, NOW);
    spend('moderator', NOW - 60_000);
    spend('broadcast', NOW - 3 * 86_400_000); // earlier this month, not today
    spend('broadcast', NOW - 60_000);
    spend('team', NOW - 60_000);
    const byScope = new Map(budgetStateFromLedger(budgets, ledger, 'shop', NOW).map((state) => [`${state.policy.scopeType}:${state.policy.scopeId}`, state]));
    // Workspace daily: today's three records, over the 20% warn line, under the limit.
    expect(byScope.get('workspace:shop')).toMatchObject({ spentMicroUsd: 3 * FLASH_1M, remainingMicroUsd: 1_000_000 - 3 * FLASH_1M, status: 'warning', resetsAt: Date.UTC(2026, 11, 23) });
    // Broadcast monthly: both of its records this month, exhausted.
    expect(byScope.get('agent:broadcast')).toMatchObject({ spentMicroUsd: 2 * FLASH_1M, remainingMicroUsd: 0, status: 'exhausted', resetsAt: Date.UTC(2027, 0, 1) });
    // Team daily with hard stop off: over the limit but only warned.
    expect(byScope.get('agent:team')?.status).toBe('over_limit_warn_only');
    expect(nextWindowStart('monthly', Date.UTC(2026, 11, 31, 23))).toBe(Date.UTC(2027, 0, 1));
  });

  it('inactive policies are left out; an exhausted policy shows its open incident', () => {
    const { ledger, budgets, spend } = seeded();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 1, isActive: false }, NOW);
    expect(budgetStateFromLedger(budgets, ledger, 'shop', NOW)).toEqual([]);
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 1 }, NOW);
    spend('moderator', NOW - 60_000);
    const denied = budgets.admit({ workspaceId: 'shop', accountId: 'shop', spendSince: () => FLASH_1M, estimatedCostMicroUsd: 0, isModelPriced: true }, NOW);
    expect(denied.allowed).toBe(false);
    const [state] = budgetStateFromLedger(budgets, ledger, 'shop', NOW);
    expect(state?.status).toBe('exhausted');
    expect(state?.openIncidents.map((incident) => incident.thresholdType)).toEqual(['hard_stop']);
  });

  it('GET /api/costs/budgets carries the same state', async () => {
    const { ledger, budgets, spend } = seeded();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 100_000 }, NOW);
    spend('moderator', Date.now() - 1000);
    const app = new Hono();
    registerControlPlaneRoutes(app, {
      runBrake: new AutonomousRunBrake('shop', { consecutiveProviderRefusals: 2 }, 0),
      budgetPolicies: budgets, budgetWorkspaceId: 'shop', usageLedger: ledger,
      decisionQueues: new DecisionQueueStore(), safeguardAudits: new ToolSafeguardAuditLedger(), secretProposals: new SecretProposalStore(),
      isOwnerSession: () => true,
    });
    const body: unknown = await (await app.request('/api/costs/budgets')).json();
    expect(body).toMatchObject({ state: [{ spentMicroUsd: FLASH_1M, status: 'exhausted', remainingMicroUsd: 0 }] });
    // Without a ledger the route answers as before, with no state list.
    const plain = new Hono();
    registerControlPlaneRoutes(plain, {
      runBrake: new AutonomousRunBrake('shop', { consecutiveProviderRefusals: 2 }, 0),
      budgetPolicies: new BudgetPolicyStore(), decisionQueues: new DecisionQueueStore(),
      safeguardAudits: new ToolSafeguardAuditLedger(), secretProposals: new SecretProposalStore(),
    });
    expect(await (await plain.request('/api/costs/budgets')).json()).toEqual({ policies: [], incidents: [] });
  });

  it('whatsapp_get_budget_state reads the same state over MCP, read tier, and usage summary reads the durable ledger', async () => {
    const { memoryStore, budgets, spend } = seeded();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'agent', scopeId: 'moderator', windowKind: 'daily', limitMicroUsd: 1_000_000 }, NOW);
    spend('moderator', Date.now() - 1000);
    const server = createWhatsAppMcpServer({
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      whatsappClient: new WhatsAppSocketClient(),
      budgetWorkspaceId: 'shop',
      readOnly: true,
    });
    const mcp = new Client({ name: 'budget-state-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    const read = async (name: string) => {
      const response = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: {} }));
      const item = response.content[0];
      const parsed: unknown = JSON.parse(item?.type === 'text' ? item.text : '{}');
      return parsed;
    };
    expect(await read('whatsapp_get_budget_state')).toMatchObject({
      workspaceId: 'shop', durable: true,
      state: [{ policy: { scopeType: 'agent', scopeId: 'moderator' }, spentMicroUsd: FLASH_1M, status: 'ok' }],
    });
    expect(await read('whatsapp_get_usage_summary')).toMatchObject({ summary: { totalRequests: 1, totalMicroUsd: FLASH_1M } });
    expect(TOOL_TIERS.whatsapp_get_budget_state?.tier).toBe('read');
    await mcp.close();
    await server.close();
  });
});
