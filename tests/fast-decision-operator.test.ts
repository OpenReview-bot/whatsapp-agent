import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { FastDecisionStore } from '../src/ai/fast-decision/observation-store';
import {
  applyFastDecisionStateChange,
  buildFastDecisionOperatorCards,
  FastDecisionRunner,
} from '../src/ai/fast-decision/runner';
import { replayFastDecisions, REPLAY_FIXTURES } from '../src/ai/fast-decision/replay';
import { FAST_DECISION_TASKS } from '../src/ai/fast-decision/tasks';
import { registerOpsSecurityRoutes } from '../src/server/ops-security-routes';
import { AiUsageLedger } from '../src/ai/usage-ledger';
import { AiTrafficRadar } from '../src/server/ai-traffic-radar';
import { MemoryStore } from '../src/domain/memory-store';
import { testDataDir } from './helpers/test-data-dir';

function freshStore(): FastDecisionStore {
  return new FastDecisionStore(new Database(':memory:'));
}

function observeOnlyTasks() {
  const tasks = [];
  for (const task of FAST_DECISION_TASKS) {
    tasks.push(task.id === 'model_route' ? { ...task, observeOnly: true } : task);
  }
  return tasks;
}

function buildApp(owner = true) {
  const app = new Hono();
  const memoryStore = new MemoryStore({ dataDir: testDataDir(`fd-api-${Math.random().toString(36).slice(2)}`) });
  registerOpsSecurityRoutes(app, {
    memoryStore,
    usageLedger: new AiUsageLedger(),
    trafficRadar: new AiTrafficRadar(),
    isOwnerSession: () => owner,
    fastDecisionRunner: new FastDecisionRunner({ store: memoryStore.getFastDecisionStore(), jevConfigured: () => true }),
  });
  return { app, memoryStore };
}

function taskCards(body: unknown): Array<{ id: string; effectiveState: string }> {
  if (typeof body !== 'object' || body === null || !('tasks' in body) || !Array.isArray(body.tasks)) {
    throw new Error('unexpected fast-decisions body');
  }
  return body.tasks.filter((task): task is { id: string; effectiveState: string } =>
    typeof task === 'object' && task !== null && 'id' in task && 'effectiveState' in task);
}

