export type WakeupStatus = 'queued' | 'claimed' | 'finished' | 'failed';

export interface WakeupRequest {
  id: string;
  workspaceId: string;
  agentId: string;
  scopeKey: string;
  source: string;
  reason?: string;
  idempotencyKey?: string;
  coalescedCount: number;
  status: WakeupStatus;
  runId?: string;
  error?: string;
  requestedAt: number;
  claimedAt: number | null;
  finishedAt: number | null;
}

export interface EnqueueWakeupInput {
  workspaceId?: string;
  agentId: string;
  scopeKey: string;
  source: string;
  reason?: string;
  idempotencyKey?: string;
}

const MAX_WAKEUPS = 2_000;

/**
 * Coalescing wakeup queue: merges repeated queued triggers for the same
 * (workspaceId, agentId, scopeKey) into a single request while incrementing
 * `coalescedCount`, and deduplicates strictly by `idempotencyKey`.
 */
export class WakeupCoalescer {
  private readonly items: WakeupRequest[] = [];
  private readonly byIdempotencyKey = new Map<string, string>();

  private activeKey(workspaceId: string, agentId: string, scopeKey: string): string {
    return `${workspaceId}:${agentId}:${scopeKey}`;
  }

  enqueue(input: EnqueueWakeupInput, now = Date.now()): { request: WakeupRequest; coalesced: boolean } {
    const workspaceId = input.workspaceId ?? 'default';

    if (input.idempotencyKey) {
      const existingId = this.byIdempotencyKey.get(`${workspaceId}:${input.idempotencyKey}`);
      if (existingId) {
        const existing = this.items.find((r) => r.id === existingId);
        if (existing) {
          existing.coalescedCount += 1;
          return { request: { ...existing }, coalesced: true };
        }
      }
    }

    const targetKey = this.activeKey(workspaceId, input.agentId, input.scopeKey);
    const queued = this.items.find(
      (r) =>
        r.status === 'queued' &&
        this.activeKey(r.workspaceId, r.agentId, r.scopeKey) === targetKey,
    );
    if (queued) {
      queued.coalescedCount += 1;
      queued.reason = input.reason ?? queued.reason;
      if (input.idempotencyKey) {
        this.byIdempotencyKey.set(`${workspaceId}:${input.idempotencyKey}`, queued.id);
      }
      return { request: { ...queued }, coalesced: true };
    }

    const request: WakeupRequest = {
      id: `wak_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId,
      agentId: input.agentId,
      scopeKey: input.scopeKey,
      source: input.source,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      coalescedCount: 1,
      status: 'queued',
      requestedAt: now,
      claimedAt: null,
      finishedAt: null,
    };

    if (this.items.length >= MAX_WAKEUPS) {
      const evicted = this.items.shift();
      if (evicted?.idempotencyKey) {
        this.byIdempotencyKey.delete(`${evicted.workspaceId}:${evicted.idempotencyKey}`);
      }
    }
    this.items.push(request);
    if (request.idempotencyKey) {
      this.byIdempotencyKey.set(`${workspaceId}:${request.idempotencyKey}`, request.id);
    }
    return { request: { ...request }, coalesced: false };
  }

  claimNext(agentId: string, runId: string, now = Date.now(), workspaceId = 'default'): WakeupRequest | undefined {
    const next = this.items.find(
      (r) => r.workspaceId === workspaceId && r.agentId === agentId && r.status === 'queued',
    );
    if (!next) return undefined;
    next.status = 'claimed';
    next.runId = runId;
    next.claimedAt = now;
    return { ...next };
  }

  finish(requestId: string, status: 'finished' | 'failed', error?: string, now = Date.now()): WakeupRequest | undefined {
    const req = this.items.find((r) => r.id === requestId);
    if (!req) return undefined;
    req.status = status;
    req.error = status === 'failed' ? error : undefined;
    req.finishedAt = now;
    return { ...req };
  }

  listQueued(workspaceId = 'default'): WakeupRequest[] {
    const out: WakeupRequest[] = [];
    for (const r of this.items) {
      if (r.workspaceId === workspaceId && r.status === 'queued') out.push({ ...r });
    }
    return out;
  }
}
