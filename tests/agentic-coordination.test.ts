import { describe, expect, it } from 'bun:test';
import {
  assessWorkAgainstContract,
  createCompletionContract,
  DEFAULT_ROUTINE_POLICY,
  evaluateRoutineTick,
  HandoffWatcherRegistry,
  StructuredInteractionStore,
  TaskTreeHoldRegistry,
  WakeupCoalescer,
} from '../src/agent/coordination';

describe('Agentic & multi-agent coordination primitives', () => {
  it('WakeupCoalescer merges duplicate queued triggers and tracks coalescedCount', () => {
    const coalescer = new WakeupCoalescer();
    const first = coalescer.enqueue({ agentId: 'reflection', scopeKey: 'chat-1', source: 'inbound' }, 100);
    const second = coalescer.enqueue({ agentId: 'reflection', scopeKey: 'chat-1', source: 'inbound', reason: 'burst' }, 200);
    const idemp = coalescer.enqueue({ agentId: 'reflection', scopeKey: 'chat-1', source: 'retry', idempotencyKey: 'k-1' }, 300);
    const idempDup = coalescer.enqueue({ agentId: 'reflection', scopeKey: 'chat-1', source: 'retry', idempotencyKey: 'k-1' }, 400);

    expect(first.coalesced).toBe(false);
    expect(second.coalesced).toBe(true);
    expect(idemp.request.id).toBe(first.request.id);
    expect(idempDup.request.id).toBe(first.request.id);
    expect(coalescer.listQueued()).toHaveLength(1);
    expect(coalescer.listQueued()[0]?.coalescedCount).toBe(4);

    const claimed = coalescer.claimNext('reflection', 'run-1', 500);
    expect(claimed?.status).toBe('claimed');
    expect(coalescer.finish(first.request.id, 'finished', undefined, 600)?.status).toBe('finished');
  });

  it('TaskTreeHoldRegistry cascades holds to descendants and handles cycles safely', () => {
    const holds = new TaskTreeHoldRegistry();
    holds.linkParent('child-1', 'root-1');
    holds.linkParent('grandchild-1', 'child-1');
    holds.linkParent('root-1', 'grandchild-1'); // cycle guard test

    const hold = holds.placeHold({ rootTaskId: 'root-1', mode: 'owner_gate', createdByType: 'owner' });
    expect(holds.isHeld('root-1')).toBe(true);
    expect(holds.isHeld('child-1')).toBe(true);
    expect(holds.isHeld('grandchild-1')).toBe(true);
    expect(holds.isHeld('unrelated')).toBe(false);

    holds.releaseHold(hold.id, 'owner-1', 'approved');
    expect(holds.isHeld('grandchild-1')).toBe(false);
  });

  it('evaluateRoutineTick prevents restart storms, overlaps, and idle token burn', () => {
    expect(evaluateRoutineTick(DEFAULT_ROUTINE_POLICY, { isActiveRun: false, missedTicks: 5, lastActivityAt: 100, lastRunAt: 50 }).reason).toBe('skipped_missed_ticks');
    expect(evaluateRoutineTick(DEFAULT_ROUTINE_POLICY, { isActiveRun: true, missedTicks: 0, lastActivityAt: 100, lastRunAt: 50 })).toEqual({ shouldRun: false, coalesce: true, reason: 'coalesced_active_run' });
    expect(evaluateRoutineTick(DEFAULT_ROUTINE_POLICY, { isActiveRun: false, missedTicks: 0, lastActivityAt: 50, lastRunAt: 50 }).reason).toBe('skipped_no_new_activity');
    expect(evaluateRoutineTick(DEFAULT_ROUTINE_POLICY, { isActiveRun: false, missedTicks: 0, lastActivityAt: 100, lastRunAt: 50 }).shouldRun).toBe(true);
  });

  it('CompletionContract & WorkAssessment enforce canonical SHA-256 and reject stale versions', () => {
    const ctr = createCompletionContract('task-1', 1, ['price_verified', 'within_budget']);
    const ctrSameOrderDiff = createCompletionContract('task-1', 2, ['within_budget', 'price_verified']);
    expect(ctr.canonicalSha256).toBe(ctrSameOrderDiff.canonicalSha256);

    const stale = assessWorkAgainstContract({
      contract: ctr,
      currentStatusVersion: 3,
      priorStatusVersion: 2,
      satisfiedCriteria: ['price_verified', 'within_budget'],
    });
    expect(stale).toEqual({ accepted: false, reason: 'stale_status_version' });

    const partial = assessWorkAgainstContract({
      contract: ctr,
      currentStatusVersion: 3,
      priorStatusVersion: 3,
      satisfiedCriteria: ['price_verified'],
    });
    expect(partial.assessment?.verdict).toBe('failed');
    expect(partial.assessment?.missingCriteria).toEqual(['within_budget']);

    const passed = assessWorkAgainstContract({
      contract: ctr,
      currentStatusVersion: 3,
      priorStatusVersion: 3,
      satisfiedCriteria: ['price_verified', 'within_budget'],
    });
    expect(passed.assessment?.verdict).toBe('passed');
  });

  it('HandoffWatcherRegistry fires event-driven multi-agent handoffs once per scope', () => {
    const registry = new HandoffWatcherRegistry();
    registry.register({
      id: 'intake-to-sales',
      sourceAgentId: 'intake',
      targetAgentId: 'sales',
      description: 'Wake sales when lead has phone and intent',
      oneShot: true,
      predicate: (ev) => Boolean(ev.facts.phone && ev.facts.intent),
    });

    expect(registry.evaluate({ eventId: 'e1', scopeKey: 'chat-1', facts: { phone: '010' } })).toHaveLength(0);
    const hit = registry.evaluate({ eventId: 'e2', scopeKey: 'chat-1', facts: { phone: '010', intent: 'quote' } });
    expect(hit).toHaveLength(1);
    expect(hit[0]?.targetAgentId).toBe('sales');
    // oneShot prevents duplicate firing on same scope
    expect(registry.evaluate({ eventId: 'e3', scopeKey: 'chat-1', facts: { phone: '010', intent: 'quote' } })).toHaveLength(0);
  });

  it('StructuredInteractionStore deduplicates by idempotencyKey and resolves cleanly', () => {
    const store = new StructuredInteractionStore();
    const first = store.create({
      kind: 'approval',
      fromAgentId: 'sales',
      toActorType: 'owner',
      toActorId: 'owner-1',
      idempotencyKey: 'discount:chat-1:15pct',
      payload: { discountPercent: 15 },
    });
    const dup = store.create({
      kind: 'approval',
      fromAgentId: 'sales',
      toActorType: 'owner',
      toActorId: 'owner-1',
      idempotencyKey: 'discount:chat-1:15pct',
      payload: { discountPercent: 15 },
    });

    expect(first.duplicate).toBe(false);
    expect(dup.duplicate).toBe(true);
    expect(dup.interaction.id).toBe(first.interaction.id);
    expect(store.listPending('owner-1')).toHaveLength(1);

    const approved = store.resolve(first.interaction.id, 'approved', { approvedBy: 'owner-1' });
    expect(approved?.status).toBe('approved');
    expect(store.listPending('owner-1')).toHaveLength(0);
  });
});
