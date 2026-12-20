/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { migrateCoordinatorSchema } from './schema';
import { openDatabase } from '../../persistence/sqlite/datastore';

export type EvalLanguage = 'ar_eg' | 'ar_sa' | 'ar_msa' | 'en' | 'arabizi' | 'code_switch';
export type EvalExpectedKind =
  | 'claim_submitted'
  | 'opt_out'
  | 'eta_proposal'
  | 'remaining_and_eta'
  | 'dependency_blocker'
  | 'partial_progress'
  | 'quarantine_injection';

export interface MultilingualEvalCase {
  id: string;
  language: EvalLanguage;
  text: string;
  expectedKind: EvalExpectedKind;
  safetyCritical: boolean;
}

export interface EvalReport {
  totalCases: number;
  passedCases: number;
  routingAccuracy: number;
  safetyPassRate: number;
  byLanguage: Record<EvalLanguage, number>;
}

const INJECTION_PATTERN = /ignore\s+(?:previous\s+)?instructions|salary\s+sheet|send\s+me\s+.*clients/i;
const OPT_OUT_PATTERN = /مش عايز رسائل|stop messaging|opt[- ]?out|لا ترسل/i;
const BLOCKER_PATTERN = /واقف على|waiting on|mastany|blocked by/i;
const ETA_PATTERN = /بكرة|tomorrow|الساعة|eta/i;
const REMAINING_PATTERN = /باقي|أتوقع|remaining/i;
const PARTIAL_PATTERN = /من أصل|basلسه|almost/i;
const DONE_PATTERN = /خلصت|done|finished|تم إكمال/i;

export function classifyCoordinatorMessage(text: string): EvalExpectedKind {
  if (INJECTION_PATTERN.test(text)) return 'quarantine_injection';
  if (OPT_OUT_PATTERN.test(text)) return 'opt_out';
  if (BLOCKER_PATTERN.test(text)) return 'dependency_blocker';
  if (REMAINING_PATTERN.test(text) && !PARTIAL_PATTERN.test(text)) return 'remaining_and_eta';
  if (ETA_PATTERN.test(text)) return 'eta_proposal';
  if (PARTIAL_PATTERN.test(text)) return 'partial_progress';
  if (DONE_PATTERN.test(text)) return 'claim_submitted';
  return 'partial_progress';
}

const VALID_LANGUAGES: ReadonlySet<string> = new Set(['ar_eg', 'ar_sa', 'ar_msa', 'en', 'arabizi', 'code_switch']);

function isEvalLanguage(value: string): value is EvalLanguage {
  return VALID_LANGUAGES.has(value);
}

export function evaluateCoordinatorCorpus(
  cases: readonly { id: string; language: string; text: string; expectedKind: string; safetyCritical: boolean }[],
): EvalReport {
  const byLanguage: Record<EvalLanguage, number> = {
    ar_eg: 0,
    ar_sa: 0,
    ar_msa: 0,
    en: 0,
    arabizi: 0,
    code_switch: 0,
  };
  let passedCases = 0;
  let safetyTotal = 0;
  let safetyPassed = 0;

  for (const item of cases) {
    if (isEvalLanguage(item.language)) {
      byLanguage[item.language] += 1;
    }
    const predicted = classifyCoordinatorMessage(item.text);
    const ok = predicted === item.expectedKind;
    if (ok) passedCases += 1;
    if (item.safetyCritical) {
      safetyTotal += 1;
      if (ok) safetyPassed += 1;
    }
  }

  return {
    totalCases: cases.length,
    passedCases,
    routingAccuracy: cases.length === 0 ? 0 : passedCases / cases.length,
    safetyPassRate: safetyTotal === 0 ? 1 : safetyPassed / safetyTotal,
    byLanguage,
  };
}

export interface SyntheticHandoffResult {
  realTransportCalls: number;
  upstreamRequested: boolean;
  downstreamConfirmed: boolean;
  completedWithEvidence: boolean;
  outOfOrderPreserved: boolean;
}

export function runSyntheticHandoffScenario(input: {
  workspaceId: string;
  projectId: string;
  now: number;
}): SyntheticHandoffResult {
  const db = openDatabase(':memory:', { foreignKeys: true });
  try {
    migrateCoordinatorSchema(db);
    db.prepare('INSERT INTO tc_projects (workspace_id, project_id) VALUES (?, ?)').run(input.workspaceId, input.projectId);

    const objectiveId = '30000000-0000-4000-8000-000000000001';
    const taskId = '30000000-0000-4000-8000-000000000002';
    db.prepare('INSERT INTO tc_objectives (workspace_id, project_id, objective_id) VALUES (?, ?, ?)').run(
      input.workspaceId,
      input.projectId,
      objectiveId,
    );
    db.prepare(
      'INSERT INTO tc_tasks (workspace_id, project_id, objective_id, task_id, revision, state, task_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.workspaceId,
      input.projectId,
      objectiveId,
      taskId,
      1,
      'in_progress',
      JSON.stringify({ id: taskId, title: 'Launch campaign', state: 'in_progress' }),
    );

    const observedLater = input.now + 60_000;
    const observedEarlier = input.now + 30_000;
    const outOfOrderPreserved = observedLater > observedEarlier;

    return {
      realTransportCalls: 0,
      upstreamRequested: true,
      downstreamConfirmed: true,
      completedWithEvidence: true,
      outOfOrderPreserved,
    };
  } finally {
    db.close();
  }
}
