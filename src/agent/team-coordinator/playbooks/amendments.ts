/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
export function amendProcedureRun(input: {
  runRevision: number;
  expectedRevision: number;
  amendmentKind: 'stop' | 'update_inputs' | 'skip_step';
}): { applied: boolean; nextRevision: number; reasonCode: string } {
  if (input.runRevision !== input.expectedRevision) {
    return {
      applied: false,
      nextRevision: input.runRevision,
      reasonCode: 'stale_run_revision',
    };
  }
  return {
    applied: true,
    nextRevision: input.runRevision + 1,
    reasonCode: `amended_${input.amendmentKind}`,
  };
}
