import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetPolicyStore, budgetWindowStart } from '../src/ai/budget-policy-store';
import { Database } from 'bun:sqlite';
import { AiUsageLedger } from '../src/ai/usage-ledger';
import { MemoryStore } from '../src/domain/memory-store';

/** #215 slice 1: budget state matches a durable ledger across restarts, and windows are real. */
const dirs: string[] = [];
const open: MemoryStore[] = [];
afterEach(() => {
  for (const store of open.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'budget-215-'));
  dirs.push(dir);
  return join(dir, 'fable_whatsapp.db');
}

function openStore(path: string): MemoryStore {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: path });
  open.push(store);
  return store;
}

const strip = (records: ReturnType<AiUsageLedger['listRecent']>) => records.map(({ id: _id, ...rest }) => rest);
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 22, 15, 0);

describe('durable budget ledger (#215)', () => {
  it('policies and incidents survive a restart; in-flight reservations do not', () => {
    const path = dbPath();
    const first = openStore(path);
    const budgets = first.getBudgetPolicyStore();
    const policy = budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 1_000, warnPercent: 50 }, NOW);
    const denied = budgets.reserve({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', observedSpendMicroUsd: 1_500, estimatedCostMicroUsd: 0, isModelPriced: true }, NOW);
    expect(denied).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
    const held = budgets.reserve({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', observedSpendMicroUsd: 0, estimatedCostMicroUsd: 300, isModelPriced: true }, NOW);
    expect(held.allowed).toBe(true);
    expect(budgets.listPolicies('shop')[0]?.reservedMicroUsd).toBe(300);
    const incidentId = denied.incident?.id ?? '';
    budgets.resolveIncident(incidentId, 'raised the limit', NOW + 1);
    first.close();
    open.pop();

    const reopened = openStore(path).getBudgetPolicyStore();
    const [restored] = reopened.listPolicies('shop');
    expect(restored).toMatchObject({ id: policy.id, limitMicroUsd: 1_000, warnPercent: 50, hardStopEnabled: true, unpricedPolicy: 'block', isActive: true });
    // The reservation belonged to a turn that the restart ended.
    expect(restored?.reservedMicroUsd).toBe(0);
    const incident = reopened.listIncidents('shop').find((entry) => entry.id === incidentId);
    expect(incident).toMatchObject({ thresholdType: 'hard_stop', status: 'resolved', resolutionNote: 'raised the limit', resolvedAt: NOW + 1 });
    // Updating the policy keeps its id rather than creating a second row.
    reopened.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 2_000 }, NOW + 2);
    expect(reopened.listPolicies('shop').map((entry) => [entry.id, entry.limitMicroUsd])).toEqual([[policy.id, 2_000]]);
  });

  it('usage spend survives a restart and the memory bound never lowers it', () => {
    const path = dbPath();
    const first = openStore(path);
    const ledger = first.getUsageLedger();
    expect(ledger.isDurable()).toBe(true);
    for (let index = 0; index < 30; index++) {
      ledger.record({ accountId: 'shop', provider: 'google', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, NOW + index);
    }
    const before = ledger.getAccountSpendMicroUsd('shop');
    expect(before).toBe(30 * 150_000);
    first.close();
    open.pop();
    const again = openStore(path).getUsageLedger();
    expect(again.getAccountSpendMicroUsd('shop')).toBe(before);
    expect(again.summary('shop')).toMatchObject({ totalRequests: 30, totalMicroUsd: before, totalPromptTokens: 30_000_000 });
    expect(again.listRecent(5, 'shop').length).toBe(5);
    // A bounded in-memory ledger would evict; the durable one counts everything.
    const bounded = new AiUsageLedger(10);
    for (let index = 0; index < 30; index++) {
      bounded.record({ accountId: 'shop', provider: 'google', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, NOW + index);
    }
    expect(bounded.getAccountSpendMicroUsd('shop')).toBeLessThan(before);
  });

  it('a daily window counts only today\'s spend, a monthly one only this month\'s', () => {
    const store = openStore(':memory:');
    const ledger = store.getUsageLedger();
    const record = (at: number) => ledger.record({ accountId: 'shop', provider: 'google', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, at);
    record(NOW - 40 * DAY); // last month
    record(NOW - DAY); // yesterday
    record(NOW - 60_000); // today
    expect(budgetWindowStart('daily', NOW)).toBe(Date.UTC(2026, 11, 22));
    expect(budgetWindowStart('monthly', NOW)).toBe(Date.UTC(2026, 11, 1));
    expect(ledger.getAccountSpendMicroUsd('shop', { since: budgetWindowStart('daily', NOW) })).toBe(150_000);
    expect(ledger.getAccountSpendMicroUsd('shop', { since: budgetWindowStart('monthly', NOW) })).toBe(300_000);
    expect(ledger.getAccountSpendMicroUsd('shop')).toBe(450_000);
  });

  it('durable and in-memory ledgers agree on records, accounting and summaries', () => {
    const store = openStore(':memory:');
    const durable = store.getUsageLedger();
    const memory = new AiUsageLedger();
    for (const ledger of [durable, memory]) {
      const first = ledger.record({ accountId: 'shop', provider: 'google', model: 'gemini-2.5-pro', promptTokens: 10, completionTokens: 20, executionDeliveryId: 'd1', accountingStatus: 'pending', promptVersionIds: ['pv-1'] }, NOW);
      // The same delivery id is recorded once.
      expect(ledger.record({ accountId: 'shop', provider: 'google', model: 'gemini-2.5-pro', promptTokens: 10, completionTokens: 20, executionDeliveryId: 'd1' }, NOW).id).toBe(first.id);
      ledger.record({ accountId: 'shop', provider: 'local', model: 'rules-v1', promptTokens: null, completionTokens: null, billingType: 'local' }, NOW + 1);
      ledger.record({ accountId: 'other', provider: 'google', model: 'unpriced-x', promptTokens: 5, completionTokens: null }, NOW + 2);
      expect(ledger.listPendingAccounting().map((entry) => entry.id)).toEqual([first.id]);
      expect(ledger.markAccountingResult(first.id, 'failed', 'timeout')).toMatchObject({ accountingStatus: 'failed', accountingAttempts: 2, accountingLastError: 'timeout' });
      expect(ledger.markAccountingResult(first.id, 'recorded')?.accountingLastError).toBeUndefined();
    }
    expect(durable.summary()).toEqual(memory.summary());
    expect(durable.summary('shop')).toEqual(memory.summary('shop'));
    expect(strip(durable.listRecent(10))).toEqual(strip(memory.listRecent(10)));
    expect(durable.getAccountSpendMicroUsd('shop', { billedOnly: true })).toBe(memory.getAccountSpendMicroUsd('shop', { billedOnly: true }));
  });

  it('one budget store serves admission and the owner routes', () => {
    const store = openStore(':memory:');
    expect(store.getBudgetPolicyStore()).toBe(store.getBudgetPolicyStore());
    expect(store.getUsageLedger()).toBe(store.getUsageLedger());
    expect(new BudgetPolicyStore().listPolicies()).toEqual([]);
  });

  it('admission checks workspace and account policies in daily and monthly windows, all or none', () => {
    const budgets = new BudgetPolicyStore();
    const spend: Record<string, number> = { daily: 0, monthly: 0 };
    const spendSince = (since: number) => (since === budgetWindowStart('daily', NOW) ? spend.daily ?? 0 : spend.monthly ?? 0);
    const admit = (estimatedCostMicroUsd = 100) => budgets.admit({ workspaceId: 'shop', accountId: 'shop', spendSince, estimatedCostMicroUsd, isModelPriced: true }, NOW);
    // No applicable policy: allowed with nothing held.
    expect(admit()).toEqual({ allowed: true, reservationIds: [] });
    // A monthly-only workspace policy gates on this month's spend, not today's.
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'monthly', limitMicroUsd: 1_000 }, NOW);
    spend.daily = 0;
    spend.monthly = 1_200;
    expect(admit()).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
    spend.monthly = 100;
    // An account policy applies too; when it denies, the workspace reservation already taken is released.
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'account', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 50 }, NOW);
    const denied = admit();
    expect(denied).toMatchObject({ allowed: false, reason: 'budget_exhausted', reservationIds: [] });
    expect(budgets.listPolicies('shop').every((policy) => policy.reservedMicroUsd === 0)).toBe(true);
    // Both fit: both hold a reservation, released together afterwards.
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'account', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 10_000 }, NOW);
    const allowed = admit();
    expect(allowed.allowed).toBe(true);
    expect(allowed.reservationIds.length).toBe(2);
    for (const id of allowed.reservationIds) budgets.releaseReservation(id, NOW);
    expect(budgets.listPolicies('shop').every((policy) => policy.reservedMicroUsd === 0)).toBe(true);
    // A policy for another account never applies to this one.
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'account', scopeId: 'other-brand', windowKind: 'daily', limitMicroUsd: 1 }, NOW);
    expect(admit().allowed).toBe(true);
  });

  it('a failed incident write leaves the cached incident unchanged', () => {
    const store = openStore(':memory:');
    const budgets = store.getBudgetPolicyStore();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 10 }, NOW);
    const denied = budgets.reserve({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', observedSpendMicroUsd: 50, estimatedCostMicroUsd: 0, isModelPriced: true }, NOW);
    const incidentId = denied.incident?.id ?? '';
    expect(incidentId).toMatch(/^binc_[0-9a-f-]{36}$/);
    // Simulate the database refusing writes.
    const raw: unknown = Reflect.get(budgets, 'db');
    if (!raw || typeof raw !== 'object') throw new Error('durable store expected');
    Reflect.set(budgets, 'db', { query: () => ({ run: () => { throw new Error('disk full'); } }) });
    expect(() => budgets.resolveIncident(incidentId, 'note', NOW + 1)).toThrow('disk full');
    expect(budgets.listIncidents('shop').find((entry) => entry.id === incidentId)?.status).toBe('open');
    Reflect.set(budgets, 'db', raw);
  });
});

