/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { randomUUID } from 'node:crypto';
import type { PlaybookCapability } from './contracts';
import type { PlaybookRepository } from './repository';

export interface PlaybookRunResult {
  runId: string;
  playbookId: string;
  pinnedRevision: number;
  occurrenceKey: string;
  status: 'running';
}

export function invokePlaybookRevision(input: {
  repo: PlaybookRepository;
  workspaceId: string;
  playbookId: string;
  revision: number;
  occurrenceKey: string;
  grantedCapabilities: readonly PlaybookCapability[];
  inputs: Record<string, unknown>;
}): PlaybookRunResult {
  const record = input.repo.getRevision(input.workspaceId, input.playbookId, input.revision);
  if (!record) throw new Error('playbook_revision_not_found');
  if (record.lifecycle === 'revoked') throw new Error('playbook_revoked');
  if (record.lifecycle !== 'published') throw new Error('playbook_not_published');

  const granted = new Set(input.grantedCapabilities);
  for (const cap of record.requiredCapabilities) {
    if (!granted.has(cap)) {
      throw new Error(`missing_capability:${cap}`);
    }
  }

  return {
    runId: randomUUID(),
    playbookId: record.playbookId,
    pinnedRevision: record.revision,
    occurrenceKey: input.occurrenceKey,
    status: 'running',
  };
}
