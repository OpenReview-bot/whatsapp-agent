import { describe, expect, it } from 'bun:test';
import { DecisionQueueStore, routeSourceToQueue } from '../src/domain/decision-queues';

describe('DecisionQueueStore', () => {
  it('routes every source kind to its canonical queue and deduplicates by source', () => {
    expect(routeSourceToQueue('reply_draft')).toBe('replies');
    expect(routeSourceToQueue('budget_incident')).toBe('spend');
    expect(routeSourceToQueue('rule_compaction')).toBe('rules');
    expect(routeSourceToQueue('identity_conflict')).toBe('safety');
    expect(routeSourceToQueue('recovery_action')).toBe('safety');
    expect(routeSourceToQueue('tool_approval')).toBe('tools');

    const store = new DecisionQueueStore();
    const first = store.enqueue({
      sourceKind: 'budget_incident',
      sourceId: 'binc_1',
      title: 'Daily budget hit 80%',
      priority: 'high',
      createdByType: 'system',
    });
    const dup = store.enqueue({
      sourceKind: 'budget_incident',
      sourceId: 'binc_1',
      title: 'Duplicate alert',
      createdByType: 'system',
    });

    expect(dup.id).toBe(first.id);
    expect(store.countsByQueue().spend).toBe(1);
    expect(store.list({ queueKey: 'spend', status: 'open' })).toHaveLength(1);

    const resolved = store.resolve(first.id, 'approved', 'raised cap');
    expect(resolved?.status).toBe('approved');
    expect(store.countsByQueue().spend).toBe(0);
  });
});