describe('incidents older than the cached window (#890)', () => {
  it('a repeat breach updates the old open incident, and resolve still finds it', () => {
    const path = dbPath();
    const first = openStore(path);
    const budgets = first.getBudgetPolicyStore();
    budgets.upsertPolicy({ workspaceId: 'shop', scopeType: 'workspace', scopeId: 'shop', windowKind: 'daily', limitMicroUsd: 1_000 }, NOW);
    const breach = { workspaceId: 'shop', scopeType: 'workspace' as const, scopeId: 'shop', windowKind: 'daily' as const, estimatedCostMicroUsd: 0, isModelPriced: true };
    const oldId = budgets.reserve({ ...breach, observedSpendMicroUsd: 1_500 }, NOW).incident?.id ?? '';
    expect(oldId).not.toBe('');
    first.close();
    open.pop();

    // 1,000 newer incidents fill the window that a restart loads into memory.
    const raw = new Database(path);
    const insert = raw.query(`INSERT INTO budget_incidents (id, workspace_id, policy_id, threshold_type, limit_micro_usd, observed_micro_usd, status, created_at)
      VALUES (?, 'other', ?, 'warn', 1, 1, 'resolved', ?)`);
    raw.transaction(() => {
      for (let i = 0; i < 1_000; i++) insert.run(`binc_filler_${i}`, `bpol_filler_${i}`, NOW + 1 + i);
    })();
    raw.close();

    const reopened = openStore(path).getBudgetPolicyStore();
    const repeat = reopened.reserve({ ...breach, observedSpendMicroUsd: 1_800 }, NOW + 5_000);
    expect(repeat.incident).toMatchObject({ id: oldId, observedMicroUsd: 1_800, status: 'open' });
    expect(reopened.listIncidents('shop', 'open').map((incident) => incident.id)).toEqual([oldId]);
    expect(reopened.resolveIncident(oldId, 'raised the limit', NOW + 6_000)).toMatchObject({ id: oldId, status: 'resolved' });
    expect(reopened.listIncidents('shop', 'open')).toEqual([]);
  });
});

