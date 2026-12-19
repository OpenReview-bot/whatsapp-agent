export type DecisionQueueKey = 'replies' | 'spend' | 'rules' | 'safety' | 'tools';

export type DecisionSourceKind =
  | 'reply_draft'
  | 'budget_incident'
  | 'rule_compaction'
  | 'identity_conflict'
  | 'tool_approval'
  | 'recovery_action';

export type DecisionPriority = 'low' | 'normal' | 'high' | 'critical';
export type DecisionItemStatus = 'open' | 'approved' | 'rejected' | 'snoozed' | 'dismissed';
export type DecisionCreatorType = 'agent' | 'owner' | 'system';

export interface DecisionQueueDefinition {
  key: DecisionQueueKey;
  title: string;
  description: string;
  acceptedSources: readonly DecisionSourceKind[];
}

export interface DecisionQueueItem {
  id: string;
  workspaceId: string;
  queueKey: DecisionQueueKey;
  sourceKind: DecisionSourceKind;
  sourceId: string;
  title: string;
  priority: DecisionPriority;
  status: DecisionItemStatus;
  createdByType: DecisionCreatorType;
  createdById?: string;
  resolutionNote?: string;
  createdAt: number;
  resolvedAt?: number;
}

export const DEFAULT_DECISION_QUEUES: readonly DecisionQueueDefinition[] = Object.freeze([
  {
    key: 'replies',
    title: 'Replies',
    description: 'Draft customer replies held for owner review.',
    acceptedSources: ['reply_draft'],
  },
  {
    key: 'spend',
    title: 'Spend',
    description: 'Budget warnings, hard-stops, and unpriced model alerts.',
    acceptedSources: ['budget_incident'],
  },
  {
    key: 'rules',
    title: 'Rules',
    description: 'Human-gated workbook compaction proposals (FL-065).',
    acceptedSources: ['rule_compaction'],
  },
  {
    key: 'safety',
    title: 'Safety',
    description: 'Identity conflicts (FL-082) and run-recovery escalations.',
    acceptedSources: ['identity_conflict', 'recovery_action'],
  },
  {
    key: 'tools',
    title: 'Tools',
    description: 'Mutating external tool calls awaiting owner approval (FL-077).',
    acceptedSources: ['tool_approval'],
  },
]);

export function routeSourceToQueue(sourceKind: DecisionSourceKind): DecisionQueueKey {
  for (const queue of DEFAULT_DECISION_QUEUES) {
    if (queue.acceptedSources.includes(sourceKind)) {
      return queue.key;
    }
  }
  return 'safety';
}

const MAX_QUEUE_ITEMS = 2_000;

/**
 * Unified single-workspace ('default') decision queue store with automatic
 * seed-rule routing and source-level deduplication.
 */
export class DecisionQueueStore {
  private readonly items: DecisionQueueItem[] = [];
  private readonly sourceIndex = new Map<string, string>();

  private sourceKey(workspaceId: string, sourceKind: DecisionSourceKind, sourceId: string): string {
    return `${workspaceId}:${sourceKind}:${sourceId}`;
  }

  enqueue(
    input: {
      workspaceId?: string;
      sourceKind: DecisionSourceKind;
      sourceId: string;
      title: string;
      priority?: DecisionPriority;
      createdByType: DecisionCreatorType;
      createdById?: string;
    },
    now = Date.now(),
  ): DecisionQueueItem {
    const workspaceId = input.workspaceId ?? 'default';
    const key = this.sourceKey(workspaceId, input.sourceKind, input.sourceId);
    const existingId = this.sourceIndex.get(key);
    if (existingId) {
      const existing = this.items.find((item) => item.id === existingId);
      if (existing) return { ...existing };
    }

    const item: DecisionQueueItem = {
      id: `dec_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId,
      queueKey: routeSourceToQueue(input.sourceKind),
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      title: input.title,
      priority: input.priority ?? 'normal',
      status: 'open',
      createdByType: input.createdByType,
      createdById: input.createdById,
      createdAt: now,
    };

    if (this.items.length >= MAX_QUEUE_ITEMS) {
      const evicted = this.items.shift();
      if (evicted) {
        this.sourceIndex.delete(this.sourceKey(evicted.workspaceId, evicted.sourceKind, evicted.sourceId));
      }
    }
    this.items.push(item);
    this.sourceIndex.set(key, item.id);
    return { ...item };
  }

  list(options?: {
    workspaceId?: string;
    queueKey?: DecisionQueueKey;
    status?: DecisionItemStatus;
  }): DecisionQueueItem[] {
    const workspaceId = options?.workspaceId ?? 'default';
    const out: DecisionQueueItem[] = [];
    for (const item of this.items) {
      if (item.workspaceId !== workspaceId) continue;
      if (options?.queueKey && item.queueKey !== options.queueKey) continue;
      if (options?.status && item.status !== options.status) continue;
      out.push({ ...item });
    }
    return out;
  }

  resolve(
    itemId: string,
    status: Exclude<DecisionItemStatus, 'open'>,
    note?: string,
    now = Date.now(),
  ): DecisionQueueItem | undefined {
    const item = this.items.find((entry) => entry.id === itemId);
    if (!item) return undefined;
    item.status = status;
    item.resolutionNote = note;
    item.resolvedAt = now;
    return { ...item };
  }

  countsByQueue(workspaceId = 'default'): Record<DecisionQueueKey, number> {
    const counts: Record<DecisionQueueKey, number> = {
      replies: 0,
      spend: 0,
      rules: 0,
      safety: 0,
      tools: 0,
    };
    for (const item of this.items) {
      if (item.workspaceId === workspaceId && item.status === 'open') {
        counts[item.queueKey] += 1;
      }
    }
    return counts;
  }
}
