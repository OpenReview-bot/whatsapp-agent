/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { MemoryRecord } from './contracts';
import type { ExecutiveMemoryRepository } from './repository';

export class ScopedMemoryRetriever {
  private readonly repo: ExecutiveMemoryRepository;
  private readonly cache = new Map<string, MemoryRecord[]>();

  constructor(repo: ExecutiveMemoryRepository) {
    this.repo = repo;
  }

  retrieve(input: { workspaceId: string; projectId: string; maxItems: number }): readonly MemoryRecord[] {
    const key = `${input.workspaceId}:${input.projectId}`;
    const cached = this.cache.get(key);
    if (cached) {
      return cached.slice(0, input.maxItems);
    }
    const items = this.repo.listActive({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      limit: input.maxItems,
    });
    this.cache.set(key, items);
    return items;
  }

  invalidateScope(workspaceId: string, projectId: string): void {
    this.cache.delete(`${workspaceId}:${projectId}`);
  }
}
