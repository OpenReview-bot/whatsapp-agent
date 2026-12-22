import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * #458 slice 2 — the publish gate for flywheel lessons. A candidate lesson
 * is replayed through the evaluation lab under its own persona text against
 * the approved baseline before anything publishes: anything short of a pass
 * (regression or inconclusive) keeps the gate closed. The owner may still
 * override with a recorded reason — that decision is audited, never silent.
 *
 * When #606 (prompt-version wiring) lands, its `runVersionTest` is the same
 * lab verdict for prompt drafts; this gate is the flywheel-side seam that
 * also covers workbook-rule candidates, and the two can share the lab
 * runner through the injected `lab` below.
 */

export interface LessonGateVerdict {
  outcome: 'pass' | 'regression' | 'inconclusive';
  failingCaseIds: string[];
  detail: string;
}

export interface LessonGateInput {
  bullet: string;
  candidatePersona: { systemPrompt: string; rules: string[] };
  approvedPersona: { systemPrompt: string; rules: string[] };
}

export type LessonGate = (input: LessonGateInput) => Promise<LessonGateVerdict>;

/** The slice of the lab report the verdict mapping reads (kept local: the lab imports the moderator, so a static import here would cycle). */
export interface LessonLabReport {
  status: 'blocked' | 'inconclusive' | 'review_required' | 'promotable';
  blocking_case_ids: string[];
  baseline_violations: string[];
  inconclusive_case_ids: string[];
  unreviewed_critical_case_ids: string[];
  results: Array<{ case_id: string; baseline_changed: boolean; human_review: string }>;
}

export type LessonLabRunner = (input: { suite: unknown; approved: unknown; candidate: unknown }) => Promise<LessonLabReport>;

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'reply-evaluation');

async function readJson(path: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Invalid fixture: ${path}`);
  return Object.fromEntries(Object.entries(parsed));
}

export function createLabLessonGate(options: { lab?: LessonLabRunner } = {}): LessonGate {
  // Lazy: the lab runner imports the moderator; loading it on first use
  // keeps module init acyclic, mirroring the #606 version-test seam.
  const lab: LessonLabRunner = options.lab ?? (async ({ suite, approved, candidate }) => {
    const { runEvaluationLab } = await import('../evaluation-lab/runner');
    return runEvaluationLab({ suite, approved, candidate });
  });
  return async (input) => {
    let report: LessonLabReport;
    try {
      const [suite, reference] = await Promise.all([
        readJson(join(FIXTURES_DIR, 'cases-v1.json')),
        readJson(join(FIXTURES_DIR, 'synthetic-reference-v1.json')),
      ]);
      report = await lab({
        suite,
        approved: { ...reference, persona: input.approvedPersona },
        candidate: {
          ...reference,
          snapshot_id: `flywheel-lesson-${createHash('sha256').update(input.bullet).digest('hex').slice(0, 16)}`,
          persona: input.candidatePersona,
        },
      });
    } catch (error) {
      // A lab that cannot run proves nothing; the gate stays closed.
      return {
        outcome: 'inconclusive',
        failingCaseIds: [],
        detail: `lesson gate could not run: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }

    if (report.status === 'promotable') {
      return { outcome: 'pass', failingCaseIds: [], detail: 'critical evaluation fixtures pass under the candidate lesson' };
    }
    if (report.status === 'blocked') {
      const baseline = new Set(report.baseline_violations);
      const candidateOnly = report.blocking_case_ids.filter((caseId) => !baseline.has(caseId));
      if (candidateOnly.length > 0) {
        return { outcome: 'regression', failingCaseIds: candidateOnly, detail: 'critical regression against the approved baseline' };
      }
      return { outcome: 'inconclusive', failingCaseIds: [], detail: 'the approved baseline itself is blocked; fix the baseline before publishing lessons' };
    }
    if (report.status === 'inconclusive') {
      return { outcome: 'inconclusive', failingCaseIds: report.inconclusive_case_ids, detail: 'the replay could not decide these cases' };
    }
    // review_required: the regression question is whether the candidate
    // changed critical-case behavior against the live baseline. Changed
    // critical behavior blocks pending review; identical behavior with no
    // violations passes, and the owner's apply click — taken with the
    // bullet and this verdict in front of them — is the review.
    const changedCritical = report.results
      .filter((result) => result.baseline_changed && result.human_review === 'pending')
      .map((result) => result.case_id);
    if (changedCritical.length > 0) {
      return { outcome: 'inconclusive', failingCaseIds: changedCritical, detail: 'critical cases changed behavior against the baseline and await review' };
    }
    return { outcome: 'pass', failingCaseIds: [], detail: 'no critical behavior change against the approved baseline' };
  };
}
