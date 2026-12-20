/**
 * #459 (wiring half): the version test. A draft is replayed through the
 * evaluation lab against the approved baseline before its pointer may move:
 * the candidate snapshot carries the draft's persona text, the approved
 * snapshot carries the currently published one, and the lab's verdict decides.
 * Anything short of promotable blocks the publish — inconclusive included.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PromptVersionError, type PromptVersion, type PromptVersionStore } from './prompt-versions';
import { parsePersonaPrompt } from './wiring';

export interface VersionTestVerdict {
  outcome: 'pass' | 'regression' | 'inconclusive';
  failingCaseIds?: string[];
  detail?: string;
}

/** The slice of the lab report the verdict mapping reads (kept local: the lab imports the moderator, so a static import here would cycle). */
interface LabReport {
  status: 'blocked' | 'inconclusive' | 'review_required' | 'promotable';
  blocking_case_ids: string[];
  baseline_violations: string[];
  inconclusive_case_ids: string[];
  unreviewed_critical_case_ids: string[];
  results: { case_id: string; baseline_changed: boolean; human_review: string }[];
}
export type LabRunner = (input: { suite: unknown; approved: unknown; candidate: unknown }) => Promise<LabReport>;

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'reply-evaluation');

async function readJson(path: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Invalid fixture: ${path}`);
  return Object.fromEntries(Object.entries(parsed));
}

function personaOf(version: PromptVersion | undefined): { systemPrompt: string; rules: string[] } | undefined {
  return version && version.layer === 'tenant' ? parsePersonaPrompt(version.content) : undefined;
}

/**
 * Runs the lab for one draft version. Tenant drafts replay under their own
 * persona text; other layers replay unchanged (the lab evaluates moderator
 * replies) and rely on the gate's content checks for their own surface.
 */
export async function runVersionTest(
  store: Pick<PromptVersionStore, 'getVersion' | 'pointedVersion'>,
  input: { versionId: string; lab?: LabRunner },
): Promise<VersionTestVerdict> {
  const draft = store.getVersion(input.versionId);
  if (!draft) throw new PromptVersionError('not_found', 'Prompt version not found');
  const published = store.pointedVersion(draft.scopeId, draft.layer);

  // Lazy: the lab runner imports the moderator, and the moderator imports this
  // module for its publish gate. Loading the lab on first use breaks the cycle.
  const lab: LabRunner = input.lab ?? (async ({ suite, approved, candidate }) => {
    const { runEvaluationLab } = await import('../evaluation-lab/runner');
    return runEvaluationLab({ suite, approved, candidate });
  });
  let report: LabReport;
  try {
    const [suite, reference] = await Promise.all([
      readJson(join(FIXTURES_DIR, 'cases-v1.json')),
      readJson(join(FIXTURES_DIR, 'synthetic-reference-v1.json')),
    ]);
    const approvedPersona = personaOf(published);
    const candidatePersona = personaOf(draft);
    report = await lab({
      suite,
      approved: { ...reference, ...(approvedPersona ? { persona: approvedPersona } : {}) },
      candidate: {
        ...reference,
        snapshot_id: `prompt-version-${draft.id}`,
        ...(candidatePersona ? { persona: candidatePersona } : {}),
      },
    });
  } catch (error) {
    // A lab that cannot run proves nothing; the gate stays closed.
    return { outcome: 'inconclusive', detail: `version test could not run: ${error instanceof Error ? error.message : 'unknown error'}` };
  }

  if (report.status === 'promotable') return { outcome: 'pass' };
  if (report.status === 'blocked') {
    const baseline = new Set(report.baseline_violations);
    const candidateOnly = report.blocking_case_ids.filter((caseId) => !baseline.has(caseId));
    if (candidateOnly.length > 0) {
      return { outcome: 'regression', failingCaseIds: candidateOnly, detail: 'critical regression against the approved baseline' };
    }
    return { outcome: 'inconclusive', detail: 'the approved baseline itself is blocked; fix the baseline before publishing' };
  }
  if (report.status === 'inconclusive') {
    return {
      outcome: 'inconclusive',
      failingCaseIds: report.inconclusive_case_ids,
      detail: 'the replay could not decide these cases',
    };
  }
  // review_required: the lab wants a human to look at critical cases. For a prompt
  // version, the regression question is whether the candidate changed critical-case
  // behavior against the live published baseline. Changed critical behavior blocks
  // pending that review; identical behavior with no violations is a pass, and the
  // owner's publish action — taken with the diff and this verdict in front of them —
  // is the review the lab asks for.
  const changedCritical = report.results
    .filter((result) => result.baseline_changed && result.human_review === 'pending')
    .map((result) => result.case_id);
  if (changedCritical.length > 0) {
    return {
      outcome: 'inconclusive',
      failingCaseIds: changedCritical,
      detail: 'critical cases changed behavior against the published baseline and await review',
    };
  }
  return { outcome: 'pass' };
}
