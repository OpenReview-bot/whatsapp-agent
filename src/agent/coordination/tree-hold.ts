export type TreeHoldMode = 'pause_children' | 'owner_gate' | 'dependency_wait';
export type TreeHoldStatus = 'active' | 'released';
export type HoldActorType = 'agent' | 'owner' | 'system';

export interface TaskTreeHold {
  id: string;
  workspaceId: string;
  rootTaskId: string;
  mode: TreeHoldMode;
  status: TreeHoldStatus;
  reason?: string;
  createdByType: HoldActorType;
  createdById?: string;
  releasedById?: string;
  releaseReason?: string;
  createdAt: number;
  releasedAt: number | null;
}

export interface PlaceHoldInput {
  workspaceId?: string;
  rootTaskId: string;
  mode: TreeHoldMode;
  reason?: string;
  createdByType: HoldActorType;
  createdById?: string;
}

/**
 * Cascading hold registry for multi-step task/workflow trees.
 * Placing a hold on a root task blocks every descendant sub-agent task until
 * the hold is explicitly released (with cycle protection on parent walks).
 */
export class TaskTreeHoldRegistry {
  private readonly holds: TaskTreeHold[] = [];
  private readonly parentOf = new Map<string, string>();

  linkParent(childTaskId: string, parentTaskId: string): void {
    if (childTaskId === parentTaskId) return;
    this.parentOf.set(childTaskId, parentTaskId);
  }

  placeHold(input: PlaceHoldInput, now = Date.now()): TaskTreeHold {
    const workspaceId = input.workspaceId ?? 'default';
    const existing = this.holds.find(
      (h) =>
        h.workspaceId === workspaceId &&
        h.rootTaskId === input.rootTaskId &&
        h.status === 'active' &&
        h.mode === input.mode,
    );
    if (existing) return { ...existing };

    const hold: TaskTreeHold = {
      id: `hold_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId,
      rootTaskId: input.rootTaskId,
      mode: input.mode,
      status: 'active',
      reason: input.reason,
      createdByType: input.createdByType,
      createdById: input.createdById,
      createdAt: now,
      releasedAt: null,
    };
    this.holds.push(hold);
    return { ...hold };
  }

  findActiveHold(taskId: string, workspaceId = 'default'): TaskTreeHold | undefined {
    const visited = new Set<string>();
    let current: string | undefined = taskId;

    while (current && !visited.has(current)) {
      visited.add(current);
      const match = this.holds.find(
        (h) => h.workspaceId === workspaceId && h.rootTaskId === current && h.status === 'active',
      );
      if (match) return { ...match };
      current = this.parentOf.get(current);
    }
    return undefined;
  }

  isHeld(taskId: string, workspaceId = 'default'): boolean {
    return this.findActiveHold(taskId, workspaceId) !== undefined;
  }

  releaseHold(
    holdId: string,
    releasedById: string,
    releaseReason?: string,
    now = Date.now(),
  ): TaskTreeHold | undefined {
    const hold = this.holds.find((h) => h.id === holdId);
    if (!hold) return undefined;
    if (hold.status === 'released') return { ...hold };
    hold.status = 'released';
    hold.releasedById = releasedById;
    hold.releaseReason = releaseReason;
    hold.releasedAt = now;
    return { ...hold };
  }
}
