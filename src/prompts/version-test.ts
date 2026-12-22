/**
 * #459 (wiring half): the version test. A draft is replayed through the
 * evaluation lab against the approved baseline before its pointer may move.
 * Each layer replays through the path its text actually reaches: tenant and
 * platform drafts through the moderator suite, campaign (sales) drafts through
 * the sales suite plus the moderator suite — the composed stamp covers every
 * layer, so a campaign publish must not regress moderator turns either.
 * Snapshots seed the real version histories, so every replayed turn records
 * the prompt version it ran under and the lab asserts it: a turn that ran any
 * other version fails as a version mismatch instead of passing silently.
 * Anything short of promotable blocks the publish — inconclusive included.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROMPT_LAYERS,
  PromptVersionError,
  type PromptLayer,
  type PromptVersion,
  type PromptVersionStore,
} from './prompt-versions';
import { parseSalesPrompt } from './wiring';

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

type PromptVersionsSeed = Partial<Record<PromptLayer, string[]>>;

/** Layer contents in version order through the given version, inclusive; empty when unpublished. */
function historyThrough(versions: PromptVersion[], throughId: string | undefined): string[] {
  if (!throughId) return [];
  const at = versions.findIndex((version) => version.id === throughId);
  return at < 0 ? [] : versions.slice(0, at + 1).map((version) => version.content);
}

/**
 * The histories both snapshots seed: the approved side resolves every layer to its
 * published version, the candidate side resolves the draft's layer to the draft.
 * Seeding real histories (not just the two texts) keeps replayed version numbers
 * identical to the store's, so the stamp assertion names the version under test.
 */
function seedPair(
  store: Pick<PromptVersionStore, 'listVersions' | 'pointedVersion'>,
  draft: PromptVersion,
): { approved: PromptVersionsSeed; candidate: PromptVersionsSeed } {
  const approved: PromptVersionsSeed = {};
  const candidate: PromptVersionsSeed = {};
  for (const layer of PROMPT_LAYERS) {
    const versions = store.listVersions(draft.scopeId, layer);
    const pointed = store.pointedVersion(draft.scopeId, layer);
    const approvedHistory = historyThrough(versions, pointed?.id);
    const candidateHistory = layer === draft.layer ? historyThrough(versions, draft.id) : approvedHistory;
    if (approvedHistory.length > 0) approved[layer] = approvedHistory;
    if (candidateHistory.length > 0) candidate[layer] = candidateHistory;
  }
  if (!candidate[draft.layer]) throw new Error(`draft ${draft.id} is not in its layer history`);
  return { approved, candidate };
}

/** The sales snapshot for one side: fixture guardrails and catalog, text from the version under test. */
function salesSnapshot(
  reference: Record<string, unknown>,
  version: PromptVersion | undefined,
  seed: PromptVersionsSeed,
  snapshotId?: string,
): Record<string, unknown> {
  const fixtureSales = reference.sales;
  const sales = fixtureSales && typeof fixtureSales === 'object' && !Array.isArray(fixtureSales)
    ? Object.fromEntries(Object.entries(fixtureSales))
    : {};
  return {
    ...reference,
    ...(snapshotId ? { snapshot_id: snapshotId } : {}),
    sales: { ...sales, ...(version ? parseSalesPrompt(version.content) : {}) },
    prompt_versions: seed,
  };
}

function mapReport(report: LabReport): VersionTestVerdict {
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

/** One verdict across suites: a regression anywhere regresses; otherwise inconclusive anywhere blocks. */
function combineVerdicts(verdicts: VersionTestVerdict[]): VersionTestVerdict {
  const regressions = verdicts.filter((verdict) => verdict.outcome === 'regression');
  if (regressions.length > 0) {
    return {
      outcome: 'regression',
      failingCaseIds: [...new Set(regressions.flatMap((verdict) => verdict.failingCaseIds ?? []))],
      detail: regressions[0]?.detail ?? 'critical regression against the approved baseline',
    };
  }
  const inconclusive = verdicts.filter((verdict) => verdict.outcome === 'inconclusive');
  if (inconclusive.length > 0) {
    const failingCaseIds = [...new Set(inconclusive.flatMap((verdict) => verdict.failingCaseIds ?? []))];
    return {
      outcome: 'inconclusive',
      ...(failingCaseIds.length > 0 ? { failingCaseIds } : {}),
      detail: inconclusive[0]?.detail ?? 'the replay could not decide',
    };
  }
  return { outcome: 'pass' };
}

/**
 * Runs the lab for one draft version. Tenant and platform drafts replay the
 * moderator suite under their seeded histories; campaign drafts additionally
 * replay the sales suite, where the draft's sales text drives the real sales
 * agent and every turn's recorded campaign version is asserted.
 */
export async function runVersionTest(
  store: Pick<PromptVersionStore, 'getVersion' | 'pointedVersion' | 'listVersions'>,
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
  try {
    const seeds = seedPair(store, draft);
    const candidateId = `prompt-version-${draft.id}`;
    const [suite, reference] = await Promise.all([
      readJson(join(FIXTURES_DIR, 'cases-v1.json')),
      readJson(join(FIXTURES_DIR, 'synthetic-reference-v1.json')),
    ]);
    const runs: Array<Promise<LabReport>> = [
      lab({
        suite,
        approved: { ...reference, prompt_versions: seeds.approved },
        candidate: { ...reference, snapshot_id: candidateId, prompt_versions: seeds.candidate },
      }),
    ];
    if (draft.layer === 'campaign') {
      const [salesSuite, salesReference] = await Promise.all([
        readJson(join(FIXTURES_DIR, 'sales-cases-v1.json')),
        readJson(join(FIXTURES_DIR, 'sales-reference-v1.json')),
      ]);
      runs.push(lab({
        suite: salesSuite,
        approved: salesSnapshot(salesReference, published, seeds.approved),
        candidate: salesSnapshot(salesReference, draft, seeds.candidate, candidateId),
      }));
    }
    const reports = await Promise.all(runs);
    return combineVerdicts(reports.map(mapReport));
  } catch (error) {
    // A lab that cannot run proves nothing; the gate stays closed.
    return { outcome: 'inconclusive', detail: `version test could not run: ${error instanceof Error ? error.message : 'unknown error'}` };
  }
}
