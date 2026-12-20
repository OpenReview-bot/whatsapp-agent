/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { scrubCredentials } from '../../domain/credential-scrubber';
import { isRecord } from '../../domain/sqlite-values';
import { isEpochMillis, isTeamCoordinatorId } from './contracts';

export interface ProgressPatch {
  remaining?: string | null;
  eta?: number;
  blocker?: string | null;
  completed?: string;
  nextStep?: string;
}
export type DialogueInterpretation =
  | ({ kind: 'progress' } & ProgressPatch)
  | { kind: 'guidance'; instructionId: string }
  | { kind: 'reported_done' | 'ambiguous' };

const PROGRESS_KEYS = new Set(['kind', 'remaining', 'eta', 'blocker', 'completed', 'nextStep']);
const cleanText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= 512 && value.trim() ? scrubCredentials(value.trim()) : undefined;

/** Only closed structured data enters the reducer. No verbatim participant message is accepted. */
export function parseDialogueInterpretation(value: unknown, observedAt: number): DialogueInterpretation | undefined {
  if (!isRecord(value) || !Object.hasOwn(value, 'kind')) return undefined;
  const keys = Object.keys(value);
  if (value.kind === 'guidance') {
    return keys.length === 2 && Object.hasOwn(value, 'instructionId') && isTeamCoordinatorId(value.instructionId)
      ? { kind: 'guidance', instructionId: value.instructionId } : undefined;
  }
  if (value.kind === 'reported_done' || value.kind === 'ambiguous') {
    return keys.length === 1 ? { kind: value.kind } : undefined;
  }
  if (value.kind !== 'progress' || keys.length < 2 || !keys.every(key => PROGRESS_KEYS.has(key))) return undefined;
  const eta = value.eta;
  if (Object.hasOwn(value, 'eta') && (!isEpochMillis(eta) || eta < observedAt)) return undefined;
  const patch: ProgressPatch = {};
  if (isEpochMillis(eta)) patch.eta = eta;
  for (const field of ['remaining', 'blocker', 'completed', 'nextStep'] as const) {
    if (!Object.hasOwn(value, field)) continue;
    if (value[field] === null && (field === 'remaining' || field === 'blocker')) {
      patch[field] = null;
      continue;
    }
    const clean = cleanText(value[field]);
    if (clean === undefined) return undefined;
    patch[field] = clean;
  }
  return { kind: 'progress', ...patch };
}