describe('promotion state changes (#456)', () => {
  it('requires explicit confirmation', () => {
    const store = freshStore();
    const result = applyFastDecisionStateChange(store, 'model_route', { state: 'deciding' }, { jevConfigured: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('confirmation_required');
    expect(store.getTaskState('model_route')).toBeUndefined();
  });

  it('refuses deciding for observe-only tasks', () => {
    const store = freshStore();
    const result = applyFastDecisionStateChange(
      store,
      'model_route',
      { state: 'deciding', confirm: true, acknowledgeBlockers: true },
      { jevConfigured: true, tasks: observeOnlyTasks() },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('observe_only');
  });

  it('refuses unknown tasks and invalid states', () => {
    const store = freshStore();
    const unknown = applyFastDecisionStateChange(store, 'nope', { state: 'deciding', confirm: true }, { jevConfigured: true });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe('unknown_task');
    const invalid = applyFastDecisionStateChange(store, 'model_route', { state: 'banana', confirm: true }, { jevConfigured: true });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.code).toBe('invalid_state');
  });

  it('shows blockers and requires acknowledgement before promotion', () => {
    const store = freshStore();
    const blocked = applyFastDecisionStateChange(store, 'model_route', { state: 'deciding', confirm: true }, { jevConfigured: true });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe('blockers_unacknowledged');
      expect(blocked.blockers).toContain('insufficient_observations');
    }
    const promoted = applyFastDecisionStateChange(
      store,
      'model_route',
      { state: 'deciding', confirm: true, acknowledgeBlockers: true, reason: 'owner reviewed replay evidence' },
      { jevConfigured: true },
    );
    expect(promoted.ok).toBe(true);
    expect(store.getTaskState('model_route')?.state).toBe('deciding');
    expect(store.getTaskState('model_route')?.reason).toBe('owner reviewed replay evidence');
  });

  it('demotion to observing or off needs confirmation but no blocker acknowledgement', () => {
    const store = freshStore();
    store.setTaskState('model_route', 'deciding', { updatedBy: 'owner' });
    const result = applyFastDecisionStateChange(store, 'model_route', { state: 'off', confirm: true }, { jevConfigured: true });
    expect(result.ok).toBe(true);
    expect(store.getTaskState('model_route')?.state).toBe('off');
  });
});

describe('operator cards (#456)', () => {
  it('reports per-task state, concordance windows, coverage, latency, cost and blockers', () => {
    const store = freshStore();
    const now = 1_800_000_000_000;
    store.record({ taskId: 'model_route', mode: 'observing', jevVerdict: 'complex', jevConfidence: 0.9, incumbentVerdict: 'complex', effectiveOutcome: 'complex', agreed: true, latencyMs: 20, costMicroUsd: 7, createdAt: now - 1000 });
    store.record({ taskId: 'model_route', mode: 'observing', incumbentVerdict: 'standard', effectiveOutcome: 'standard', agreed: null, covered: true, coverageReason: 'circuit_open', latencyMs: 0, costMicroUsd: 0, createdAt: now - 2000 });
    const cards = buildFastDecisionOperatorCards(store, { jevConfigured: true, now });
    expect(cards.map((c) => c.id)).toEqual(['model_route', 'sentiment_handoff', 'manipulation_signal']);
    const route = cards[0];
    expect(route?.effectiveState).toBe('observing');
    expect(route?.concordance.d7).toEqual({ compared: 1, agreed: 1, rate: 1 });
    expect(route?.concordance.d30.compared).toBe(1);
    expect(route?.coverage.count30d).toBe(1);
    expect(route?.coverage.byReason).toEqual({ circuit_open: 1 });
    expect(route?.costMicroUsd30d).toBe(7);
    expect(route?.blockers).toContain('insufficient_observations');
    expect(route?.checklist.length).toBeGreaterThan(0);
  });
});

describe('operator API (#456)', () => {
  it('GET /api/ai/fast-decisions returns operator cards', async () => {
    const { app } = buildApp();
    const res = await app.request('/api/ai/fast-decisions');
    expect(res.status).toBe(200);
    const tasks = taskCards(await res.json());
    expect(tasks.map((t) => t.id)).toEqual(['model_route', 'sentiment_handoff', 'manipulation_signal']);
    expect(tasks[0]?.effectiveState).toBe('observing');
  });

  it('POST state change is owner-gated and applies promotion rules', async () => {
    const { app, memoryStore } = buildApp(false);
    const forbidden = await app.request('/api/ai/fast-decisions/model_route/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'deciding', confirm: true, acknowledgeBlockers: true }),
    });
    expect(forbidden.status).toBe(403);

    const owner = buildApp(true);
    const noConfirm = await owner.app.request('/api/ai/fast-decisions/model_route/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'deciding' }),
    });
    expect(noConfirm.status).toBe(400);

    const promoted = await owner.app.request('/api/ai/fast-decisions/model_route/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'deciding', confirm: true, acknowledgeBlockers: true }),
    });
    expect(promoted.status).toBe(200);
    expect(owner.memoryStore.getFastDecisionStore().getTaskState('model_route')?.state).toBe('deciding');
    expect(memoryStore.getFastDecisionStore().getTaskState('model_route')).toBeUndefined();
  });
});

describe('offline replay (#456)', () => {
  it('seeds concordance from fixtures without live shadow traffic', async () => {
    const store = freshStore();
    const summary = await replayFastDecisions({
      store,
      fixtures: REPLAY_FIXTURES,
      jevChoice: async (task) => ({
        choice: task.id === 'sentiment_handoff' ? 'continue' : 'clear',
        confidence: 0.9,
        latencyMs: 3,
      }),
      routeModel: async () => ({
        selectedModel: 'gemini-3.8-flash',
        tier: 'standard',
        confidence: 0.9,
        routerLatencyMs: 5,
        reason: 'replay',
        bypassed: false,
      }),
    });
    expect(summary.fixtures).toBe(REPLAY_FIXTURES.length);
    for (const taskId of ['model_route', 'sentiment_handoff', 'manipulation_signal']) {
      const task = summary.tasks[taskId];
      expect(task?.compared).toBe(REPLAY_FIXTURES.length);
      expect(task?.rate).not.toBeNull();
      const stats = store.stats(taskId, 0, Date.now() + 1000, 'replay');
      expect(stats.compared).toBe(REPLAY_FIXTURES.length);
    }
    // Replay rows never leak into the live concordance window.
    expect(store.stats('model_route', 0, Date.now() + 1000).compared).toBe(0);
  });

  it('records coverage when Jev is unavailable during replay', async () => {
    const store = freshStore();
    const summary = await replayFastDecisions({
      store,
      fixtures: REPLAY_FIXTURES.slice(0, 2),
      jevChoice: async () => { throw new Error('down'); },
      routeModel: async () => { throw new Error('down'); },
    });
    expect(summary.tasks.model_route?.coverage).toBe(2);
    expect(summary.tasks.model_route?.compared).toBe(0);
  });
});