const admitTenant = (budgets: BudgetPolicyStore, spent: number, at: number) => budgets.admit({
  workspaceId: 'salla_1', accountId: 'salla_1', spendSince: () => spent, estimatedCostMicroUsd: 0, isModelPriced: true,
}, at);

describe('policies written by another process (docs/salla/04 §5)', () => {
  it('applies a ceiling another connection writes once the refresh window passes', () => {
    const path = dbPath();
    const running = new Database(path);
    const other = new Database(path);
    try {
      const budgets = new BudgetPolicyStore({ db: running });
      expect(admitTenant(budgets, 5_000, NOW).allowed).toBe(true);
      new BudgetPolicyStore({ db: other }).upsertPolicy({
        workspaceId: 'salla_1', scopeType: 'workspace', scopeId: 'salla_1', windowKind: 'monthly', limitMicroUsd: 1_000,
      }, NOW);
      expect(admitTenant(budgets, 5_000, NOW + 1_000).allowed).toBe(true);
      expect(admitTenant(budgets, 5_000, NOW + 6_000)).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
      new BudgetPolicyStore({ db: other }).upsertPolicy({
        workspaceId: 'salla_1', scopeType: 'workspace', scopeId: 'salla_1', windowKind: 'monthly', limitMicroUsd: 10_000,
      }, NOW + 7_000);
      expect(admitTenant(budgets, 5_000, NOW + 12_000).allowed).toBe(true);
    } finally {
      running.close();
      other.close();
    }
  });
});
